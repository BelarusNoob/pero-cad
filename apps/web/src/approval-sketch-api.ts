import type { ApprovalSketch, SketchCreate, SketchDraft, SketchSummary } from '../../../packages/web-model/src/approval-sketch-types.js';
import { ApiError, json, request } from './api';
import type { CadProjectSummary } from './cad-library-api';

const endpoint = '/cad/sketches';
const sketchPath = (id: string) => `${endpoint}/${encodeURIComponent(id)}`;

export type SketchModel = CadProjectSummary & { revisions: { id: string; number: number }[] };

export async function readSketchModels(signal: AbortSignal) {
  return (await request<{ projects: CadProjectSummary[] }>('/cad/projects', { signal, redirect: 'error' })).projects;
}

export async function readSketchModel(id: string, signal: AbortSignal) {
  const { project } = await request<{ project: SketchModel }>(`/cad/projects/${encodeURIComponent(id)}`, { signal, redirect: 'error' });
  signal.throwIfAborted();
  if (project?.id !== id) throw new ApiError(409, 'Получена другая модель. Выберите источник повторно.');
  return project;
}

export async function readApprovalSketches(signal: AbortSignal) {
  return (await request<{ sketches: SketchSummary[] }>(endpoint, { signal, redirect: 'error' })).sketches;
}

export async function createApprovalSketch(source: SketchCreate, signal: AbortSignal) {
  const { sketch } = await request<{ sketch: ApprovalSketch }>(endpoint, { ...json(source), signal, redirect: 'error' });
  signal.throwIfAborted();
  if (sketch?.source.kind !== source.kind || source.kind === 'model' && sketch.source.kind === 'model' &&
    (sketch.source.projectId !== source.projectId || sketch.source.revisionId !== source.revisionId)) {
    throw new ApiError(409, 'Эскиз создан для другого источника. Проверьте список эскизов.');
  }
  return sketch;
}

export async function readApprovalSketch(id: string, signal: AbortSignal) {
  const { sketch } = await request<{ sketch: ApprovalSketch }>(sketchPath(id), { signal, redirect: 'error' });
  signal.throwIfAborted();
  if (sketch?.id !== id) throw new ApiError(409, 'Получен другой эскиз. Откройте эскиз повторно.');
  return sketch;
}

export async function saveApprovalSketch(id: string, expectedVersion: number, draft: SketchDraft, signal: AbortSignal) {
  const { sketch } = await request<{ sketch: ApprovalSketch }>(sketchPath(id), {
    ...json({ expectedVersion, draft }), signal, redirect: 'error',
  });
  signal.throwIfAborted();
  if (sketch?.id !== id || sketch.version !== expectedVersion + 1) {
    throw new ApiError(409, 'Версия эскиза изменилась. Откройте сохранённую версию.');
  }
  return sketch;
}

export async function readApprovalSketchPdf(sketch: SketchSummary, sheets: string[] | undefined, signal: AbortSignal) {
  const query = new URLSearchParams({ version: String(sketch.version) });
  if (sheets?.length) query.set('sheets', sheets.join(','));
  const response = await fetch(`/api/web${sketchPath(sketch.id)}/pdf?${query}`, {
    signal, mode: 'same-origin', cache: 'no-store', redirect: 'error',
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new ApiError(response.status, typeof data?.error === 'string' ? data.error : 'Не удалось скачать PDF.');
  }
  const revision = sketch.source.kind === 'model' ? sketch.source.revisionId : null;
  if (response.headers.get('X-Pero-Sketch-Id') !== sketch.id ||
    response.headers.get('X-Pero-Sketch-Version') !== String(sketch.version) || response.headers.get('X-Pero-Revision-Id') !== revision) {
    throw new ApiError(409, 'PDF относится к другой версии эскиза.');
  }
  if (response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/pdf') {
    throw new ApiError(502, 'Сервер не вернул PDF.');
  }
  const blob = await response.blob();
  signal.throwIfAborted();
  if (!blob.size) throw new ApiError(502, 'Сервер вернул пустой PDF.');
  return { blob, filename: `sketch-v${sketch.version}.pdf` };
}
