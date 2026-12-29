import { prepareGoRequest, type ModelCall } from '../../../../packages/web-model/src/go.js';
import { advertisedGoLimits } from '../../../../packages/web-model/src/model-catalog.js';
import { parseApprovalReasoningEffort, type ReasoningEffort } from './approval3d-model-profiles.js';
import { check, parseReplyObject, readReply, record, tokens, type ApprovalRequest } from './approval3d-model-transport-http.js';

const canonical = {
  'glm-5.3-flash': 'zhipuai/glm-5.3-flash',
  'deepseek-v4.1-flash': 'deepseek/deepseek-v4.1-flash-1214',
};
const validityMs = 15_000;

async function get(path: 'usage' | 'models', key: string, signal: AbortSignal) {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (path === 'usage') headers.authorization = 'Bearer ' + key;
  const response = await fetch('https://opencode.ai/inference/go/v1/' + path, {
    method: 'GET', headers, redirect: 'error', signal, cache: 'no-store',
  });
  const reply = await readReply(response, signal);
  check(!reply.stream && reply.data.error == null);
  return reply.data;
}

function quota(payload: Record<string, unknown>) {
  const usage = record(payload.usage);
  return (['weekly', 'monthly', 'rolling'] as const).map(period => {
    const { percent, status, resetsAt } = record(usage[period]);
    check(status === 'ok' && typeof percent === 'number' && percent >= 0 && percent < 85, 'PROVIDER_RATE_LIMIT');
    check(typeof resetsAt === 'string');
    const end = Date.parse(resetsAt);
    check(end > Date.now() && new Date(end).toISOString() === resetsAt);
    return { period, end, percent };
  });
}

function checkReasoning(capabilities: unknown, requested: ReasoningEffort) {
  // В старом каталоге Go список уровней не публиковался.
  if (capabilities === undefined) return;
  const { reasoning } = record(capabilities);
  if (reasoning === undefined || reasoning === true) return;
  const { supported, effort } = record(reasoning);
  check(supported === undefined || supported === true, 'PROVIDER_UNAVAILABLE');
  check(effort === undefined || (Array.isArray(effort) && effort.includes(requested)), 'PROVIDER_UNAVAILABLE');
}

export async function goRequest(
  model: keyof typeof canonical, input: ModelCall, key: string, signal: AbortSignal, reasoningEffort?: ReasoningEffort,
): Promise<ApprovalRequest> {
  const effort = parseApprovalReasoningEffort(reasoningEffort, `go:${model}`) ?? 'low';
  const first = quota(await get('usage', key, signal));
  const catalogue = await get('models', key, signal);
  const limits = advertisedGoLimits(catalogue, model);
  check(limits && Array.isArray(catalogue.data), 'PROVIDER_UNAVAILABLE');
  const entry = catalogue.data.find(item => item?.id === model);
  check(entry.canonical_id === canonical[model], 'PROVIDER_MODEL_MISMATCH');
  if (model === 'deepseek-v4.1-flash') checkReasoning(entry.capabilities, effort);
  const output = Math.min(limits.output, 16000);
  const prepared = prepareGoRequest(input, { model, effort }, output, { type: 'json_object' });
  const started = Date.now();
  const last = quota(await get('usage', key, signal));
  const checkQuota = () => {
    const now = Date.now();
    check(now >= started && now - started < validityMs, 'PROVIDER_RATE_LIMIT');
    for (const [index, window] of last.entries()) {
      const previous = first[index];
      // До первого использования плавающее окно отсчитывается от момента проверки.
      const floating = window.period === 'rolling' && !previous.percent && !window.percent;
      check(Math.min(previous.end, window.end) > now
        && Math.abs(window.end - previous.end) <= (floating ? validityMs : 0), 'PROVIDER_RATE_LIMIT');
    }
  };
  return { ...prepared, checkQuota, parse: reply => parseGo(reply, model, effort, { ...limits, output }) };
}

async function parseGo(
  reply: Awaited<ReturnType<typeof readReply>>, model: string, effort: ReasoningEffort, limits: { context: number; output: number },
) {
  let confirmed = false, stopped = false, done = false;
  let id: string | undefined;
  let counts: ReturnType<typeof tokens> | undefined;
  const text: string[] = [];
  function checkEffort(data: Record<string, unknown>) {
    check(data.reasoning_effort === undefined || data.reasoning_effort === effort);
    const { reasoning } = data;
    if (reasoning && typeof reasoning === 'object' && 'effort' in reasoning) check(reasoning.effort === effort);
  }
  function consume(data: Record<string, unknown>) {
    check(!done && data.error == null);
    checkEffort(data);
    if ('model' in data) {
      check(data.model === model || data.model === 'opencode-go/' + model, 'PROVIDER_MODEL_MISMATCH');
      confirmed = true;
    }
    if ('id' in data) {
      check(typeof data.id === 'string' && data.id.trim() && (id === undefined || id === data.id));
      id = data.id;
    }
    const choices = data.choices ?? [];
    check(Array.isArray(choices) && choices.length <= 1);
    if (choices.length) {
      check(!stopped);
      const choice = record(choices[0]);
      checkEffort(choice);
      check(choice.index === undefined || choice.index === 0);
      if (choice.finish_reason != null) {
        check(choice.finish_reason === 'stop', choice.finish_reason === 'length' ? 'PROVIDER_OUTPUT_LIMIT' : 'PROVIDER_ERROR');
        stopped = true;
      }
      const message = record(reply.stream ? choice.delta ?? {} : choice.message);
      const alternate = reply.stream ? choice.message : choice.delta;
      checkEffort(message);
      if (alternate != null) checkEffort(record(alternate));
      check(message.role === 'assistant' || (reply.stream && message.role === undefined));
      check(message.refusal == null && message.function_call == null
        && (message.tool_calls == null || (Array.isArray(message.tool_calls) && !message.tool_calls.length)));
      if (message.content != null) {
        check(typeof message.content === 'string');
        text.push(message.content);
      }
    } else check(stopped && data.usage != null);
    if (data.usage != null) {
      const usage = record(data.usage);
      checkEffort(usage);
      check(usage.cost === 0 || (!stopped && usage.cost === undefined));
      if (stopped) {
        check(!counts);
        const { prompt_tokens, completion_tokens, total_tokens } = usage;
        check(typeof prompt_tokens === 'number' && typeof completion_tokens === 'number');
        counts = tokens(prompt_tokens, completion_tokens,
          total_tokens === undefined ? prompt_tokens + completion_tokens : total_tokens, limits.output);
        check(counts.inputTokens + counts.outputTokens <= limits.context);
      }
    }
  }
  if (reply.stream) {
    for await (const event of reply.events) {
      check(!done);
      if (event.trim() === '[DONE]') done = true;
      else consume(parseReplyObject(event));
    }
    check(done);
  } else consume(reply.data);
  check(confirmed, 'PROVIDER_MODEL_MISMATCH');
  const content = text.join('');
  check(stopped && counts && content.trim());
  return { text: content, ...counts };
}
