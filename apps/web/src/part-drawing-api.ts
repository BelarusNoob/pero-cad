import { offlineDrawingPath } from '../../../packages/web-model/src/assembly-offline-contract.js';
import type { OfflinePackageRecord } from '../../../packages/web-model/src/assembly-offline-contract.js';
import type { DrawingFileFormat, AssemblyPackageFormat } from '../../../packages/web-model/src/assembly-document-types.js';
import type { PanelDrawingEntry, PanelDrawingView } from '../../../packages/web-model/src/part-drawing-types.js';
import { ApiError } from './api';
import { exactOfflineAssignment, readOfflineAssemblyJson, readOfflineAssemblySvg } from './assembly-offline-assets';
import { readReviewAsset } from './review-api';
import type { ReviewDrawingResource, ReviewPublication } from './review-api';

export type PartDrawingTarget = { revisionId: string } & (
  { kind: 'owner'; projectId: string } | { kind: 'assembly'; assignmentId: string } |
  { kind: 'review'; publication: ReviewPublication } | { kind: 'offline'; assignmentId: string; record: OfflinePackageRecord }
);

export type PartDrawingSelection = { part: PanelDrawingEntry } & (
  { view: Exclude<PanelDrawingView, 'edge'> } | { view: 'edge'; edge: number }
);

export type DrawingFile = { blob: Blob; filename: string };

export function drawingUrl(target: Extract<PartDrawingTarget, { kind: 'owner' | 'assembly' }>, asset: ReviewDrawingResource) {
  const path = target.kind === 'owner'
    ? `/cad/projects/${encodeURIComponent(target.projectId)}/revisions/${encodeURIComponent(target.revisionId)}`
    : `/assembly/assignments/${encodeURIComponent(target.assignmentId)}`;
  return '/api/web' + path + asset;
}

export async function requestDrawing(target: PartDrawingTarget, asset: ReviewDrawingResource, signal: AbortSignal) {
  if (target.kind === 'review') return readReviewAsset(target.publication, asset, signal);
  if (target.kind === 'offline') throw new ApiError(400, 'Для этой выгрузки нужно подключение к сети.');
  signal.throwIfAborted();
  const response = await fetch(drawingUrl(target, asset), { signal, mode: 'same-origin', cache: 'no-store', redirect: 'error' });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new ApiError(response.status, typeof body?.error === 'string' ? body.error : 'Сервис временно недоступен.');
  }
  return response;
}

export function exactDrawingRevision(target: PartDrawingTarget, revisionId: string | null) {
  if (revisionId !== target.revisionId) throw new ApiError(409, 'Редакция изменилась. Откройте чертежи повторно.');
}

export async function readPartDrawingList(target: PartDrawingTarget, signal: AbortSignal): Promise<PanelDrawingEntry[]> {
  if (target.kind === 'offline') exactOfflineAssignment(target.record, target.assignmentId, target.revisionId);
  type EntryList = { revisionId: string; parts: PanelDrawingEntry[] };
  const data = target.kind === 'offline'
    ? await readOfflineAssemblyJson<EntryList>(target.record, 'drawings/index.json', signal)
    : await (await requestDrawing(target, '/drawings', signal)).json().catch(() => null) as EntryList | null;
  signal.throwIfAborted();
  if (target.kind === 'review') target.publication.signal.throwIfAborted();
  if (!data || !Array.isArray(data.parts)) throw new ApiError(502, 'Сервер не вернул список чертежей.');
  exactDrawingRevision(target, data.revisionId);
  return data.parts;
}

const drawingMime: Record<DrawingFileFormat | AssemblyPackageFormat, string> = {
  svg: 'image/svg+xml', png: 'image/png', pdf: 'application/pdf', zip: 'application/zip',
};

export async function readDrawingFile(target: PartDrawingTarget, response: Response, format: DrawingFileFormat | AssemblyPackageFormat,
  filename: string, signal: AbortSignal): Promise<DrawingFile> {
  exactDrawingRevision(target, response.headers.get('X-Pero-Revision-Id'));
  if (response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() !== drawingMime[format]) {
    throw new ApiError(502, `Сервер не вернул файл ${format.toUpperCase()}.`);
  }
  const blob = await response.blob();
  signal.throwIfAborted();
  if (target.kind === 'review') target.publication.signal.throwIfAborted();
  if (!blob.size) throw new ApiError(502, 'Сервер вернул пустой файл.');
  return { blob, filename };
}

export function safeDrawingName(value: string) {
  return [...value.trim().normalize('NFC').replace(/[^\p{L}\p{N}._-]/gu, '-')].slice(0, 60).join('');
}

export async function readPartDrawing(target: PartDrawingTarget, selection: PartDrawingSelection, signal: AbortSignal,
  format?: DrawingFileFormat) {
  const number = safeDrawingName(selection.part.number) || 'panel';
  const extension = format ?? 'svg';
  const filename = `detail-${number}-${selection.view}.${extension}`;
  if (target.kind === 'offline') {
    exactOfflineAssignment(target.record, target.assignmentId, target.revisionId);
    if (extension !== 'svg') throw new ApiError(400, 'Для выгрузки PNG или PDF нужно подключение к сети.');
    const parts = await readPartDrawingList(target, signal);
    const index = parts.findIndex(part => part.partId === selection.part.partId);
    if (index < 0) throw new ApiError(422, 'В офлайн-комплекте нет чертежа этой детали.');
    const edge = selection.view === 'edge' ? selection.edge : undefined;
    if (edge !== undefined && !parts[index].edges.some(item => item.index === edge)) {
      throw new ApiError(422, 'В офлайн-комплекте нет чертежа этого торца.');
    }
    const blob = await readOfflineAssemblySvg(target.record, offlineDrawingPath(index, selection.view, edge), signal);
    return { blob, filename };
  }
  const params = new URLSearchParams({ view: selection.view });
  if (selection.view === 'edge') params.set('edge', String(selection.edge));
  if (format) params.set('format', format);
  const response = await requestDrawing(target, `/drawings/${encodeURIComponent(selection.part.partId)}?${params}`, signal);
  return readDrawingFile(target, response, extension, filename, signal);
}

export type ReviewDrawingGrant = { signal: AbortSignal; generation: number };

export function createReviewDrawingGate(publication: AbortSignal) {
  let active: { controller: AbortController; grant: ReviewDrawingGrant } | undefined;
  let generation = 0;
  return {
    setAllowed(allowed: boolean): ReviewDrawingGrant | undefined {
      if (!allowed || publication.aborted) {
        active?.controller.abort();
        active = undefined;
      } else if (!active) {
        const controller = new AbortController();
        active = { controller, grant: { signal: AbortSignal.any([publication, controller.signal]), generation: ++generation } };
      }
      return active?.grant;
    },
  };
}
