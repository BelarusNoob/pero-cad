import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import type { WebStage } from './activity.js';
import { modelError } from './spec.js';

export type ProviderId = 'opencode-go' | 'opencode';
export type ReceiptValidation = 'response-completed' | 'command-validated';
export type ReasoningEffort = 'max' | 'high' | 'low';
type RejectionKind = 'invalid-json' | 'invalid-field' | 'count-mismatch' | 'unmatched-source' | 'invalid-observation';
type ObservationRejection = { rejectionKind: RejectionKind; schemaPath?: string };
export type ProviderUsage = {
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  cachedTokens?: number;
};
export type ProviderCallReceipt = {
  id: string;
  providerId: ProviderId;
  modelId: string;
  stage?: WebStage;
  status: 'running' | 'completed' | 'failed';
  startedAt: string;
  finishedAt?: string;
  validation?: ReceiptValidation;
  errorCode?: string;
  operation?: string;
  reasoningEffort?: ReasoningEffort;
  attemptedOperation?: string;
  rejectionKind?: RejectionKind;
  schemaPath?: string;
  durationMs?: number;
  usage?: ProviderUsage;
};

type ReceiptWriter = (receipt: ProviderCallReceipt) => Promise<void>;
const writers = new AsyncLocalStorage<ReceiptWriter>();
const approvedErrors = new Set([
  'PROVIDER_AUTH', 'PROVIDER_RATE_LIMIT', 'PROVIDER_TIMEOUT', 'PROVIDER_CANCELLED', 'PROVIDER_UNAVAILABLE', 'PROVIDER_ERROR',
  'PROVIDER_OUTPUT_LIMIT', 'PROVIDER_CONTEXT_LIMIT', 'PROVIDER_MODEL_MISMATCH', 'MODEL_INVALID', 'MODEL_UNAVAILABLE',
]);
const stages = new Set<WebStage>(['queue', 'context', 'reference', 'detail', 'planning', 'validation', 'review', 'compile', 'export', 'save']);
const validators = new WeakMap<object, (value: unknown) => boolean>();
const rejections = new WeakMap<Error, ObservationRejection & { attemptedOperation?: string }>();

export function receiptOperation(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(value);
}

/** Attach a diagnostic from a server validator. Any path must be declared by its schema. */
export function markObservationRejection<T extends Error>(error: T, { rejectionKind, schemaPath }: ObservationRejection,
  operation?: string): T {
  const path = schemaPath && schemaPath.length <= 150 &&
    /^[A-Za-z_][A-Za-z0-9_]{0,39}(?:\.(?:[A-Za-z_][A-Za-z0-9_]{0,39}|[0-9]{1,4})){0,15}$/u.test(schemaPath) ? schemaPath : undefined;
  const attemptedOperation = receiptOperation(operation) ? operation : undefined;
  rejections.set(error, { rejectionKind, ...(path && { schemaPath: path }), ...(attemptedOperation && { attemptedOperation }) });
  return Object.assign(error, { observationIssue: rejectionKind, ...(path && { observationField: path }),
    ...(attemptedOperation && { cadOperation: attemptedOperation }) });
}

export function describeObservationRejection(cause: unknown): ObservationRejection {
  const marked = cause instanceof Error ? rejections.get(cause) : undefined;
  return marked ?? { rejectionKind: cause instanceof SyntaxError ? 'invalid-json' : cause instanceof ZodError ? 'invalid-field' : 'invalid-observation' };
}

function counter(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647 ? value : undefined;
}

function numericUsage(values: Record<keyof ProviderUsage, unknown>): ProviderUsage | undefined {
  const fields: ProviderUsage = {};
  for (const field of ['promptTokens', 'completionTokens', 'reasoningTokens', 'cachedTokens'] as const) {
    const value = counter(values[field]);
    if (value !== undefined) fields[field] = value;
  }
  return Object.keys(fields).length ? fields : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function readProviderUsage(value: unknown): ProviderUsage | undefined {
  const usage = record(value);
  return usage && numericUsage({
    promptTokens: usage.prompt_tokens,
    completionTokens: usage.completion_tokens,
    reasoningTokens: record(usage.completion_tokens_details)?.reasoning_tokens,
    cachedTokens: record(usage.prompt_tokens_details)?.cached_tokens,
  });
}

export function withProviderReceipts<T>(writer: ReceiptWriter, work: () => Promise<T>): Promise<T> {
  return writers.run(writer, work);
}

export function rememberReceiptValidator(tool: object, check: (value: unknown) => boolean) {
  validators.set(tool, check);
}

export function commandMatchesReceiptSchema(tool: unknown, args: string): boolean {
  if (!tool || typeof tool !== 'object') return false;
  const check = validators.get(tool);
  if (!check) return false;
  try {
    const payload: unknown = JSON.parse(args);
    return !!payload && typeof payload === 'object' && !Array.isArray(payload) && check(payload);
  } catch {
    return false;
  }
}

export type ProviderReceiptAttempt = {
  /** Freeze transport timing before local validation and the final receipt write. */
  transportEnded(): void;
  complete(validation: ReceiptValidation, details?: { operation?: string; usage?: ProviderUsage }): Promise<void>;
  fail(error: unknown, usage?: ProviderUsage): Promise<void>;
};

/** Register only at the transport's generation request, after local preparation succeeds. */
export async function beginProviderReceipt(providerId: ProviderId, modelId: string, stage?: WebStage,
  reasoningEffort?: ReasoningEffort): Promise<ProviderReceiptAttempt | undefined> {
  const localWriter = writers.getStore();
  if (!localWriter) return;
  const writer: ReceiptWriter = localWriter;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,159}$/u.test(modelId))
    throw modelError('MODEL_UNAVAILABLE', 'Идентификатор модели для проверки вызова недопустим.');
  const registeredAt = Date.now();
  const registeredTick = performance.now();
  const receipt: ProviderCallReceipt = {
    id: randomUUID(), providerId, modelId, startedAt: new Date(registeredAt).toISOString(), status: 'running',
    ...(stage && stages.has(stage) ? { stage } : {}),
    ...(providerId === 'opencode-go' && reasoningEffort && { reasoningEffort }),
  };
  async function write(state: ProviderCallReceipt) {
    try {
      await writer(state);
    } catch {
      throw modelError('RECEIPT_UNAVAILABLE', 'Не удалось сохранить подтверждение вызова модели.');
    }
  }
  await write(receipt);
  const requestStarted = performance.now();
  let interval: Pick<ProviderCallReceipt, 'finishedAt' | 'durationMs'> | undefined;
  function transportEnded() {
    if (interval) return;
    const endTick = performance.now();
    // Project the end on the original UTC anchor. The duration starts after the running receipt write.
    const durationMs = counter(Math.round(endTick - requestStarted));
    interval = { finishedAt: new Date(registeredAt + Math.round(endTick - registeredTick)).toISOString(),
      ...(durationMs !== undefined && { durationMs }) };
  }
  function finish(values?: ProviderUsage) {
    transportEnded();
    const usage = values && numericUsage({ promptTokens: values.promptTokens, completionTokens: values.completionTokens,
      reasoningTokens: values.reasoningTokens, cachedTokens: values.cachedTokens });
    return { ...interval, ...(usage && { usage }) };
  }
  return {
    transportEnded,
    complete: (validation, details) => write({ ...receipt, ...finish(details?.usage), status: 'completed', validation,
      ...(validation === 'command-validated' && receiptOperation(details?.operation) && { operation: details.operation }) }),
    fail: (error, usage) => {
      const asserted = error instanceof Error && 'code' in error ? error.code : undefined;
      const errorCode = typeof asserted === 'string' && approvedErrors.has(asserted) ? asserted : 'PROVIDER_ERROR';
      const rejected = errorCode === 'MODEL_INVALID' && error instanceof Error ? rejections.get(error) : undefined;
      return write({ ...receipt, ...finish(usage), status: 'failed', errorCode, ...(rejected?.attemptedOperation && rejected) });
    },
  };
}
