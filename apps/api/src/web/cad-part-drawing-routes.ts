import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createPartDrawing, listPanelDrawings, renderPartDrawingSvg, type PanelDrawingView, type Scene } from '@bazis/web-model';
import { drawingFile, drawingFormat, drawingFormats, drawingHeaders, sendDrawingFile } from './cad-drawing-files.js';
import { WebError } from './types.js';
import { stringValue } from './web-input.js';

type Params = { projectId?: string; revisionId?: string; assignmentId?: string; partId?: string };
type Query = { view?: unknown; edge?: unknown; format?: unknown };
type DrawingSource = { revisionId: string; number: number; scene: Scene };
type LoadSource = (request: FastifyRequest<{ Params: Params }>, reply: FastifyReply) => Promise<DrawingSource>;

const views = ['face-a', 'face-b', 'edge', 'machining'] as const;

function drawingView(query: Query): { view: PanelDrawingView; edge?: number } {
  const view = views.find(candidate => candidate === (query.view ?? 'face-a'));
  if (!view) throw new WebError(400, 'Выберите вид чертежа.');
  if (query.edge === undefined) return { view };
  if (view !== 'edge' || typeof query.edge !== 'string' || !/^(?:0|[1-9]\d{0,6})$/u.test(query.edge)) {
    throw new WebError(400, 'Выберите прямой торец.');
  }
  return { view, edge: Number(query.edge) };
}

export function registerCadPartDrawingRoutes(app: FastifyInstance, path: string, loadSource: LoadSource) {
  app.get<{ Params: Params }>(path, async (request, reply) => {
    const { revisionId, scene } = await loadSource(request, reply);
    drawingHeaders(reply, revisionId);
    return { revisionId, parts: listPanelDrawings(scene) };
  });
  app.get<{ Params: Params; Querystring: Query }>(`${path}/:partId`, async (request, reply) => {
    const { revisionId, number, scene } = await loadSource(request, reply);
    const partId = stringValue(request.params.partId, 'деталь', 200);
    const { view, edge } = drawingView(request.query);
    const format = drawingFormat(request.query.format, drawingFormats, 'svg');
    if (!scene.panels.some(part => part.id === partId)) throw new WebError(404, 'Деталь не найдена в редакции.');
    const drawing = createPartDrawing(scene, partId, view, edge);
    if (!drawing) throw new WebError(422, 'Для этого вида недостаточно данных в редакции.');
    const svg = renderPartDrawingSvg(drawing, { id: revisionId, number });
    const data = await drawingFile(svg, format, drawing.entry.name + ' · ' + drawing.title);
    return sendDrawingFile(reply, revisionId, `detail-${drawing.entry.number.slice(0, 40)}-${view}`, format, data);
  });
}
