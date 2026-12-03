import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { renderCuttingCsv, renderCuttingDxf } from '../../../../packages/web-model/src/cutting-exports.js';
import { CuttingPlanError, planCutting, validateCuttingPlan } from '../../../../packages/web-model/src/cutting-layout.js';
import { createCuttingSource } from '../../../../packages/web-model/src/cutting-source.js';
import type { CuttingPlan, CuttingReply } from '../../../../packages/web-model/src/cutting-types.js';
import type { CadCuttingStore } from './cad-cutting-store.js';
import { drawingHeaders } from './cad-drawing-files.js';
import type { CadStore } from './cad-store.js';
import { WebError } from './types.js';
import { id } from './web-input.js';

type Params = { projectId: string; revisionId: string };
type CuttingRoutes = { store: CadCuttingStore; cad: CadStore; requireOwner: (request: FastifyRequest) => Promise<string> };

const maxVersion = 2_147_483_647;
const maxParts = 3000;
const maxExportBytes = 8 * 1024 * 1024;
const valueNames = new Set(['__proto__', 'constructor', 'prototype']);
const controlCharacters = /[\u0000-\u001f\u007f]/u;
const identifier = (length: number) => z.string().min(1).max(length)
  .refine(value => !valueNames.has(value) && !controlCharacters.test(value));
const partId = identifier(768);
const stockId = identifier(128);
const millimetres = z.number().finite().min(0).max(1_000_000);
const positiveMillimetres = millimetres.positive();
const copies = z.number().int().min(1).max(maxParts);
const stock = z.object({
  id: stockId,
  label: z.string().trim().min(1).max(120).refine(label => !controlCharacters.test(label)),
  kind: z.enum(['sheet', 'offcut']),
  materialId: identifier(768),
  thicknessMm: positiveMillimetres,
  widthMm: positiveMillimetres,
  heightMm: positiveMillimetres,
  quantity: copies,
  grain: z.enum(['none', 'x', 'y']),
  trimMm: millimetres.optional(),
}).strict();
const settings = z.object({
  kerfMm: millimetres,
  allowanceMm: millimetres,
  trimMm: millimetres,
  minOffcutMm: millimetres,
  stock: stock.array().max(128),
  grainByPart: z.record(partId, z.enum(['free', 'u', 'v'])).refine(value => Object.keys(value).length <= maxParts),
}).strict();
const placement = z.object({
  partId, stockId, copy: copies, xMm: millimetres, yMm: millimetres,
  rotation: z.union([z.literal(0), z.literal(90)]),
}).strict();
const saveInput = z.object({
  expectedVersion: z.number().int().min(0).max(maxVersion - 1),
  settings,
  placements: placement.array().max(maxParts).optional(),
}).strict();
const exportQuery = z.object({
  format: z.enum(['csv', 'dxf']),
  version: z.string().regex(/^[1-9]\d{0,9}$/u).transform(Number).pipe(z.number().int().max(maxVersion)),
}).strict();

export function registerCadCuttingRoutes(app: FastifyInstance, { store, cad, requireOwner }: CuttingRoutes) {
  const path = '/cad/projects/:projectId/revisions/:revisionId/cutting';

  async function load(request: FastifyRequest<{ Params: Params }>) {
    const ownerKey = await requireOwner(request);
    const projectId = id(request.params.projectId, 'Проект не найден.');
    const revisionId = id(request.params.revisionId, 'Редакция не найдена.');
    const { scene, number } = await cad.ownedDrawingScene(ownerKey, projectId, revisionId);
    return { key: { ownerKey, projectId, revisionId }, number, source: createCuttingSource(scene) };
  }

  app.get<{ Params: Params }>(path, async (request, reply): Promise<CuttingReply> => {
    const { key, source } = await load(request);
    drawingHeaders(reply, key.revisionId);
    return { revisionId: key.revisionId, source, draft: await store.read(key) };
  });

  app.post<{ Params: Params }>(path, { bodyLimit: 2 * 1024 * 1024 }, async (request, reply): Promise<CuttingReply> => {
    const { key, source } = await load(request);
    drawingHeaders(reply, key.revisionId);
    const body = saveInput.safeParse(request.body);
    if (!body.success) throw new WebError(400, 'Проверьте параметры, листы и координаты раскроя.');
    if (!source.parts.length) throw new WebError(422, 'В редакции нет подтверждённых панелей для раскроя.');
    const { expectedVersion, settings, placements } = body.data;
    let plan: CuttingPlan;
    try {
      plan = placements === undefined ? planCutting(source, settings) : validateCuttingPlan(source, settings, placements);
    } catch (failure) {
      if (failure instanceof CuttingPlanError) throw new WebError(422, failure.message);
      throw failure;
    }
    return { revisionId: key.revisionId, source, draft: await store.save(key, expectedVersion, settings, plan) };
  });

  app.get<{ Params: Params }>(path + '/export', async (request, reply) => {
    const { key, number, source } = await load(request);
    drawingHeaders(reply, key.revisionId);
    const query = exportQuery.safeParse(request.query);
    if (!query.success) throw new WebError(400, 'Выберите формат и версию сохранённого раскроя.');
    const { format, version } = query.data;
    const draft = await store.read(key);
    if (!draft || draft.version !== version) throw new WebError(409, 'Выберите текущую сохранённую версию раскроя.');
    const data = format === 'csv' ? renderCuttingCsv(source, draft) : renderCuttingDxf(source, draft);
    if (data.length > maxExportBytes) throw new WebError(413, 'Выгрузка раскроя превышает допустимый размер.');
    const filename = `cutting-rev-${String(number).padStart(2, '0')}-v${version}.${format}`;
    return reply.header('X-Pero-Cutting-Version', version)
      .header('Content-Disposition', `attachment; filename="${filename}"`)
      .type(format === 'csv' ? 'text/csv; charset=utf-8' : 'image/vnd.dxf')
      .send(data);
  });
}
