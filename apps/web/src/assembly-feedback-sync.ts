import { ApiError } from './api';

export type AssemblyFeedbackValue = { kind: 'comment'; text: string } | { kind: 'ready' };

export type AssemblyFeedbackTarget = { assignmentId: string; revisionId: string };

export type QueuedAssemblyFeedback = AssemblyFeedbackTarget & AssemblyFeedbackValue & {
  operationId: string;
  queuedAt: number;
  state: 'pending' | 'sent' | 'rejected';
};

type Delivery = {
  send: (entry: QueuedAssemblyFeedback, signal: AbortSignal) => Promise<void>;
  settle: (entry: QueuedAssemblyFeedback, state: 'sent' | 'rejected', signal: AbortSignal) => Promise<void>;
};

export async function syncAssemblyFeedback(entries: readonly QueuedAssemblyFeedback[], signal: AbortSignal, delivery: Delivery) {
  const pending = entries.filter(entry => entry.state === 'pending').sort((first, second) => first.queuedAt - second.queuedAt);
  for (const entry of pending) {
    signal.throwIfAborted();
    let state: 'sent' | 'rejected' = 'sent';
    try { await delivery.send(entry, signal); }
    catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof ApiError) || ![400, 404, 409, 410, 413, 422].includes(error.status)) throw error;
      state = 'rejected';
    }
    signal.throwIfAborted();
    await delivery.settle(entry, state, signal);
  }
}
