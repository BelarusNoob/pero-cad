import type { ProductionChecks } from '../../../packages/web-model/src/production-checks-types.js';
import { ApiError, request } from './api';

export async function readProductionChecks(projectId: string, revisionId: string, signal: AbortSignal): Promise<ProductionChecks> {
  const path = `/cad/projects/${encodeURIComponent(projectId)}/revisions/${encodeURIComponent(revisionId)}/production-checks`;
  const response = await request<{ revisionId: string; result: ProductionChecks }>(path, { signal, redirect: 'error' });
  if (response.revisionId !== revisionId) throw new ApiError(409, 'Редакция изменилась. Откройте проверки повторно.');
  return response.result;
}
