import type { ProductionSheet } from '../../../packages/web-model/src/production-sheet-types.js';
import { ApiError, request } from './api';

export type ProductionSheetTarget = { revisionId: string } & (
  { projectId: string; assignmentId?: never } | { assignmentId: string; projectId?: never }
);

export async function readProductionSheet(target: ProductionSheetTarget, signal: AbortSignal): Promise<ProductionSheet> {
  const { projectId, assignmentId, revisionId } = target;
  const path = assignmentId !== undefined
    ? `/assembly/assignments/${encodeURIComponent(assignmentId)}`
    : `/cad/projects/${encodeURIComponent(projectId)}/revisions/${encodeURIComponent(revisionId)}`;
  const response = await request<{ revisionId: string; sheet: ProductionSheet }>(`${path}/production-sheet`, {
    signal, redirect: 'error',
  });
  if (response.revisionId !== revisionId) throw new ApiError(409, 'Редакция изменилась. Откройте ведомость повторно.');
  return response.sheet;
}
