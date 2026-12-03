import type { OfflinePackageRecord } from '../../../packages/web-model/src/assembly-offline-contract.js';
import { ApiError } from './api';
import { readOfflineFile } from './offline-assembly';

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
  if (!record.manifest.files.some(file => file.path === path && file.mime === 'image/svg+xml')) {
    throw new ApiError(422, 'Этот вид не сохранён офлайн.');
  }
  const blob = await readOfflineFile(record, path, signal);
  signal.throwIfAborted();
  if (blob.type !== 'image/svg+xml' || !blob.size) throw new ApiError(422, 'Чертёж офлайн-комплекта повреждён.');
  return blob;
}
