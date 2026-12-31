import type { ModelCall, ProviderMessage } from '../../../../packages/web-model/src/go.js';
import { withEngineeringInstructions } from '../../../../packages/web-model/src/furniture-engineering.js';
import { receiptOperation } from '../../../../packages/web-model/src/provider-receipt.js';
import { modelError } from '../../../../packages/web-model/src/spec.js';
import { maxSpecBytes } from './approval3d-ai-limits.js';
import {
  parseApprovalProfileId, type ApprovalProfile, type ApprovalProfileId, type ReasoningEffort,
} from './approval3d-model-profiles.js';
import { check, readReply, record, TransportError, type ApprovalRequest } from './approval3d-model-transport-http.js';
import { directOpenAiUrl, openAiEndpoint, responsesRequest, type OpenAiEndpoint } from './approval3d-model-openai.js';
import { goRequest } from './approval3d-model-go.js';

export type ApprovalTransportResult = {
  message: ProviderMessage;
  actual: ApprovalProfileId;
  inputTokens: number;
  outputTokens: number;
};

// На входе уже перекодированные сервером изображения. Запрещены ссылки и атрибуты файлов.
function inlinePhoto(value: unknown) {
  check(typeof value === 'string');
  const prefix = /^data:image\/(jpeg|png|webp);base64,/.exec(value);
  check(prefix);
  const data = value.slice(prefix[0].length);
  check(data.length <= 4 * Math.ceil(5 * 1024 * 1024 / 3));
  const bytes = Buffer.from(data, 'base64');
  check(bytes.length <= 5 * 1024 * 1024 && bytes.toString('base64') === data);
  check(prefix[1] === 'jpeg' ? bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
    : prefix[1] === 'png' ? bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    : bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP');
  return value;
}

function prepare(input: ModelCall): ModelCall {
  check(input.modelId === undefined && input.goProfile === undefined && Array.isArray(input.tools) && !input.tools.length
    && input.forceTool === undefined && input.responseFormat === undefined && input.jsonObject === true);
  check(!input.outputValidator || receiptOperation(input.outputValidator.operation));
  check(typeof input.session === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(input.session));
  check(input.messages.length >= 2 && input.messages.length <= 6);
  let photos = 0;
  const messages = input.messages.map((item, index) => {
    const { role, content } = record(item);
    check(index === 0 ? role === 'system' : role === 'user' ||
      (role === 'assistant' && index > 1 && record(input.messages[index - 1]).role === 'user'
        && record(input.messages[index + 1]).role === 'user'));
    if (typeof content === 'string') {
      check(content.trim());
      return { role, content };
    }
    check(index === 1 && role === 'user' && Array.isArray(content));
    const parts = [];
    for (const raw of content) {
      const part = record(raw);
      if (part.type === 'text') {
        check(typeof part.text === 'string');
        if (part.text.trim() && !/^\{"name":"(?:[^"\\]|\\.)*"\}$/.test(part.text))
          parts.push({ type: 'text', text: part.text });
      } else {
        check(part.type === 'image_url' && ++photos <= 4);
        parts.push({ type: 'image_url', image_url: { url: inlinePhoto(record(part.image_url).url) } });
      }
    }
    check(parts.length);
    return { role, content: parts };
  });
  const result = { ...input, tools: [], messages: withEngineeringInstructions({ ...input, messages }) };
  check(Buffer.byteLength(JSON.stringify(result.messages)) <= 30 * 1024 * 1024, 'PROVIDER_CONTEXT_LIMIT');
  return result;
}

export async function callApprovalProfile(
  profile: ApprovalProfile, apiKey: string, input: ModelCall, beforeSend: () => Promise<void | (() => void)>,
  reasoningEffort?: ReasoningEffort, endpoint?: OpenAiEndpoint,
): Promise<ApprovalTransportResult> {
  const { id: actual, provider, effort } = profile;
  const active = () => {
    check(!input.signal?.aborted, 'PROVIDER_CANCELLED');
    check(Number.isFinite(input.deadline) && input.deadline > Date.now(), 'PROVIDER_TIMEOUT');
  };
  active();
  const timeout = AbortSignal.timeout(Math.max(0, Math.min(Math.floor(input.deadline - Date.now()), 300000)));
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  let reserving = false;
  let result: ApprovalTransportResult;
  try {
    check(parseApprovalProfileId(actual) && typeof apiKey === 'string' && /^[\x21-\x7e]+$/.test(apiKey));
    const request = prepare(input);
    active();
    const model = actual.split(':')[1];
    let prepared: ApprovalRequest;
    if (provider === 'go') {
      check(effort === 'low' && actual.startsWith('go:') && (model === 'glm-5.3-flash' || model === 'deepseek-v4.1-flash'));
      prepared = await goRequest(model, request, apiKey, signal, reasoningEffort);
    } else {
      check(provider === 'openai' && actual.startsWith('openai:') && effort === 'high');
      const target = openAiEndpoint(endpoint?.baseUrl ?? directOpenAiUrl, endpoint?.relayKey);
      check(target);
      prepared = responsesRequest(actual, request.messages, reasoningEffort === undefined ? effort : reasoningEffort, target);
    }
    check(Buffer.byteLength(prepared.body) <= 31 * 1024 * 1024, 'PROVIDER_CONTEXT_LIMIT');
    active();
    prepared.checkQuota?.();
    reserving = true;
    const confirm = await beforeSend();
    active();
    prepared.checkQuota?.();
    confirm?.();
    reserving = false;
    const response = await prepared.send(apiKey, signal);
    const { text, inputTokens, outputTokens } = await prepared.parse(await readReply(response, signal, prepared.streamOutputTokens));
    active();
    check(Buffer.byteLength(text) <= maxSpecBytes, 'PROVIDER_SPEC_LIMIT');
    result = { message: { role: 'assistant', content: text }, actual, inputTokens, outputTokens };
  } catch (error) {
    if (reserving) throw error;
    active();
    check(!timeout.aborted, 'PROVIDER_TIMEOUT');
    throw error instanceof TransportError ? error : new TransportError('PROVIDER_UNAVAILABLE');
  }
  if (input.outputValidator) {
    let valid = false;
    try { valid = input.outputValidator.validate(result.message) === true; }
    catch { /* Сообщение валидатора может содержать данные изделия. */ }
    active();
    if (!valid) {
      const { inputTokens, outputTokens } = result;
      throw Object.assign(modelError('MODEL_INVALID', 'Описание изделия не прошло проверку.'), {
        details: { actual, inputTokens, outputTokens },
      });
    }
  }
  return result;
}
