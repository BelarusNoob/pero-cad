import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createAssemblyDocumentPlan, renderAssemblyViewSvg, type Scene } from '@bazis/web-model';
import { buildAssemblyDocumentPackage } from './cad-assembly-document-package.js';
import { drawingFile, drawingFormat, drawingFormats, drawingHeaders, drawingWork, sendDrawingFile } from './cad-drawing-files.js';
import { WebError } from './types.js';
import { stringValue } from './web-input.js';

type Params = { projectId?: string; revisionId?: string; assignmentId?: string };
type Query = { scope?: unknown; view?: unknown; format?: unknown };
type Source = { revisionId: string; number: number; scene: Scene; readGlb: () => Promise<Buffer> };
type ResolveSource = (request: FastifyRequest<{ Params: Params }>, reply: FastifyReply) => Promise<Source>;

const packageFormats = ['pdf', 'zip'] as const;

function documentScope(scene: Scene, query: Query) {
  const key = query.scope === undefined ? 'product' : stringValue(query.scope, 'состав комплекта', 250);
  const scope = createAssemblyDocumentPlan(scene).scopes.find(item => item.key === key);
  if (!scope) throw new WebError(404, 'Выбранный состав комплекта недоступен.');
  return scope;
}

export function registerAssemblyDocumentRoutes(app: FastifyInstance, path: string, resolveSource: ResolveSource) {
  app.get<{ Params: Params }>(path, async (request, reply) => {
    const { revisionId, scene } = await resolveSource(request, reply);
    drawingHeaders(reply, revisionId);
    return { revisionId, plan: createAssemblyDocumentPlan(scene) };
  });
  app.get<{ Params: Params; Querystring: Query }>(`${path}/view`, async (request, reply) => {
    const { revisionId, number, scene, readGlb } = await resolveSource(request, reply);
    const format = drawingFormat(request.query.format, drawingFormats, 'svg');
    const scope = documentScope(scene, request.query);
    const viewKey = request.query.view === undefined ? 'overview' : stringValue(request.query.view, 'вид сборки', 250);
    const view = scope.views.find(item => item.key === viewKey);
    if (!view) throw new WebError(404, 'Вид сборки не найден.');
    const svg = renderAssemblyViewSvg(scene, await readGlb(), scope, view, { id: revisionId, number });
    if (!svg) throw new WebError(422, 'Для выбранного вида недостаточно подтверждённой геометрии.');
    const data = await drawingFile(svg, format, scope.title + ' · ' + view.title);
    return sendDrawingFile(reply, revisionId, `assembly-${scope.key}-${view.key}`, format, data);
  });
  app.get<{ Params: Params; Querystring: Query }>(`${path}/package`, async (request, reply) => {
    const { revisionId, number, scene, readGlb } = await resolveSource(request, reply);
    const format = drawingFormat(request.query.format, packageFormats, 'zip');
    const scope = documentScope(scene, request.query);
    const glb = await readGlb();
    const data = await drawingWork(() => buildAssemblyDocumentPackage({ scene, glb, scope, revision: { id: revisionId, number }, format }));
    return sendDrawingFile(reply, revisionId, `assembly-${scope.key}-rev-${String(number).padStart(2, '0')}`, format, data);
  });
}
