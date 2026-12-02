import type { PanelDrawingEntry, PanelDrawingView } from '../../../packages/web-model/src/part-drawing-types.js';
import { ApiError } from './api';
import { readReviewAsset } from './review-api';
import type { ReviewPublication } from './review-api';

export type PartDrawingTarget = { revisionId: string } & (
  { kind: 'owner'; projectId: string } | { kind: 'assembly'; assignmentId: string } |
  { kind: 'review'; publication: ReviewPublication }
);

export type PartDrawingSelection = { part: PanelDrawingEntry } & (
  { view: Exclude<PanelDrawingView, 'edge'> } | { view: 'edge'; edge: number }
);

type DrawingResource = '/drawings' | `/drawings/${string}?${string}`;

async function requestDrawing(target: PartDrawingTarget, asset: DrawingResource, signal: AbortSignal) {
  if (target.kind === 'review') return readReviewAsset(target.publication, asset, signal);
  signal.throwIfAborted();
  const path = target.kind === 'owner'
    ? `/cad/projects/${encodeURIComponent(target.projectId)}/revisions/${encodeURIComponent(target.revisionId)}`
    : `/assembly/assignments/${encodeURIComponent(target.assignmentId)}`;
  const response = await fetch('/api/web' + path + asset, { signal, mode: 'same-origin', cache: 'no-store', redirect: 'error' });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new ApiError(response.status, typeof body?.error === 'string' ? body.error : 'Сервис временно недоступен.');
  }
  return response;
}

function exactRevision(target: PartDrawingTarget, revisionId: string | null) {
  if (revisionId !== target.revisionId) throw new ApiError(409, 'Редакция изменилась. Откройте чертежи повторно.');
}

export async function readPartDrawingList(target: PartDrawingTarget, signal: AbortSignal): Promise<PanelDrawingEntry[]> {
  const response = await requestDrawing(target, '/drawings', signal);
  const data = await response.json().catch(() => null) as { revisionId: string; parts: PanelDrawingEntry[] } | null;
  signal.throwIfAborted();
  if (!data || !Array.isArray(data.parts)) throw new ApiError(502, 'Сервер не вернул список чертежей.');
  exactRevision(target, data.revisionId);
  return data.parts;
}

export async function readPartDrawing(target: PartDrawingTarget, selection: PartDrawingSelection, signal: AbortSignal) {
  const params = new URLSearchParams({ view: selection.view });
  if (selection.view === 'edge') params.set('edge', String(selection.edge));
  const response = await requestDrawing(target, `/drawings/${encodeURIComponent(selection.part.partId)}?${params}`, signal);
  exactRevision(target, response.headers.get('X-Pero-Revision-Id'));
  if (response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() !== 'image/svg+xml') {
    throw new ApiError(502, 'Сервер не вернул чертёж SVG.');
  }
  const blob = await response.blob();
  signal.throwIfAborted();
  if (target.kind === 'review') target.publication.signal.throwIfAborted();
  if (!blob.size) throw new ApiError(502, 'Сервер вернул пустой чертёж.');
  const number = [...selection.part.number.trim().normalize('NFC').replace(/[^\p{L}\p{N}._-]/gu, '-')].slice(0, 60).join('');
  return { blob, filename: `detail-${number || 'panel'}-${selection.view}.svg` };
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
