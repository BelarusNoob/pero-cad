import { parseCadLabelKey } from '../../../packages/web-model/src/cad-label-key.js';
import type { CadLabelIndex, CadLabelLookup } from '../../../packages/web-model/src/cad-label-types.js';
import { ApiError, json, request } from './api';

export type CadLabelTarget = { projectId: string; revisionId: string };

const labelPath = ({ projectId, revisionId }: CadLabelTarget) =>
  `/cad/projects/${encodeURIComponent(projectId)}/revisions/${encodeURIComponent(revisionId)}/labels`;

function exactRevision(target: CadLabelTarget, reply: CadLabelIndex) {
  if (reply.revisionId !== target.revisionId) throw new ApiError(409, 'Редакция изменилась. Откройте бирки повторно.');
  return reply;
}

export function cadLabelUrl(key: string, origin: string) {
  const url = new URL('/', origin);
  url.searchParams.set('label', key);
  return url.href;
}

export async function readCadLabels(target: CadLabelTarget, signal: AbortSignal) {
  const reply = await request<CadLabelIndex>(labelPath(target), { signal, redirect: 'error' });
  signal.throwIfAborted();
  return exactRevision(target, reply);
}

export async function issueCadOffcuts(target: CadLabelTarget, cuttingVersion: number, signal: AbortSignal) {
  const reply = await request<CadLabelIndex>(`${labelPath(target)}/offcuts`, {
    ...json({ cuttingVersion }), signal, redirect: 'error',
  });
  signal.throwIfAborted();
  exactRevision(target, reply);
  if (!reply.offcuts.some(record => record.cuttingVersion === cuttingVersion)) {
    throw new ApiError(409, 'Бирки для запрошенной карты не выданы. Обновите список.');
  }
  return reply;
}

export async function readCadLabel(key: string, signal: AbortSignal) {
  const expected = parseCadLabelKey(key);
  if (!expected) throw new ApiError(400, 'Адрес бирки не распознан.');
  const reply = await request<CadLabelLookup>(`/cad/labels/${encodeURIComponent(key)}`, { signal, redirect: 'error' });
  signal.throwIfAborted();
  if (reply.label?.key !== key || reply.label.kind !== expected.kind || reply.projectId !== expected.projectId ||
    reply.revisionId !== expected.revisionId) throw new ApiError(409, 'Получена другая бирка. Откройте ссылку повторно.');
  return reply;
}
