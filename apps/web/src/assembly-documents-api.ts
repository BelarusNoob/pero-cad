import { offlineAssemblyPath } from '../../../packages/web-model/src/assembly-offline-contract.js';
import type { AssemblyDocumentPlan, AssemblyPackageFormat, DrawingFileFormat } from '../../../packages/web-model/src/assembly-document-types.js';
import { ApiError } from './api';
import { exactOfflineAssignment, readOfflineAssemblyJson, readOfflineAssemblySvg } from './assembly-offline-assets';
import { revisionNumber } from './format';
import { exactDrawingRevision, readDrawingFile, requestDrawing, safeDrawingName } from './part-drawing-api';
import type { PartDrawingTarget } from './part-drawing-api';

export type AssemblyViewSelection = { scopeKey: string; viewKey: string };
export type AssemblyFileRequest =
  | (AssemblyViewSelection & { kind: 'view'; format: DrawingFileFormat })
  | { kind: 'package'; scopeKey: string; revisionNumber: number; format: AssemblyPackageFormat };

export async function readAssemblyDocumentsPlan(target: PartDrawingTarget, signal: AbortSignal): Promise<AssemblyDocumentPlan> {
  if (target.kind === 'offline') exactOfflineAssignment(target.record, target.assignmentId, target.revisionId);
  type PlanIndex = { revisionId: string; plan: AssemblyDocumentPlan };
  const data = target.kind === 'offline'
    ? await readOfflineAssemblyJson<PlanIndex>(target.record, 'assembly/index.json', signal)
    : await (await requestDrawing(target, '/assembly-documents', signal)).json().catch(() => null) as PlanIndex | null;
  signal.throwIfAborted();
  if (target.kind === 'review') target.publication.signal.throwIfAborted();
  if (!data || !Array.isArray(data.plan?.scopes)) throw new ApiError(502, 'Сервер не вернул список сборочных видов.');
  exactDrawingRevision(target, data.revisionId);
  return data.plan;
}

export async function readAssemblyDocumentsFile(target: PartDrawingTarget, file: AssemblyFileRequest, signal: AbortSignal) {
  const scope = safeDrawingName(file.scopeKey) || 'product';
  const view = file.kind === 'view' ? safeDrawingName(file.viewKey) || 'view' : `rev-${revisionNumber(file.revisionNumber)}`;
  const filename = `assembly-${scope}-${view}.${file.format}`;
  if (target.kind === 'offline') {
    exactOfflineAssignment(target.record, target.assignmentId, target.revisionId);
    if (file.kind !== 'view' || file.format !== 'svg') throw new ApiError(400, 'Для этой выгрузки нужно подключение к сети.');
    const plan = await readAssemblyDocumentsPlan(target, signal);
    const scopeIndex = plan.scopes.findIndex(item => item.key === file.scopeKey);
    const viewIndex = plan.scopes[scopeIndex]?.views.findIndex(item => item.key === file.viewKey) ?? -1;
    if (scopeIndex < 0 || viewIndex < 0) throw new ApiError(422, 'В офлайн-комплекте нет такого сборочного вида.');
    const blob = await readOfflineAssemblySvg(target.record, offlineAssemblyPath(scopeIndex, viewIndex), signal);
    return { blob, filename };
  }
  const params = new URLSearchParams({ scope: file.scopeKey });
  if (file.kind === 'view') params.set('view', file.viewKey);
  params.set('format', file.format);
  const response = await requestDrawing(target, `/assembly-documents/${file.kind}?${params}`, signal);
  return readDrawingFile(target, response, file.format, filename, signal);
}
