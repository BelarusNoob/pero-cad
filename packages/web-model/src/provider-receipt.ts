import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { WebStage } from './activity.js';
import { modelError } from './spec.js';

export type ProviderId = 'opencode-go' | 'opencode';
export type ReceiptValidation = 'response-completed' | 'command-validated';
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
};

type ReceiptWriter = (receipt: ProviderCallReceipt) => Promise<void>;
const writers = new AsyncLocalStorage<ReceiptWriter>();
const approvedErrors = new Set([
  'PROVIDER_AUTH', 'PROVIDER_RATE_LIMIT', 'PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE', 'PROVIDER_ERROR',
  'PROVIDER_OUTPUT_LIMIT', 'PROVIDER_CONTEXT_LIMIT', 'PROVIDER_MODEL_MISMATCH', 'MODEL_INVALID', 'MODEL_UNAVAILABLE',
]);
const stages = new Set<WebStage>(['queue', 'context', 'reference', 'detail', 'planning', 'validation', 'review', 'compile', 'export', 'save']);
const validators = new WeakMap<object, (value: unknown) => boolean>();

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
  complete(validation: ReceiptValidation): Promise<void>;
  fail(error: unknown): Promise<void>;
};

/** Register only at the transport's generation request, after local preparation succeeds. */
export async function beginProviderReceipt(providerId: ProviderId, modelId: string, stage?: WebStage): Promise<ProviderReceiptAttempt | undefined> {
  const localWriter = writers.getStore();
  if (!localWriter) return;
  const writer: ReceiptWriter = localWriter;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,159}$/u.test(modelId))
    throw modelError('MODEL_UNAVAILABLE', 'Идентификатор модели для проверки вызова недопустим.');
  const start = Date.now();
  const receipt: ProviderCallReceipt = {
    id: randomUUID(), providerId, modelId, startedAt: new Date(start).toISOString(), status: 'running',
    ...(stage && stages.has(stage) ? { stage } : {}),
  };
  async function write(state: ProviderCallReceipt) {
    try {
      await writer(state);
    } catch {
      throw modelError('RECEIPT_UNAVAILABLE', 'Не удалось сохранить подтверждение вызова модели.');
    }
  }
  await write(receipt);
  const stamp = () => new Date(Math.max(start, Date.now())).toISOString();
  return {
    complete: (validation) => write({ ...receipt, finishedAt: stamp(), status: 'completed', validation }),
    fail: (error) => {
      const asserted = error instanceof Error && 'code' in error ? error.code : undefined;
      const errorCode = typeof asserted === 'string' && approvedErrors.has(asserted) ? asserted : 'PROVIDER_ERROR';
      return write({ ...receipt, finishedAt: stamp(), status: 'failed', errorCode });
    },
  };
}
