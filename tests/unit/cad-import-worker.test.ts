import { expect, it, vi } from 'vitest';
import { createCadImportGate, createCadImportWorker } from '../../apps/api/src/web/cad-import-worker.js';

it('не берёт задание импорта, пока занят общий обработчик CAD', async () => {
  const store = { claimImport: vi.fn().mockResolvedValue(null), finishImport: vi.fn(), retryStorageFailure: vi.fn() };
  const gate = { tryRun: vi.fn(), queue: vi.fn() };
  const worker = createCadImportWorker(store, vi.fn(), gate);
  worker.start();
  await worker.stop();
  expect(gate.tryRun).toHaveBeenCalledOnce();
  expect(store.claimImport).not.toHaveBeenCalled();
});

it('после импорта выполняет одну ожидающую проверку движений, затем освобождает обработчик', async () => {
  const gate = createCadImportGate();
  const finish = Promise.withResolvers<void>();
  const active = gate.tryRun(() => finish.promise);
  const waiting = vi.fn(async () => 'прочитано');
  const scheduled = gate.queue(waiting);
  expect(scheduled).toBeDefined();
  expect(gate.queue(vi.fn())).toBeUndefined();
  expect(gate.tryRun(vi.fn())).toBeUndefined();
  expect(waiting).not.toHaveBeenCalled();

  finish.resolve();
  await active;
  await expect(scheduled).resolves.toBe('прочитано');
  await expect(gate.tryRun(async () => 'новый импорт')).resolves.toBe('новый импорт');
});
