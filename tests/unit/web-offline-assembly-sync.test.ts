import { createHash } from 'node:crypto';
import { strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  offlineArchiveFormatHeader, offlineCoreFiles, offlineGzipAssemblySvg, type OfflineAssignment, type OfflinePackageRecord,
} from '../../packages/web-model/src/assembly-offline-contract';
import { synchronizeOfflineAssemblies } from '../../apps/web/src/offline-assembly';

const storage = vi.hoisted(() => ({
  claimOfflineSync: vi.fn(), discardOfflinePackage: vi.fn(), listOfflinePackages: vi.fn(), promoteOfflinePackage: vi.fn(),
  readOfflineIdentity: vi.fn(), setOfflineIdentity: vi.fn(), readOfflineFile: vi.fn(), reconcileOfflinePackages: vi.fn(),
  releaseOfflineSync: vi.fn(), renewOfflineSync: vi.fn(), startOfflinePackage: vi.fn(), watchOfflineStorage: vi.fn(),
  writeOfflineBlock: vi.fn(), clearDeniedOfflineOwner: vi.fn(),
  pendingOfflineAssemblyFeedback: vi.fn(), settleOfflineAssemblyFeedback: vi.fn(),
}));

vi.mock('../../apps/web/src/offline-assembly-storage', () => storage);

const account = 'a'.repeat(64);
const claim = { id: 'lease', accountKey: account, generation: 'первый сеанс' };
const oldAssignment: OfflineAssignment = {
  id: '00000000-0000-4000-8000-000000000001', projectId: '00000000-0000-4000-8000-000000000002', projectName: 'Кухня',
  revision: { id: '00000000-0000-4000-8000-000000000003', number: 2 }, assignedAt: '2026-12-03T00:00:00.000Z',
};
const changed = { ...oldAssignment, revision: { id: '00000000-0000-4000-8000-000000000004', number: 3 } };
const withdrawn = { ...oldAssignment, id: '00000000-0000-4000-8000-000000000005' };

function saved(id: string, assignment: OfflineAssignment): OfflinePackageRecord {
  return { id, accountKey: account, downloadedAt: 123, manifest: { format: 'pero-assembly-v1', assignment, files: [] } };
}

function start() {
  storage.claimOfflineSync.mockResolvedValue(claim);
  storage.renewOfflineSync.mockResolvedValue(undefined);
  storage.releaseOfflineSync.mockResolvedValue(undefined);
  storage.startOfflinePackage.mockResolvedValue('новый ид');
  storage.discardOfflinePackage.mockResolvedValue(undefined);
  if (!storage.pendingOfflineAssemblyFeedback.getMockImplementation()) storage.pendingOfflineAssemblyFeedback.mockResolvedValue([]);
  const denied = vi.fn();
  return { denied, run: (signal = new AbortController().signal) => synchronizeOfflineAssemblies(account, signal, vi.fn(), denied) };
}

function verifiedResponse(assignment: OfflineAssignment) {
  const contents: Record<string, Uint8Array<ArrayBuffer>> = {};
  const data = strToU8('{}');
  const sha256 = createHash('sha256').update(data).digest('hex');
  const files = offlineCoreFiles.map(path => {
    contents[path] = data;
    return { path, mime: path === 'model.glb' ? 'model/gltf-binary' : 'application/json', bytes: data.length, chunkSha256: [sha256] };
  });
  contents['manifest.json'] = strToU8(JSON.stringify({ format: 'pero-assembly-v1', assignment, files }));
  return new Response(zipSync(contents, { level: 0 }), { headers: {
    'Content-Type': 'application/zip', 'X-Pero-Revision-Id': assignment.revision.id,
  } });
}

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe('Онлайн-сверка проверенных комплектов', () => {
  it('освобождает аренду при зависшей сверке списка и сохраняет проверенные комплекты', async () => {
    vi.useFakeTimers();
    let activeSignal!: AbortSignal;
    const fetch = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      activeSignal = init!.signal!;
      activeSignal.addEventListener('abort', () => reject(activeSignal.reason), { once: true });
    }));
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('fetch', fetch);
    const { run, denied } = start();
    const controller = new AbortController();
    const result = run(controller.signal).catch(error => error);

    try {
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(30_000);

      expect(activeSignal.aborted).toBe(true);
      await expect(result).resolves.toHaveProperty('name', 'TimeoutError');
      expect(storage.reconcileOfflinePackages).not.toHaveBeenCalled();
      expect(storage.clearDeniedOfflineOwner).not.toHaveBeenCalled();
      expect(storage.releaseOfflineSync).toHaveBeenCalledExactlyOnceWith(claim);
      expect(denied).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      await result;
    }
  });

  it('отбрасывает зависшую загрузку, сохраняет предыдущую редакцию и проверяет следующий комплект', async () => {
    vi.useFakeTimers();
    const archive = verifiedResponse(changed);
    const bytes = new Uint8Array(await archive.arrayBuffer());
    const firstEntryEnd = 30 + Buffer.byteLength(offlineCoreFiles[0]) + Buffer.byteLength('{}');
    let reads = 0;
    const cancel = vi.fn();
    const stalled = new Response(new ReadableStream<Uint8Array>({
      pull(stream) {
        if (++reads === 1) stream.enqueue(bytes.subarray(0, firstEntryEnd + 1));
      },
      cancel,
    }, { highWaterMark: 0 }), { headers: archive.headers });
    storage.listOfflinePackages.mockResolvedValue([saved('прежний комплект', oldAssignment)]);
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ assignments: [changed, withdrawn] }))
      .mockResolvedValueOnce(stalled)
      .mockResolvedValueOnce(verifiedResponse(withdrawn))
      .mockResolvedValueOnce(Response.json({ assignment: withdrawn }));
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('fetch', fetch);
    const { run } = start();
    storage.startOfflinePackage.mockResolvedValueOnce('незавершённый комплект').mockResolvedValueOnce('следующий комплект');
    const controller = new AbortController();
    const result = run(controller.signal);
    void result.catch(() => undefined);

    try {
      await vi.waitFor(() => expect(reads).toBe(2));
      expect(storage.writeOfflineBlock).toHaveBeenCalledWith(claim, 'незавершённый комплект', offlineCoreFiles[0], 0, expect.any(Blob));
      await vi.advanceTimersByTimeAsync(30_000);

      expect(cancel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'TimeoutError' }));
      await expect(result).resolves.toBe(false);
      expect(storage.discardOfflinePackage).toHaveBeenCalledExactlyOnceWith(claim, 'незавершённый комплект');
      expect(storage.promoteOfflinePackage).toHaveBeenCalledExactlyOnceWith(claim, 'следующий комплект',
        expect.objectContaining({ assignment: withdrawn }), expect.any(AbortSignal));
      expect(storage.clearDeniedOfflineOwner).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      await result.catch(() => undefined);
    }
  });

  it('проверяет комплект при передаче дольше срока ожидания очередной порции', async () => {
    vi.useFakeTimers();
    const archive = verifiedResponse(changed);
    const bytes = new Uint8Array(await archive.arrayBuffer());
    let input!: ReadableStreamDefaultController<Uint8Array>;
    const pull = vi.fn();
    const cancel = vi.fn();
    const slow = new Response(new ReadableStream<Uint8Array>({
      start(controller) { input = controller; },
      pull,
      cancel,
    }, { highWaterMark: 0 }), { headers: archive.headers });
    storage.listOfflinePackages.mockResolvedValue([]);
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ assignments: [changed] }))
      .mockResolvedValueOnce(slow).mockResolvedValueOnce(Response.json({ assignment: changed })));
    const { run } = start();
    const controller = new AbortController();
    const result = run(controller.signal);
    void result.catch(() => undefined);

    try {
      const step = Math.ceil(bytes.length / 3);
      for (let index = 0; index < 3; index++) {
        await vi.waitFor(() => expect(pull).toHaveBeenCalledTimes(index + 1));
        await vi.advanceTimersByTimeAsync(20_000);
        input.enqueue(bytes.subarray(index * step, (index + 1) * step));
      }
      input.close();

      await expect(result).resolves.toBe(false);
      expect(cancel).not.toHaveBeenCalled();
      expect(storage.promoteOfflinePackage).toHaveBeenCalledOnce();
    } finally {
      controller.abort();
      await result.catch(() => undefined);
    }
  });

  it.each(['gzip', 'нет API', 'формат недоступен'])('согласовывает gzip только при наличии декодера (%s)', async support => {
    if (support === 'нет API') vi.stubGlobal('DecompressionStream', undefined);
    if (support === 'формат недоступен') {
      vi.stubGlobal('DecompressionStream', class { constructor() { throw new TypeError('Формат недоступен'); } });
    }
    vi.stubGlobal('navigator', {});
    storage.listOfflinePackages.mockResolvedValue([]);
    const fetch = vi.fn<(_url: string, _init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json({ assignments: [changed] }))
      .mockResolvedValueOnce(verifiedResponse(changed))
      .mockResolvedValueOnce(Response.json({ assignment: changed }));
    vi.stubGlobal('fetch', fetch);
    const { run } = start();
    await run();
    expect(fetch).toHaveBeenCalledTimes(3);
    for (const [url, init] of fetch.mock.calls) {
      const negotiated = new Headers(init?.headers).get(offlineArchiveFormatHeader);
      expect(negotiated).toBe(support === 'gzip' && url.endsWith('/offline') ? offlineGzipAssemblySvg : null);
    }
    expect(storage.promoteOfflinePackage).toHaveBeenCalledOnce();
  });

  it('после закрытия вкладки возобновляет сверку с подтверждённой блокировкой браузера', async () => {
    const requestLock = vi.fn(async (name: string, _options: LockOptions, callback: LockGrantedCallback) =>
      callback({ name, mode: 'exclusive' }));
    vi.stubGlobal('navigator', { locks: { request: requestLock } });
    const fetch = vi.fn().mockResolvedValue(Response.json({ assignments: [] }));
    vi.stubGlobal('fetch', fetch);
    storage.listOfflinePackages.mockResolvedValue([]);
    const { run } = start();
    storage.claimOfflineSync.mockImplementation(async (_key, browserLock) => browserLock === true ? claim : undefined);

    await expect(run()).resolves.toBe(false);
    expect(requestLock).toHaveBeenCalledExactlyOnceWith('pero-offline-assembly-sync-v1',
      { mode: 'exclusive', ifAvailable: true }, expect.any(Function));
    expect(storage.claimOfflineSync).toHaveBeenCalledExactlyOnceWith(account, true, expect.any(AbortSignal));
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/web/assembly/assignments',
      expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('не читает IndexedDB и назначения, пока блокировка сверки принадлежит другой вкладке', async () => {
    const requestLock = vi.fn(async (_name: string, _options: LockOptions, callback: LockGrantedCallback) => callback(null));
    vi.stubGlobal('navigator', { locks: { request: requestLock } });
    const fetch = vi.fn().mockResolvedValue(Response.json({ assignments: [] }));
    vi.stubGlobal('fetch', fetch);
    storage.listOfflinePackages.mockResolvedValue([]);
    const { run } = start();

    await expect(run()).resolves.toBeUndefined();
    expect(requestLock).toHaveBeenCalledOnce();
    expect(storage.claimOfflineSync).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('удерживает блокировку браузера до завершения освобождения аренды IndexedDB', async () => {
    let held = false;
    const requestLock = vi.fn(async (name: string, _options: LockOptions, callback: LockGrantedCallback) => {
      if (held) return callback(null);
      held = true;
      try { return await callback({ name, mode: 'exclusive' }); }
      finally { held = false; }
    });
    vi.stubGlobal('navigator', { locks: { request: requestLock } });
    const fetch = vi.fn(async () => Response.json({ assignments: [] }));
    vi.stubGlobal('fetch', fetch);
    storage.listOfflinePackages.mockResolvedValue([]);
    const { run } = start();
    let complete!: () => void;
    storage.releaseOfflineSync.mockReturnValueOnce(new Promise<void>(resolve => { complete = resolve; }));
    const first = run();
    try {
      await vi.waitFor(() => expect(storage.releaseOfflineSync).toHaveBeenCalledOnce());
      expect(held).toBe(true);
      await expect(run()).resolves.toBeUndefined();
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      complete();
      await first;
    }
    expect(held).toBe(false);
    await expect(run()).resolves.toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('сохраняет обычную аренду без API блокировок браузера', async () => {
    vi.stubGlobal('navigator', {});
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { run } = start();
    storage.claimOfflineSync.mockResolvedValue(undefined);

    await expect(run()).resolves.toBeUndefined();
    expect(storage.claimOfflineSync).toHaveBeenCalledExactlyOnceWith(account, false, expect.any(AbortSignal));
    expect(fetch).not.toHaveBeenCalled();
  });

  it('проверяет отмену после входа в callback блокировки до работы с хранилищем', async () => {
    const controller = new AbortController();
    const requestLock = vi.fn(async (name: string, _options: LockOptions, callback: LockGrantedCallback) => {
      controller.abort();
      return callback({ name, mode: 'exclusive' });
    });
    vi.stubGlobal('navigator', { locks: { request: requestLock } });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    start();

    await expect(synchronizeOfflineAssemblies(account, controller.signal, vi.fn())).rejects.toHaveProperty('name', 'AbortError');
    expect(requestLock).toHaveBeenCalledOnce();
    expect(storage.claimOfflineSync).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('сначала передаёт накопленное замечание с точным подтверждением, затем проверяет офлайн-комплекты', async () => {
    const operationId = 'c2022ebe-7a95-45ac-8774-cb4bcf4cba94';
    const entry = { assignmentId: changed.id, revisionId: changed.revision.id, operationId,
      kind: 'comment', text: 'Уточнить крепление', state: 'pending', queuedAt: 1 };
    storage.pendingOfflineAssemblyFeedback.mockResolvedValue([entry]);
    storage.listOfflinePackages.mockResolvedValue([saved('проверена', changed)]);
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ assignments: [changed] }))
      .mockResolvedValueOnce(Response.json({ ...entry, createdAt: '2026-12-03T00:00:00Z' }));
    vi.stubGlobal('fetch', fetch);
    const { run } = start();
    await run();
    expect(fetch).toHaveBeenNthCalledWith(2, `/api/web/assembly/assignments/${entry.assignmentId}/revisions/${entry.revisionId}/feedback`,
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ operationId, kind: entry.kind, text: entry.text }) }));
    expect(storage.settleOfflineAssemblyFeedback).toHaveBeenCalledExactlyOnceWith(claim, operationId, 'sent', expect.any(AbortSignal));
  });

  it('убирает отсутствующее назначение, сохраняя проверенную старую редакцию присутствующего', async () => {
    let active = [saved('прошлая проверенная версия', oldAssignment), saved('отозвано', withdrawn)];
    storage.listOfflinePackages.mockImplementation(async () => active);
    storage.reconcileOfflinePackages.mockImplementation(async (lease, present: ReadonlySet<string>) => {
      expect(lease).toEqual(claim);
      active = active.filter(record => present.has(record.manifest.assignment.id));
    });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ assignments: [changed] }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetch);
    const { run, denied } = start();
    await run();
    expect(storage.reconcileOfflinePackages).toHaveBeenCalledOnce();
    expect(active.map(item => item.id)).toEqual(['прошлая проверенная версия']);
    expect(storage.promoteOfflinePackage).not.toHaveBeenCalled();
    expect(storage.clearDeniedOfflineOwner).not.toHaveBeenCalled();
    expect(denied).not.toHaveBeenCalled();
  });

  it('пропускает загрузку удалённой редакции, если хранилище подавило автозагрузку', async () => {
    storage.listOfflinePackages.mockResolvedValue([]);
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ assignments: [changed] }));
    vi.stubGlobal('fetch', fetch);
    const { run } = start();
    storage.startOfflinePackage.mockResolvedValue(undefined);
    await run();
    expect(storage.startOfflinePackage).toHaveBeenCalledExactlyOnceWith(claim, changed, expect.any(AbortSignal));
    expect(fetch).toHaveBeenCalledOnce();
    expect(storage.discardOfflinePackage).not.toHaveBeenCalled();
  });

  it('отмечает нехватку места, отбрасывая только загружаемую копию', async () => {
    storage.listOfflinePackages.mockResolvedValue([saved('прежний комплект', oldAssignment)]);
    storage.writeOfflineBlock.mockRejectedValueOnce(new DOMException('Хранилище заполнено.', 'QuotaExceededError'));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ assignments: [changed] }))
      .mockResolvedValueOnce(verifiedResponse(changed)));
    const { run } = start();
    await expect(run()).resolves.toBe(true);
    expect(storage.discardOfflinePackage).toHaveBeenCalledOnce();
    expect(storage.promoteOfflinePackage).not.toHaveBeenCalled();
    expect(storage.clearDeniedOfflineOwner).not.toHaveBeenCalled();
  });

  it('пропускает сверку по неполному или невалидному списку и при ошибке транспорта', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ assignments: [] }, { status: 206 }))
      .mockResolvedValueOnce(Response.json({ assignments: [changed, changed] }))
      .mockRejectedValueOnce(new TypeError('Нет связи'))
      .mockResolvedValueOnce(Response.json({ assignments: [] }, { status: 503 })));
    const { run, denied } = start();
    for (let attempt = 0; attempt < 4; attempt++) await expect(run()).rejects.toThrow();
    expect(storage.reconcileOfflinePackages).not.toHaveBeenCalled();
    expect(storage.clearDeniedOfflineOwner).not.toHaveBeenCalled();
    expect(denied).not.toHaveBeenCalled();
  });

  it('очищает только текущего владельца при подтверждённом отказе в полном списке', async () => {
    storage.clearDeniedOfflineOwner.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({}, { status: 401 }))
      .mockResolvedValueOnce(Response.json({}, { status: 403 })));
    const { run, denied } = start();
    await expect(run()).rejects.toHaveProperty('status', 401);
    expect(denied).toHaveBeenCalledWith(expect.objectContaining({ status: 401 }));
    await expect(run()).rejects.toHaveProperty('status', 403);
    expect(storage.clearDeniedOfflineOwner).toHaveBeenCalledTimes(2);
    expect(storage.clearDeniedOfflineOwner).toHaveBeenCalledWith(claim, expect.any(AbortSignal));
    expect(denied).toHaveBeenCalledOnce();
    expect(storage.reconcileOfflinePackages).not.toHaveBeenCalled();
  });

  it.each([401, 403])('очищает текущего владельца при отказе %s в скачивании ZIP после успешного списка', async status => {
    storage.listOfflinePackages.mockResolvedValue([]);
    storage.clearDeniedOfflineOwner.mockResolvedValue(true);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ assignments: [changed] }))
      .mockResolvedValueOnce(new Response(null, { status })));
    const { run, denied } = start();
    await expect(run()).rejects.toHaveProperty('status', status);
    expect(storage.clearDeniedOfflineOwner).toHaveBeenCalledOnce();
    expect(storage.clearDeniedOfflineOwner).toHaveBeenCalledWith(claim, expect.any(AbortSignal));
    expect(denied).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status }));
  });

  it('обрабатывает отказ при финальной сверке и пропускает callback при смене владельца', async () => {
    storage.listOfflinePackages.mockResolvedValue([]);
    storage.clearDeniedOfflineOwner.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ assignments: [changed] }))
      .mockResolvedValueOnce(verifiedResponse(changed)).mockResolvedValueOnce(Response.json({}, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ assignments: [changed] }))
      .mockResolvedValueOnce(verifiedResponse(changed)).mockResolvedValueOnce(Response.json({}, { status: 403 })));
    const { run, denied } = start();
    await expect(run()).rejects.toHaveProperty('status', 401);
    await expect(run()).rejects.toHaveProperty('status', 403);
    expect(storage.writeOfflineBlock).toHaveBeenCalledTimes(2 * offlineCoreFiles.length);
    expect(storage.promoteOfflinePackage).not.toHaveBeenCalled();
    expect(storage.discardOfflinePackage).toHaveBeenCalledTimes(2);
    expect(storage.clearDeniedOfflineOwner).toHaveBeenCalledTimes(2);
    expect(denied).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 401 }));
  });

  it.each([false, true])('обрабатывает подтверждённый отказ с зависшим телом при внешней отмене %s', async cancelled => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', {});
    storage.listOfflinePackages.mockResolvedValue([]);
    storage.clearDeniedOfflineOwner.mockResolvedValue(true);
    const refusal = new Response(null, { status: 403 });
    const read = vi.spyOn(refusal, 'json');
    const fetch = vi.fn<(_url: string, _init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json({ assignments: [changed] }))
      .mockResolvedValueOnce(verifiedResponse(changed))
      .mockImplementationOnce(async (_url, init) => {
        read.mockImplementation(() => new Promise((_, reject) => {
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
        }));
        return refusal;
      });
    vi.stubGlobal('fetch', fetch);
    const { run, denied } = start();
    const controller = new AbortController();
    const result = run(controller.signal).catch(error => error);

    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      if (cancelled) {
        controller.abort();
        await expect(result).resolves.toHaveProperty('name', 'AbortError');
        expect(storage.clearDeniedOfflineOwner).not.toHaveBeenCalled();
        expect(denied).not.toHaveBeenCalled();
      } else {
        await vi.advanceTimersByTimeAsync(30_000);
        await expect(result).resolves.toHaveProperty('status', 403);
        expect(storage.clearDeniedOfflineOwner).toHaveBeenCalledExactlyOnceWith(claim, expect.any(AbortSignal));
        expect(denied).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 403 }));
      }
      expect(storage.promoteOfflinePackage).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      await result;
    }
  });
});
