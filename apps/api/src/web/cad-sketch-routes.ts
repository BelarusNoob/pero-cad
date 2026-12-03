import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { renderApprovalSketchPdf } from '../../../../packages/web-model/src/approval-sketch-export.js';
import { createBlankSketchProjection, createSketchProjection } from '../../../../packages/web-model/src/approval-sketch-projection.js';
import type {
  ApprovalSketch, SketchDraft, SketchPoint, SketchProjection, SketchSource,
} from '../../../../packages/web-model/src/approval-sketch-types.js';
import { drawingWork } from './cad-drawing-files.js';
import type { CadSketchStore } from './cad-sketch-store.js';
import type { CadStore } from './cad-store.js';
import { WebError } from './types.js';
import { id } from './web-input.js';

type Params = { id: string };
type SketchRoutes = { store: CadSketchStore; cad: CadStore; requireOwner: (request: FastifyRequest) => Promise<string> };

const maxVersion = 2_147_483_647;
const maxSheets = 12;
const maxPdfBytes = 32 * 1024 * 1024;
const maxCoordinate = 1_000_000;
const epsilon = 1e-6;
const controls = /[\p{Cc}\p{Cs}\u2028\u2029]/u;
const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const name = (max: number, min = 1) => z.string().trim().min(min).max(max).refine(value => !controls.test(value));
const calloutText = z.string()
  .transform(value => value.replace(/\r\n?/gu, '\n').replaceAll('\t', ' '))
  .refine(value => !controls.test(value.replaceAll('\n', '')))
  .pipe(z.string().trim().min(1).max(240));
const point = z.tuple([z.number().finite().min(0).max(maxCoordinate), z.number().finite().min(0).max(maxCoordinate)]);
const markFields = { id: z.string().regex(identifier), from: point, to: point };
const mark = z.discriminatedUnion('kind', [
  z.object({ ...markFields, kind: z.literal('dimension'), axis: z.enum(['horizontal', 'vertical']),
    offsetMm: z.number().finite().min(-maxCoordinate).max(maxCoordinate) }).strict(),
  z.object({ ...markFields, kind: z.literal('callout'), text: calloutText }).strict(),
]);
const draftSchema = z.object({
  title: name(160), orderNumber: name(80, 0), sheets: z.object({
    id: z.string().regex(identifier), viewId: z.enum(['front', 'top', 'interior', 'blank']),
    title: name(100), marks: mark.array().max(64), showAuto: z.boolean(),
  }).strict().array().min(1).max(maxSheets),
}).strict();
const createInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('blank') }).strict(),
  z.object({ kind: z.literal('model'), projectId: z.string().uuid(), revisionId: z.string().uuid() }).strict(),
]);
const saveInput = z.object({ expectedVersion: z.number().int().min(1).max(maxVersion - 1), draft: draftSchema }).strict();
const pdfQuery = z.object({
  version: z.string().regex(/^[1-9]\d{0,9}$/u).transform(Number).pipe(z.number().int().max(maxVersion)),
  sheets: z.string().min(1).max(maxSheets * 65 - 1).optional(),
}).strict();

function privateHeaders(reply: FastifyReply, sketch?: ApprovalSketch) {
  reply.header('Cache-Control', 'private, no-store').header('X-Robots-Tag', 'noindex, nofollow');
  if (!sketch) return;
  reply.header('X-Pero-Sketch-Id', sketch.id).header('X-Pero-Sketch-Version', sketch.version);
  if (sketch.source.kind === 'model') reply.header('X-Pero-Revision-Id', sketch.source.revisionId);
}

function modelTitle(input: string) {
  return input.replace(/[\p{Cc}\p{Cs}\u2028\u2029]/gu, ' ').trim().slice(0, 160).replace(/\p{Cs}/gu, '').trim() || 'Эскиз модели';
}

function defaultDraft(title: string, projection: SketchProjection): SketchDraft {
  return { title, orderNumber: '', sheets: projection.views.map(view => ({
    id: view.id, viewId: view.id, title: view.title, marks: [], showAuto: view.id !== 'blank',
  })) };
}

function validateDraft(draft: SketchDraft, projection: SketchProjection) {
  const views = new Map(projection.views.map(view => [view.id, view]));
  const sheetIds = new Set<string>();
  for (const sheet of draft.sheets) {
    if (sheetIds.has(sheet.id)) throw new WebError(422, 'На эскизе повторяется лист.');
    sheetIds.add(sheet.id);
    const view = views.get(sheet.viewId);
    if (!view) throw new WebError(422, 'Выберите доступный вид модели.');
    const markIds = new Set<string>();
    const inside = ([x, y]: SketchPoint) => x <= view.widthMm + epsilon && y <= view.heightMm + epsilon;
    const margin = Math.min(maxCoordinate, Math.max(20, Math.max(view.widthMm, view.heightMm) * .33));
    for (const mark of sheet.marks) {
      if (markIds.has(mark.id)) throw new WebError(422, 'На листе повторяется размер или выноска.');
      markIds.add(mark.id);
      if (!inside(mark.from) || !inside(mark.to)) throw new WebError(422, 'Точка размера или выноски находится за пределами вида.');
      const dx = mark.to[0] - mark.from[0];
      const dy = mark.to[1] - mark.from[1];
      if (mark.kind === 'dimension') {
        const distance = Math.abs(mark.axis === 'horizontal' ? dx : dy);
        if (distance < epsilon || Math.abs(mark.offsetMm) > margin) throw new WebError(422, 'Проверьте длину и отступ размера.');
      } else if (Math.hypot(dx, dy) < epsilon) throw new WebError(422, 'Укажите две разные точки выноски.');
    }
  }
}

function selectedSheets(draft: SketchDraft, input?: string) {
  if (input === undefined) return undefined;
  const ids = input.split(',');
  const unique = new Set(ids);
  const selected = draft.sheets.map(sheet => sheet.id).filter(value => unique.has(value));
  if (ids.length > maxSheets || ids.some(value => !identifier.test(value)) || unique.size !== ids.length ||
      selected.length !== ids.length) {
    throw new WebError(400, 'Выберите существующие листы без повторений.');
  }
  return selected;
}

export function registerCadSketchRoutes(app: FastifyInstance, { store, cad, requireOwner }: SketchRoutes) {
  const path = '/cad/sketches';
  const details = path + '/:id';

  app.get(path, async (request, reply) => {
    privateHeaders(reply);
    return { sketches: await store.list(await requireOwner(request)) };
  });

  app.post(path, { bodyLimit: 4096 }, async (request, reply) => {
    privateHeaders(reply);
    const owner = await requireOwner(request);
    const input = createInput.safeParse(request.body);
    if (!input.success) throw new WebError(400, 'Выберите чистый лист или редакцию модели.');
    let source: SketchSource = { kind: 'blank' };
    let projection: SketchProjection;
    let title = 'Эскиз согласования';
    if (input.data.kind === 'model') {
      const projectId = id(input.data.projectId, 'Проект не найден.');
      const revisionId = id(input.data.revisionId, 'Редакция не найдена.');
      const [saved, asset] = await Promise.all([
        cad.ownedDrawingScene(owner, projectId, revisionId),
        cad.revisionAsset(owner, projectId, revisionId, 'glb'),
      ]);
      if (!Buffer.isBuffer(asset.data)) throw new WebError(422, 'Не удалось прочитать геометрию редакции.');
      title = modelTitle(saved.scene.name);
      source = { kind: 'model', projectId, revisionId, revisionNumber: saved.number, title };
      projection = createSketchProjection(saved.scene, asset.data);
    } else projection = createBlankSketchProjection();
    const sketch = await store.create(owner, source, projection, defaultDraft(title, projection));
    privateHeaders(reply, sketch);
    return reply.code(201).send({ sketch });
  });

  app.get<{ Params: Params }>(details, async (request, reply) => {
    privateHeaders(reply);
    const owner = await requireOwner(request);
    const sketch = await store.read(owner, id(request.params.id, 'Эскиз не найден.'));
    privateHeaders(reply, sketch);
    return { sketch };
  });

  app.post<{ Params: Params }>(details, { bodyLimit: 1024 * 1024 }, async (request, reply) => {
    privateHeaders(reply);
    const owner = await requireOwner(request);
    const sketchId = id(request.params.id, 'Эскиз не найден.');
    const current = await store.read(owner, sketchId);
    const input = saveInput.safeParse(request.body);
    if (!input.success) throw new WebError(400, 'Проверьте заголовок, листы и размеры эскиза.');
    const { expectedVersion, draft } = input.data;
    if (current.version !== expectedVersion) throw new WebError(409, 'Эскиз изменён в другом окне. Откройте сохранённую версию.');
    validateDraft(draft, current.projection);
    const sketch = await store.save(owner, sketchId, expectedVersion, draft);
    privateHeaders(reply, sketch);
    return { sketch };
  });

  app.get<{ Params: Params }>(details + '/pdf', async (request, reply) => {
    privateHeaders(reply);
    const owner = await requireOwner(request);
    const sketch = await store.read(owner, id(request.params.id, 'Эскиз не найден.'));
    const input = pdfQuery.safeParse(request.query);
    if (!input.success) throw new WebError(400, 'Выберите версию и листы сохранённого эскиза.');
    if (sketch.version !== input.data.version) throw new WebError(409, 'Выберите текущую сохранённую версию эскиза.');
    const sheets = selectedSheets(sketch.draft, input.data.sheets);
    const pdf = await drawingWork(() => renderApprovalSketchPdf(sketch, sheets));
    if (pdf.length > maxPdfBytes) throw new WebError(413, 'PDF эскиза превышает допустимый размер.');
    privateHeaders(reply, sketch);
    return reply.header('Content-Disposition', `attachment; filename="sketch-v${sketch.version}.pdf"`)
      .type('application/pdf').send(pdf);
  });
}
