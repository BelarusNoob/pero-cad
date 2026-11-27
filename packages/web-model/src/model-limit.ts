import type { WebStage } from './activity.js';

// Transport memory protection. Token capacity is advertised separately by each model.
export const MAX_GO_RESPONSE_CHARS = 32 * 1024 * 1024;

export interface OutputLimitContext {
  stage?: WebStage;
  requestedOutputTokens?: number;
  allowedTools?: readonly string[];
}

export interface OutputLimitDetails {
  finishReason: 'length';
  stage?: WebStage;
  requestedOutputTokens?: number;
  reportedOutputTokens?: number;
  visibleTextChars: number;
  toolCalls: number;
  completeJsonToolCalls: number;
  toolNames: readonly string[];
}

interface OutputSample {
  content?: unknown;
  tool_calls?: readonly {
    function?: { name?: unknown; arguments?: unknown };
  }[];
}

export function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export class ProviderOutputLimitError extends Error {
  readonly code = 'PROVIDER_OUTPUT_LIMIT';

  constructor(readonly limit: OutputLimitDetails) {
    super('Модель достигла лимита вывода до завершения ответа.');
    this.name = 'ProviderOutputLimitError';
  }
}

export function isProviderOutputLimit(error: unknown): error is ProviderOutputLimitError {
  return error instanceof ProviderOutputLimitError;
}

export function isProviderError(error: unknown): error is Error & { code: string } {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' &&
    /^(?:PROVIDER_|MODEL_|NEEDS_CONFIGURATION$)/.test(error.code);
}

export function isProviderInputLimit(error: unknown): boolean {
  return isProviderError(error) && error.code === 'PROVIDER_CONTEXT_LIMIT';
}

/** Recognize request size and explicit image-count rejections, without retrying auth or ordinary bad input. */
export function providerRequestTooLarge(status: unknown, payload: unknown): boolean {
  if (status === 413 || status === '413') return true;
  if (status !== 400 && status !== 422 && status !== '400' && status !== '422') return false;
  const candidates: unknown[] = [payload];
  if (payload && typeof payload === 'object' && 'error' in payload) candidates.push(payload.error);
  for (const candidate of candidates) {
    const fields = candidate && typeof candidate === 'object'
      ? [Reflect.get(candidate, 'message'), Reflect.get(candidate, 'code'), Reflect.get(candidate, 'type')]
      : [candidate];
    if (fields.some(field => typeof field === 'string' && (
      /^(?:too_many_images|(?:max_)?image_count_exceeded|image_limit_exceeded|request_entity_too_large|payload_too_large)$/i.test(field) ||
      /\b(?:too many images|at most\s+\d+\s+images?|(?:maximum|max)\s+(?:of\s+)?\d+\s+images?)\b/i.test(field)
    ))) return true;
  }
  return false;
}

export async function readProviderRejection(response: Response, transportEnded?: () => void): Promise<unknown> {
  const body = await response.text().catch(() => '');
  transportEnded?.();
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

export function isRateLimitStatus(value: unknown) {
  return value === 429 || value === '429';
}

export function hasRateLimitCode(value: unknown) {
  if (!value || typeof value !== 'object') return false;
  const wire = value as Record<string, unknown>;
  return [wire.status, wire.statusCode, wire.status_code, wire.code].some(isRateLimitStatus) ||
    [wire.type, wire.code].some((field) => typeof field === 'string' &&
      /^(?:rate_limit_error|rate_limit_exceeded|insufficient_quota|quota_exceeded|free_tier_limit)$/i.test(field));
}

export function modelOutputLimit(
  context: OutputLimitContext,
  output?: OutputSample,
  reportedTokens?: number,
): ProviderOutputLimitError {
  const names = new Set<string>();
  let complete = 0;
  const calls = Array.isArray(output?.tool_calls) ? output.tool_calls : [];
  for (const call of calls) {
    const name = call?.function?.name;
    if (typeof name !== 'string' || !context.allowedTools?.includes(name)) continue;
    names.add(name);
    const args = call.function?.arguments;
    if (typeof args !== 'string' || args.length > MAX_GO_RESPONSE_CHARS) continue;
    try {
      const parsed: unknown = JSON.parse(args);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) complete++;
    } catch {
      // Only complete JSON arguments count. Neither their text nor the parser error is retained.
    }
  }
  return new ProviderOutputLimitError({
    finishReason: 'length',
    ...(context.stage ? { stage: context.stage } : {}),
    ...(context.requestedOutputTokens === undefined ? {} : { requestedOutputTokens: context.requestedOutputTokens }),
    ...(reportedTokens === undefined ? {} : { reportedOutputTokens: reportedTokens }),
    visibleTextChars: typeof output?.content === 'string' ? output.content.length : 0,
    toolCalls: calls.length,
    completeJsonToolCalls: complete,
    toolNames: [...names],
  });
}
