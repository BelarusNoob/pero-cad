import { prepareGoRequest, type ModelCall } from '../../../../packages/web-model/src/go.js';
import { maxSpecBytes } from './approval3d-ai-limits.js';
import { goCapabilities, goCatalogue, type GoModel } from './approval3d-model-capabilities.js';
import { parseApprovalReasoningEffort, type ReasoningEffort } from './approval3d-model-profiles.js';
import { check, parseReplyObject, readReply, record, tokens, type ApprovalRequest } from './approval3d-model-transport-http.js';

const validityMs = 15_000;

async function usage(key: string, signal: AbortSignal) {
  const headers = { accept: 'application/json', authorization: 'Bearer ' + key };
  const response = await fetch('https://opencode.ai/inference/go/v1/usage', {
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

export async function goRequest(
  model: GoModel, input: ModelCall, key: string, signal: AbortSignal, reasoningEffort?: ReasoningEffort,
): Promise<ApprovalRequest> {
  const effort = parseApprovalReasoningEffort(reasoningEffort, `go:${model}`)
    ?? (model === 'deepseek-v4.1-flash' ? 'high' : 'low');
  const first = quota(await usage(key, signal));
  const limits = goCapabilities(await goCatalogue(signal), model);
  check(limits.efforts.includes(effort), 'PROVIDER_UNAVAILABLE');
  const prepared = prepareGoRequest(input, { model, effort }, limits.output, { type: 'json_object' });
  const started = Date.now();
  const last = quota(await usage(key, signal));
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
  return { ...prepared, checkQuota, streamOutputTokens: limits.output, parse: reply => parseGo(reply, model, effort, limits) };
}

async function parseGo(
  reply: Awaited<ReturnType<typeof readReply>>, model: string, effort: ReasoningEffort, limits: { context: number; output: number },
) {
  let confirmed = false, stopped = false, done = false;
  let id: string | undefined;
  let counts: ReturnType<typeof tokens> | undefined;
  const text: string[] = [];
  let chars = 0;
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
      if (message.content != null && message.content !== '') {
        check(typeof message.content === 'string');
        // Ограничиваем накопление до сборки строки. Точный размер UTF-8 проверяется после join.
        chars += message.content.length;
        check(chars <= maxSpecBytes, 'PROVIDER_SPEC_LIMIT');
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
