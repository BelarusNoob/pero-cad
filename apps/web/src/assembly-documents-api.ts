import type { AssemblyDocumentPlan, AssemblyPackageFormat, DrawingFileFormat } from '../../../packages/web-model/src/assembly-document-types.js';
import { ApiError } from './api';
import { revisionNumber } from './format';
import { exactDrawingRevision, readDrawingFile, requestDrawing, safeDrawingName } from './part-drawing-api';
import type { PartDrawingTarget } from './part-drawing-api';

export type AssemblyViewSelection = { scopeKey: string; viewKey: string };
export type AssemblyFileRequest =
  | (AssemblyViewSelection & { kind: 'view'; format: DrawingFileFormat })
  | { kind: 'package'; scopeKey: string; revisionNumber: number; format: AssemblyPackageFormat };

export async function readAssemblyDocumentsPlan(target: PartDrawingTarget, signal: AbortSignal): Promise<AssemblyDocumentPlan> {
  const response = await requestDrawing(target, '/assembly-documents', signal);
  const data = await response.json().catch(() => null) as { revisionId: string; plan: AssemblyDocumentPlan } | null;
  signal.throwIfAborted();
  if (target.kind === 'review') target.publication.signal.throwIfAborted();
  if (!data || !Array.isArray(data.plan?.scopes)) throw new ApiError(502, 'Сервер не вернул список сборочных видов.');
  exactDrawingRevision(target, data.revisionId);
  return data.plan;
}

export async function readAssemblyDocumentsFile(target: PartDrawingTarget, file: AssemblyFileRequest, signal: AbortSignal) {
  const params = new URLSearchParams({ scope: file.scopeKey });
  if (file.kind === 'view') params.set('view', file.viewKey);
  params.set('format', file.format);
  const response = await requestDrawing(target, `/assembly-documents/${file.kind}?${params}`, signal);
  const scope = safeDrawingName(file.scopeKey) || 'product';
  const view = file.kind === 'view' ? safeDrawingName(file.viewKey) || 'view' : `rev-${revisionNumber(file.revisionNumber)}`;
  return readDrawingFile(target, response, file.format, `assembly-${scope}-${view}.${file.format}`, signal);
}
