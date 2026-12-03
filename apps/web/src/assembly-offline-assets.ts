import {
  isOfflineAssemblySvgPath, offlineAssemblySvgByteLimit, type OfflinePackageRecord,
} from '../../../packages/web-model/src/assembly-offline-contract.js';
import { ApiError } from './api';
import { readOfflineFile } from './offline-assembly';
import { createOfflineAssemblySvgDecoder } from './offline-assembly-bundle';

export function exactOfflineAssignment(record: OfflinePackageRecord, assignmentId: string, revisionId: string) {
  const { assignment } = record.manifest;
  if (assignment.id !== assignmentId || assignment.revision.id !== revisionId) {
    throw new ApiError(409, 'Офлайн-комплект относится к другой редакции назначения.');
  }
}

export async function readOfflineAssemblyJson<T>(record: OfflinePackageRecord, path: string, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const blob = await readOfflineFile(record, path, signal);
  if (blob.type !== 'application/json') throw new ApiError(422, 'Данные офлайн-комплекта повреждены.');
  const data = await blob.text().then(text => JSON.parse(text) as T).catch(() => undefined);
  signal.throwIfAborted();
  if (data === undefined || data === null) throw new ApiError(422, 'Данные офлайн-комплекта повреждены.');
  return data;
}

export async function readOfflineAssemblySvg(record: OfflinePackageRecord, path: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const file = record.manifest.files.find(entry => entry.path === path);
  if (!file || (file.mime !== 'image/svg+xml' && !(file.mime === 'application/gzip' && isOfflineAssemblySvgPath(path)))) {
    throw new ApiError(422, 'Этот вид не сохранён офлайн.');
  }
  const blob = await readOfflineFile(record, path, signal);
  signal.throwIfAborted();
  if (blob.type !== file.mime || !blob.size) throw damagedDrawing();
  return file.mime === 'image/svg+xml' ? blob : decodeDrawing(blob, signal);
}

function damagedDrawing() {
  return new ApiError(422, 'Чертёж офлайн-комплекта повреждён.');
}

async function decodeDrawing(blob: Blob, signal: AbortSignal): Promise<Blob> {
  const decoder = createOfflineAssemblySvgDecoder();
  if (!decoder) throw new ApiError(422, 'Браузер не поддерживает распаковку офлайн-чертежа.');
  let offset = 0;
  // Маленькая порция ограничивает объём, который декодер может выдать между проверками.
  const compressed = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      signal.throwIfAborted();
      const end = Math.min(blob.size, offset + 4_096);
      const bytes = await blob.slice(offset, end).arrayBuffer();
      signal.throwIfAborted();
      controller.enqueue(new Uint8Array(bytes));
      offset = end;
      if (offset === blob.size) controller.close();
    },
  });
  const reader = compressed.pipeThrough(decoder, { signal }).getReader();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > offlineAssemblySvgByteLimit) throw new ApiError(422, 'Распакованный чертёж превышает 6 МиБ.');
      parts.push(value);
    }
    if (!bytes) throw damagedDrawing();
    return new Blob(parts, { type: 'image/svg+xml' });
  } catch (error) {
    void reader.cancel(error).catch(() => undefined);
    signal.throwIfAborted();
    throw error instanceof ApiError ? error : damagedDrawing();
  } finally {
    reader.releaseLock();
  }
}
