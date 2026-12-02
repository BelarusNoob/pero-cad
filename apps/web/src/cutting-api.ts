import type { CuttingPlacement, CuttingReply, CuttingSettings } from '../../../packages/web-model/src/cutting-types.js';
import { ApiError, json, request } from './api';
import { revisionNumber } from './format';

export type CuttingTarget = { projectId: string; revisionId: string };
export type CuttingFormat = 'csv' | 'dxf';
export type CuttingWrite = { expectedVersion: number; settings: CuttingSettings; placements?: CuttingPlacement[] };

const exportMime = { csv: 'text/csv', dxf: 'image/vnd.dxf' };

const cuttingPath = ({ projectId, revisionId }: CuttingTarget) =>
  `/cad/projects/${encodeURIComponent(projectId)}/revisions/${encodeURIComponent(revisionId)}/cutting`;

function exactRevision(target: CuttingTarget, revision: string | null) {
  if (revision !== target.revisionId) throw new ApiError(409, 'Редакция изменилась. Откройте раскрой повторно.');
}

export async function readCutting(target: CuttingTarget, signal: AbortSignal) {
  const reply = await request<CuttingReply>(cuttingPath(target), { signal, redirect: 'error' });
  signal.throwIfAborted();
  exactRevision(target, reply.revisionId);
  return reply;
}

export async function saveCutting(target: CuttingTarget, payload: CuttingWrite, signal: AbortSignal) {
  const reply = await request<CuttingReply>(cuttingPath(target), { ...json(payload), signal, redirect: 'error' });
  signal.throwIfAborted();
  exactRevision(target, reply.revisionId);
  if (reply.draft?.version !== payload.expectedVersion + 1) {
    throw new ApiError(409, 'Версия карты изменилась. Загрузите сохранённую карту.');
  }
  return reply;
}

export async function readCuttingFile(target: CuttingTarget, format: CuttingFormat, version: number, number: number,
  signal: AbortSignal) {
  const query = new URLSearchParams({ format, version: String(version) });
  const response = await fetch(`/api/web${cuttingPath(target)}/export?${query}`, {
    signal, mode: 'same-origin', cache: 'no-store', redirect: 'error',
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new ApiError(response.status, typeof data?.error === 'string' ? data.error : 'Сервис временно недоступен.');
  }
  exactRevision(target, response.headers.get('X-Pero-Revision-Id'));
  if (response.headers.get('X-Pero-Cutting-Version') !== String(version)) {
    throw new ApiError(409, 'Версия карты изменилась. Загрузите сохранённую карту.');
  }
  const mime = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (mime !== exportMime[format]) {
    throw new ApiError(502, `Сервер не вернул файл ${format.toUpperCase()}.`);
  }
  const blob = await response.blob();
  signal.throwIfAborted();
  if (!blob.size) throw new ApiError(502, 'Сервер вернул пустой файл.');
  return { blob, filename: `cutting-rev-${revisionNumber(number)}-v${version}.${format}` };
}
