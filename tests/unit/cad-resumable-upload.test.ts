import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';

const chunkSize = 4 * 1024 * 1024;
const uploadId = 'c0bf0779-3e2e-4323-bf98-a619f31d634f';
const root = '/api/web/cad/uploads';
const project = { id: 'fixture-project' };

function storage() {
  const values = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
}

async function manifest(bytes: Blob, offset = 0) {
  return { offset, size: bytes.size, sha256: createHash('sha256').update(Buffer.from(await bytes.arrayBuffer())).digest('hex') };
}

function response(size: number, chunks: { offset: number; size: number; sha256: string }[] = [], id = uploadId) {
  return Response.json({ upload: { id, size, offset: chunks.reduce((total, chunk) => total + chunk.size, 0), chunkSize, chunks, completed: false } });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('показывает предел 250 МиБ и индикатор подтверждённой передачи в форме импорта', async () => {
  const source = await readFile(new URL('../../apps/web/src/CadImport.tsx', import.meta.url), 'utf8');
  expect(source.includes('250 МиБ')).toBe(true);
  expect(source).toContain('<Progress');
});

it('после потери ответа сверяет подтверждённую часть и продолжает со смещения сервера', async () => {
  const { createCadUploadAttempt, uploadCadFile } = await import('../../apps/web/src/cad-resumable-upload.js');
  const file = new File([new Uint8Array(chunkSize), 'end'], 'fixture.b3d');
  const chunks = [await manifest(file.slice(0, chunkSize)), await manifest(file.slice(chunkSize), chunkSize)];
  const offsets: number[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    if (url === root) return response(file.size);
    if (url === root + '/' + uploadId) return response(file.size, chunks.slice(0, 1));
    if (String(url).endsWith('/complete')) return Response.json({ project }, { status: 202 });
    const offset = Number(new Headers(init?.headers).get('Upload-Offset'));
    offsets.push(offset);
    if (!offset) throw new TypeError('Ответ потерян после записи.');
    return response(file.size, chunks);
  });
  storage();
  vi.stubGlobal('fetch', fetch);
  const progress = vi.fn();

  const result = await uploadCadFile<typeof project>(createCadUploadAttempt(file), new AbortController().signal, progress);

  expect(result).toEqual(project);
  expect(offsets).toEqual([0, chunkSize]);
  const sent = fetch.mock.calls.filter(([url]) => String(url).endsWith('/chunks'));
  for (const [index, [, init]] of sent.entries()) {
    expect(init?.body).toBeInstanceOf(ArrayBuffer);
    expect(createHash('sha256').update(new Uint8Array(init!.body as ArrayBuffer)).digest('hex')).toBe(chunks[index].sha256);
  }
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    root, root + '/' + uploadId + '/chunks', root + '/' + uploadId, root + '/' + uploadId + '/chunks',
    root + '/' + uploadId + '/complete',
  ]);
  expect(progress).toHaveBeenLastCalledWith({ phase: 'finalizing', confirmed: file.size, total: file.size });
});

it('сверяет сохранённую часть при зависшем ответе и отправляет следующую ровно один раз', async () => {
  const { createCadUploadAttempt, uploadCadFile } = await import('../../apps/web/src/cad-resumable-upload.js');
  const file = new File([new Uint8Array(chunkSize), 'end'], 'stalled.b3d');
  const chunks = [await manifest(file.slice(0, chunkSize)), await manifest(file.slice(chunkSize), chunkSize)];
  const offsets: number[] = [];
  let firstSignal!: AbortSignal;
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    if (url === root) return response(file.size);
    if (url === root + '/' + uploadId) return response(file.size, chunks.slice(0, 1));
    if (String(url).endsWith('/complete')) return Response.json({ project }, { status: 202 });
    const offset = Number(new Headers(init?.headers).get('Upload-Offset'));
    offsets.push(offset);
    if (offset > 0) return response(file.size, chunks);
    firstSignal = init!.signal!;
    return new Promise((_resolve, reject) => firstSignal.addEventListener('abort', () => reject(firstSignal.reason), { once: true }));
  });
  storage();
  vi.stubGlobal('fetch', fetch);
  vi.useFakeTimers();
  const controller = new AbortController();
  const result = uploadCadFile(createCadUploadAttempt(file), controller.signal, vi.fn());
  void result.catch(() => undefined);

  try {
    await vi.waitFor(() => expect(offsets).toEqual([0]));
    await vi.advanceTimersByTimeAsync(15_000);

    expect(fetch.mock.calls.map(([url]) => url)).toContain(root + '/' + uploadId);
    await expect(result).resolves.toEqual(project);
    expect(firstSignal.aborted).toBe(true);
    expect(offsets).toEqual([0, chunkSize]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    controller.abort();
    await result.catch(() => undefined);
  }
});

it.each(['ответ сервера', 'отмена пользователем'])('сохраняет медленную передачу части до события: %s', async ending => {
  const { createCadUploadAttempt, uploadCadFile } = await import('../../apps/web/src/cad-resumable-upload.js');
  const file = new File(['native bytes'], 'slow.skp');
  const chunks = [await manifest(file)];
  let acknowledge!: (value: Response) => void;
  let chunkSignal!: AbortSignal;
  const receiptSignals: AbortSignal[] = [];
  let lookups = 0;
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    if (url === root) return response(file.size);
    if (url === root + '/' + uploadId) {
      if (++lookups === 2) return response(file.size);
      const active = init!.signal!;
      receiptSignals.push(active);
      return new Promise((_resolve, reject) => active.addEventListener('abort', () => reject(active.reason), { once: true }));
    }
    if (String(url).endsWith('/complete')) return Response.json({ project }, { status: 202 });
    chunkSignal = init!.signal!;
    return new Promise((resolve, reject) => {
      acknowledge = resolve;
      chunkSignal.addEventListener('abort', () => reject(chunkSignal.reason), { once: true });
    });
  });
  storage();
  vi.stubGlobal('fetch', fetch);
  vi.useFakeTimers();
  const controller = new AbortController();
  const result = uploadCadFile(createCadUploadAttempt(file), controller.signal, vi.fn());
  void result.catch(() => undefined);

  try {
    await vi.waitFor(() => expect(chunkSignal).toBeDefined());
    await vi.advanceTimersByTimeAsync(55_000);

    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      root, root + '/' + uploadId + '/chunks', root + '/' + uploadId, root + '/' + uploadId, root + '/' + uploadId,
    ]);
    expect(chunkSignal.aborted).toBe(false);
    expect(receiptSignals.map(signal => signal.aborted)).toEqual([true, false]);
    if (ending === 'отмена пользователем') {
      controller.abort();
      await expect(result).rejects.toHaveProperty('name', 'AbortError');
    } else {
      acknowledge(response(file.size, chunks));
      await expect(result).resolves.toEqual(project);
    }
    expect(chunkSignal.aborted).toBe(true);
    expect(receiptSignals.map(signal => signal.aborted)).toEqual([true, true]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    controller.abort();
    await result.catch(() => undefined);
  }
});

it('после повторного выбора сверяет локальный SHA и отказывается дописывать другой файл даже с тем же именем и размером', async () => {
  const { createCadUploadAttempt, uploadCadFile } = await import('../../apps/web/src/cad-resumable-upload.js');
  const first = new File([new Uint8Array(chunkSize), 'one'], 'same.b3d');
  const another = new File([new Uint8Array(chunkSize).fill(1), 'two'], 'same.b3d');
  const saved = [await manifest(first.slice(0, chunkSize))];
  const target = { projectId: 'original-project', baseRevisionId: 'original-revision' };
  storage();
  let checkable = false;
  const fetch = vi.fn<typeof globalThis.fetch>(async url => {
    if (url === root) return response(first.size);
    if (url === root + '/' + uploadId && checkable) return response(first.size, saved);
    throw new TypeError('Нет связи.');
  });
  vi.stubGlobal('fetch', fetch);
  const canceled = new AbortController();
  await expect(uploadCadFile(createCadUploadAttempt(first, target), canceled.signal, vi.fn())).rejects.toThrow();
  checkable = true;
  fetch.mockClear();

  await expect(uploadCadFile(createCadUploadAttempt(another, target), new AbortController().signal, vi.fn()))
    .rejects.toMatchObject({ name: 'CadUploadFileMismatch' });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([root + '/' + uploadId]);
});

it('после истечения сессии сохраняет ключ, разрешает 409 сверкой и повторяет потерянный ответ завершения', async () => {
  const { createCadUploadAttempt, uploadCadFile } = await import('../../apps/web/src/cad-resumable-upload.js');
  const file = new File(['native bytes'], 'append.skp');
  const all = [await manifest(file)];
  const target = { projectId: 'original-project', baseRevisionId: 'original-revision' };
  const nextId = 'c0bf0779-3e2e-4323-bf98-a619f31d6340';
  storage();
  let first = true;
  let completions = 0;
  const startKeys: (string | null)[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    if (url === root) {
      startKeys.push(new Headers(init?.headers).get('Idempotency-Key'));
      expect(JSON.parse(String(init?.body))).toEqual({ sourceName: file.name, size: file.size, ...target });
      return response(file.size, [], first ? uploadId : nextId);
    }
    if (first) throw new TypeError('Нет связи.');
    if (url === root + '/' + uploadId) return Response.json({ error: 'Загрузка истекла.' }, { status: 410 });
    if (String(url).endsWith('/chunks')) return Response.json({ error: 'Смещение изменилось.', offset: file.size }, { status: 409 });
    if (url === root + '/' + nextId) return response(file.size, all, nextId);
    if (++completions === 1) throw new TypeError('Ответ завершения потерян.');
    return Response.json({ project }, { status: 202 });
  });
  vi.stubGlobal('fetch', fetch);
  await expect(uploadCadFile(createCadUploadAttempt(file, target), new AbortController().signal, vi.fn())).rejects.toThrow();
  first = false;
  fetch.mockClear();

  await expect(uploadCadFile(createCadUploadAttempt(file, target), new AbortController().signal, vi.fn())).resolves.toEqual(project);
  expect(startKeys).toEqual([expect.stringMatching(/^[a-f0-9]{32}$/u), startKeys[0]]);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    root + '/' + uploadId, root, root + '/' + nextId + '/chunks', root + '/' + nextId,
    root + '/' + nextId + '/complete', root + '/' + nextId + '/complete',
  ]);
});

it('использует multipart только когда маршрут запуска недоступен, сохраняя ошибку проекта', async () => {
  const { createCadUploadAttempt, uploadCadFile } = await import('../../apps/web/src/cad-resumable-upload.js');
  const file = new File(['fixture'], 'compatibility.b3d');
  const target = { projectId: 'fixture-project', baseRevisionId: 'fixture-revision' };
  storage();
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ error: 'Not Found' }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ project }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ error: 'Проект не найден.' }, { status: 404 }));
  vi.stubGlobal('fetch', fetch);
  const attempt = createCadUploadAttempt(file, target);
  const { signal } = new AbortController();

  await expect(uploadCadFile(attempt, signal, vi.fn())).resolves.toEqual(project);
  const [, multipart] = fetch.mock.calls[1];
  expect(multipart?.body).toBeInstanceOf(FormData);
  expect((multipart?.body as FormData).get('baseRevisionId')).toBe(target.baseRevisionId);
  const other = createCadUploadAttempt(file, { projectId: 'missing-project' });
  await expect(uploadCadFile(other, signal, vi.fn())).rejects.toMatchObject({ status: 404, message: 'Проект не найден.' });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([root, '/api/web/cad/projects/fixture-project/imports', root]);
});

it('переходит на multipart после 501 при первом запуске', async () => {
  const { createCadUploadAttempt, uploadCadFile } = await import('../../apps/web/src/cad-resumable-upload.js');
  const file = new File(['fixture'], 'unconfigured-storage.b3d');
  const { signal } = new AbortController();
  storage();
  const fetch = vi.fn<typeof globalThis.fetch>(async url => url === root
    ? Response.json({ error: 'Возобновляемая загрузка недоступна на этом сервере.' }, { status: 501 })
    : Response.json({ project }, { status: 202 }));
  vi.stubGlobal('fetch', fetch);

  await expect(uploadCadFile(createCadUploadAttempt(file), signal, vi.fn())).resolves.toEqual(project);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([root, '/api/web/cad/imports']);
});

it('сохраняет ошибку 501 для уже начатой загрузки при чтении и после истечения сессии', async () => {
  const { createCadUploadAttempt, uploadCadFile } = await import('../../apps/web/src/cad-resumable-upload.js');
  const file = new File(['fixture'], 'started.skp');
  const { signal } = new AbortController();
  storage();
  let phase: 'start' | 'readUnavailable' | 'expired' = 'start';
  const fetch = vi.fn<typeof globalThis.fetch>(async url => {
    if (phase === 'start') {
      if (url === root) return response(file.size);
      throw new TypeError('Нет связи.');
    }
    if (phase === 'expired' && url === root + '/' + uploadId) return Response.json({ error: 'Загрузка истекла.' }, { status: 410 });
    return Response.json({ error: 'Возобновляемая загрузка недоступна на этом сервере.' }, { status: 501 });
  });
  vi.stubGlobal('fetch', fetch);
  await expect(uploadCadFile(createCadUploadAttempt(file), signal, vi.fn())).rejects.toThrow();

  phase = 'readUnavailable';
  fetch.mockClear();
  await expect(uploadCadFile(createCadUploadAttempt(file), signal, vi.fn())).rejects.toMatchObject({ status: 501 });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([root + '/' + uploadId]);

  phase = 'expired';
  fetch.mockClear();
  await expect(uploadCadFile(createCadUploadAttempt(file), signal, vi.fn())).rejects.toMatchObject({ status: 501 });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([root + '/' + uploadId, root]);
});
