import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../apps/web/src/api.js';
import { syncAssemblyFeedback, type QueuedAssemblyFeedback } from '../../apps/web/src/assembly-feedback-sync.js';

const assignmentId = 'c2022ebe-7a95-45ac-8774-cb4bcf4cba94';
const revisionId = 'f65317a1-9e45-4f4e-9c7d-086255b7febf';
const comment: QueuedAssemblyFeedback = {
  assignmentId, revisionId, operationId: '4c2b9e84-ea4e-4e31-bbf6-d616c5c6e8b3', kind: 'comment', text: 'Уточнить крепление',
  queuedAt: 1, state: 'pending',
};
const ready: QueuedAssemblyFeedback = {
  assignmentId, revisionId, operationId: '484d5b01-b00a-4a2d-8645-605015916cc4', kind: 'ready', queuedAt: 2, state: 'pending',
};

function delivery() {
  return {
    send: vi.fn<(entry: QueuedAssemblyFeedback, signal: AbortSignal) => Promise<void>>().mockResolvedValue(undefined),
    settle: vi.fn<(entry: QueuedAssemblyFeedback, state: 'sent' | 'rejected', signal: AbortSignal) => Promise<void>>().mockResolvedValue(undefined),
  };
}

describe('синхронизация действий сборщика', () => {
  it('передаёт в порядке записи и сохраняет исходный идентификатор при повторной попытке', async () => {
    const calls = delivery();
    const retry = new TypeError('Связь прервалась');
    calls.send.mockRejectedValueOnce(retry);
    const signal = new AbortController().signal;

    await expect(syncAssemblyFeedback([ready, comment], signal, calls)).rejects.toBe(retry);
    expect(calls.send.mock.calls).toEqual([[comment, signal]]);
    expect(calls.settle).not.toHaveBeenCalled();

    await syncAssemblyFeedback([ready, comment], signal, calls);
    expect(calls.send.mock.calls).toEqual([[comment, signal], [comment, signal], [ready, signal]]);
    expect(calls.settle.mock.calls).toEqual([[comment, 'sent', signal], [ready, 'sent', signal]]);
  });

  it('помечает отказ по редакции и продолжает отправку независимого назначения', async () => {
    const calls = delivery();
    const signal = new AbortController().signal;
    const next = { ...ready, assignmentId: 'd2022ebe-7a95-45ac-8774-cb4bcf4cba94' };
    calls.send.mockRejectedValueOnce(new ApiError(404, 'Назначение или его редакция недоступны.'));

    await syncAssemblyFeedback([comment, next], signal, calls);
    expect(calls.settle.mock.calls).toEqual([[comment, 'rejected', signal], [next, 'sent', signal]]);
  });

  it('останавливается при отказе роли и не подтверждает в локальном списке', async () => {
    const calls = delivery();
    const denied = new ApiError(401, 'Требуется вход');
    calls.send.mockRejectedValue(denied);

    await expect(syncAssemblyFeedback([comment, ready], new AbortController().signal, calls)).rejects.toBe(denied);
    expect(calls.send).toHaveBeenCalledTimes(1);
    expect(calls.settle).not.toHaveBeenCalled();
  });

  it('после отмены сеанса не помечает ответ старого запроса переданным', async () => {
    const calls = delivery();
    const controller = new AbortController();
    calls.send.mockImplementationOnce(async () => { controller.abort(); });

    await expect(syncAssemblyFeedback([comment], controller.signal, calls)).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls.settle).not.toHaveBeenCalled();
  });
});
