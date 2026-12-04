import { actionKey, ApiError, json, request, unconfirmedResponse } from './api';

const mib = 1024 * 1024;
const chunkSize = 4 * mib;
const receiptIntervalMs = 15_000;
const receiptRequestMs = 10_000;
export const maxCadUploadSize = 250 * mib;
export const legacyCadUploadSize = 32 * mib;
const uploads = '/cad/uploads';

export type CadUploadTarget = { projectId?: string; baseRevisionId?: string };
type PendingUpload = { key: string; protocol?: 'resumable' | 'legacy'; id?: string };
type Chunk = { offset: number; size: number; sha256: string };
type Upload = { id: string; offset: number; size: number; chunkSize: number; chunks: Chunk[]; completed: boolean };
export type CadUploadProgress = {
  phase: 'starting' | 'verifying' | 'transferring' | 'finalizing' | 'legacy';
  confirmed: number;
  total: number;
};

export class CadUploadFileMismatch extends ApiError {
  constructor() {
    super(422, 'Выбранный файл отличается от первоначального. Выберите тот же файл или начните загрузку заново.');
    this.name = 'CadUploadFileMismatch';
  }
}

export type CadUploadAttempt = {
  file: File;
  target: CadUploadTarget;
  storageKey: string;
  pending: PendingUpload;
  resumed: boolean;
};

export function supportsResumableCadUpload() {
  return typeof globalThis.crypto?.subtle?.digest === 'function';
}

function readPending(storageKey: string): PendingUpload | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null') as Partial<PendingUpload> | null;
    if (!saved || typeof saved.key !== 'string' || !/^[a-f0-9]{32}$/u.test(saved.key)) return undefined;
    if (saved.protocol !== undefined && saved.protocol !== 'resumable' && saved.protocol !== 'legacy') return undefined;
    if (saved.id !== undefined && (saved.protocol !== 'resumable' || typeof saved.id !== 'string' || !/^[a-z0-9-]{1,80}$/iu.test(saved.id))) {
      return undefined;
    }
    return { key: saved.key, protocol: saved.protocol, id: saved.id };
  } catch {
    return undefined;
  }
}

export function createCadUploadAttempt(file: File, target: CadUploadTarget = {}, replace = false): CadUploadAttempt {
  const storageKey = `pero:cad-upload:${JSON.stringify([target.projectId, target.baseRevisionId, file.name, file.size])}`;
  const saved = replace ? undefined : readPending(storageKey);
  return { file, target, storageKey, pending: saved ?? { key: actionKey() }, resumed: !!saved };
}

function remember(attempt: CadUploadAttempt) {
  try { sessionStorage.setItem(attempt.storageKey, JSON.stringify(attempt.pending)); }
  catch { /* В этой вкладке продолжение доступно до обновления страницы. */ }
}

export function forgetCadUpload(attempt: CadUploadAttempt) {
  try {
    if (readPending(attempt.storageKey)?.key === attempt.pending.key) sessionStorage.removeItem(attempt.storageKey);
  } catch { /* Незавершённое состояние уже недоступно. */ }
}

const invalidUpload = () => new ApiError(502, 'Сервер вернул неверное состояние загрузки.');

function startUnavailable(failure: unknown) {
  return failure instanceof ApiError && (failure.status === 501 || failure.status === 404 &&
    (/^not found$/iu.test(failure.message) || failure.message === 'Сервис временно недоступен.'));
}

function uploadState(result: { upload?: Upload }, size: number, id?: string) {
  const { upload } = result;
  if (!upload || typeof upload.id !== 'string' || !/^[a-z0-9-]{1,80}$/iu.test(upload.id) ||
    (id !== undefined && upload.id !== id) || upload.size !== size || upload.chunkSize !== chunkSize ||
    typeof upload.completed !== 'boolean' || !Array.isArray(upload.chunks)) throw invalidUpload();
  let confirmed = 0;
  for (const chunk of upload.chunks) {
    if (confirmed >= size || chunk?.offset !== confirmed || chunk.size !== Math.min(chunkSize, size - confirmed) ||
      typeof chunk.sha256 !== 'string' || !/^[a-f0-9]{64}$/iu.test(chunk.sha256)) throw invalidUpload();
    confirmed += chunk.size;
  }
  if (upload.offset !== confirmed || upload.completed && confirmed !== size) throw invalidUpload();
  return upload;
}

function uploadRequest<T>(path: string, signal: AbortSignal, init?: RequestInit) {
  signal.throwIfAborted();
  return request<T>(path, { signal, mode: 'same-origin', redirect: 'error', ...init });
}

function followAbort(signal: AbortSignal, controller: AbortController) {
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  return () => signal.removeEventListener('abort', abort);
}

async function transferChunk(offset: number, signal: AbortSignal, send: (signal: AbortSignal) => Promise<Upload>,
  read: (signal: AbortSignal) => Promise<Upload>) {
  signal.throwIfAborted();
  const pending = new AbortController();
  const unfollow = followAbort(signal, pending);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const receipt = new Promise<Upload>((resolve, reject) => {
    function schedule() {
      if (!pending.signal.aborted) timer = setTimeout(() => { void check(); }, receiptIntervalMs);
    }
    async function check() {
      if (pending.signal.aborted) return;
      const request = new AbortController();
      const unfollowRequest = followAbort(pending.signal, request);
      const deadline = setTimeout(() => request.abort(new DOMException('Сервис долго не подтверждает загрузку.', 'TimeoutError')),
        receiptRequestMs);
      try {
        const state = await read(request.signal);
        if (!pending.signal.aborted && state.offset !== offset) {
          resolve(state);
          return;
        }
      } catch (failure) {
        if (!pending.signal.aborted && !unconfirmedResponse(failure)) {
          reject(failure);
          return;
        }
      } finally {
        clearTimeout(deadline);
        unfollowRequest();
      }
      schedule();
    }
    schedule();
  });
  try {
    return await Promise.race([send(pending.signal), receipt]);
  } finally {
    clearTimeout(timer);
    unfollow();
    pending.abort();
  }
}

async function retryUnconfirmed<T>(send: () => Promise<T>, signal: AbortSignal, canRetry = unconfirmedResponse) {
  try { return await send(); }
  catch (failure) {
    signal.throwIfAborted();
    if (!canRetry(failure)) throw failure;
    return send();
  }
}

async function oldUpload<T>(attempt: CadUploadAttempt, signal: AbortSignal, onProgress: (progress: CadUploadProgress) => void) {
  const { file, target, pending } = attempt;
  if (file.size > legacyCadUploadSize) throw new ApiError(413, 'В этом режиме можно загрузить файл размером до 32 МиБ.');
  pending.protocol = 'legacy';
  remember(attempt);
  onProgress({ phase: 'legacy', confirmed: 0, total: file.size });
  const form = new FormData();
  form.append('file', file);
  if (target.baseRevisionId) form.append('baseRevisionId', target.baseRevisionId);
  const path = target.projectId ? `/cad/projects/${encodeURIComponent(target.projectId)}/imports` : '/cad/imports';
  return (await uploadRequest<{ project: T }>(path, signal, {
    method: 'POST', body: form, headers: { 'Idempotency-Key': pending.key },
  })).project;
}

export async function uploadCadFile<T>(attempt: CadUploadAttempt, signal: AbortSignal, onProgress: (progress: CadUploadProgress) => void): Promise<T> {
  const { file, target, pending } = attempt;
  const total = file.size;
  if (!total) throw new ApiError(400, 'Файл пуст.');
  if (total > maxCadUploadSize) throw new ApiError(413, 'Выберите файл размером до 250 МиБ.');
  signal.throwIfAborted();
  if (pending.protocol === 'legacy' || !supportsResumableCadUpload()) {
    if (pending.protocol === 'resumable') throw new ApiError(503, 'Для продолжения загрузки откройте сайт по HTTPS.');
    return oldUpload<T>(attempt, signal, onProgress);
  }
  remember(attempt);
  let offset = 0;
  const report = (phase: CadUploadProgress['phase']) => onProgress({ phase, confirmed: offset, total });
  report('starting');
  const read = async (id: string, active = signal) => uploadState(await uploadRequest<{ upload: Upload }>(
    `${uploads}/${encodeURIComponent(id)}`, active), total, id);
  let upload: Upload | undefined;
  if (pending.id) {
    try { upload = await read(pending.id); }
    catch (failure) {
      signal.throwIfAborted();
      if (!(failure instanceof ApiError) || ![404, 410].includes(failure.status)) throw failure;
      pending.id = undefined;
      remember(attempt);
    }
  }
  if (!upload) {
    try {
      const start = () => uploadRequest<{ upload: Upload }>(uploads, signal, json({
        sourceName: file.name, size: total, ...target,
      }, pending.key));
      const started = await retryUnconfirmed(start, signal, failure => !startUnavailable(failure) && unconfirmedResponse(failure));
      upload = uploadState(started, total);
    } catch (failure) {
      signal.throwIfAborted();
      if (pending.protocol !== 'resumable' && startUnavailable(failure)) {
        return oldUpload<T>(attempt, signal, onProgress);
      }
      throw failure;
    }
  }
  signal.throwIfAborted();
  pending.protocol = 'resumable';
  pending.id = upload.id;
  remember(attempt);

  const id = upload.id;
  const path = `${uploads}/${encodeURIComponent(id)}`;
  const verified: Chunk[] = [];
  async function confirm(state: Upload) {
    signal.throwIfAborted();
    if (state.offset < offset) throw invalidUpload();
    for (const [index, chunk] of state.chunks.entries()) {
      const previous = verified[index];
      if (previous) {
        if (previous.sha256.toLowerCase() !== chunk.sha256.toLowerCase()) throw invalidUpload();
        continue;
      }
      const bytes = await file.slice(chunk.offset, chunk.offset + chunk.size).arrayBuffer();
      signal.throwIfAborted();
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      signal.throwIfAborted();
      const sha256 = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
      if (sha256 !== chunk.sha256.toLowerCase()) throw new CadUploadFileMismatch();
      verified.push(chunk);
      offset += chunk.size;
      report('verifying');
    }
  }
  if (upload.offset) report('verifying');
  await confirm(upload);

  let unchanged = false;
  while (offset < total) {
    report('transferring');
    // В WebKit отправка срезов Blob через Fetch повторяла первый диапазон файла.
    const bytes = await file.slice(offset, Math.min(offset + chunkSize, total)).arrayBuffer();
    signal.throwIfAborted();
    let next: Upload;
    try {
      const send = async (active: AbortSignal) => uploadState(await uploadRequest<{ upload: Upload }>(path + '/chunks', active, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'Upload-Offset': String(offset) },
        body: bytes,
      }), total, id);
      next = await transferChunk(offset, signal, send, active => read(id, active));
      if (next.offset === offset) throw invalidUpload();
    } catch (failure) {
      signal.throwIfAborted();
      if (!unconfirmedResponse(failure) && !(failure instanceof ApiError && failure.status === 409)) throw failure;
      report('verifying');
      next = await read(id);
      if (next.offset === offset) {
        if (unchanged) throw failure;
        unchanged = true;
        continue;
      }
    }
    await confirm(next);
    unchanged = false;
  }

  report('finalizing');
  const complete = () => uploadRequest<{ project: T }>(path + '/complete', signal, { method: 'POST' });
  return (await retryUnconfirmed(complete, signal)).project;
}
