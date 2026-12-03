import type { OfflinePackageRecord } from '../../../packages/web-model/src/assembly-offline-contract.js';
import type { ProductionSheet } from '../../../packages/web-model/src/production-sheet-types.js';
import { ApiError, request } from './api';
import { exactOfflineAssignment, readOfflineAssemblyJson } from './assembly-offline-assets';

export type ProductionSheetTarget = { revisionId: string } & (
  { projectId: string; assignmentId?: never; offline?: never } | { assignmentId: string; projectId?: never; offline?: OfflinePackageRecord }
);

export async function readProductionSheet(target: ProductionSheetTarget, signal: AbortSignal): Promise<ProductionSheet> {
  const { projectId, assignmentId, revisionId, offline } = target;
  type SheetReply = { revisionId: string; sheet: ProductionSheet };
  if (offline) {
    exactOfflineAssignment(offline, target.assignmentId, revisionId);
    const response = await readOfflineAssemblyJson<SheetReply>(offline, 'production-sheet.json', signal);
    if (response.revisionId !== revisionId) throw new ApiError(409, 'Офлайн-ведомость относится к другой редакции.');
    return response.sheet;
  }
  const path = assignmentId !== undefined
    ? `/assembly/assignments/${encodeURIComponent(assignmentId)}`
    : `/cad/projects/${encodeURIComponent(projectId)}/revisions/${encodeURIComponent(revisionId)}`;
  const response = await request<SheetReply>(`${path}/production-sheet`, {
    signal, redirect: 'error',
  });
  if (response.revisionId !== revisionId) throw new ApiError(409, 'Редакция изменилась. Откройте ведомость повторно.');
  return response.sheet;
}
