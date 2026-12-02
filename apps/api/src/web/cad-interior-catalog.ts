import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { InteriorCatalogEntry } from '../../../../packages/web-model/src/interior-catalog-types.js';
import { makeGlb } from '../../../../packages/web-model/src/glb.js';
import { appendPlannerCatalogGlb, appendPlannerCatalogScene } from '../../../../packages/web-model/src/planner-catalog-glb.js';
import type { PlannerCatalogGlbPlacement } from '../../../../packages/web-model/src/planner-catalog-glb.js';
import { WebError, type Scene } from './types.js';

const path = '/cad/planner/interior-catalog';
const version = 'sh3f-1.9.3';
const directory = new URL('../../../../packages/web-model/assets/interior-catalog/', import.meta.url);
const unzip = promisify(gunzip);
const maxAssetBytes = 16 * 1024 * 1024;
const label = z.string().trim().min(1).max(255);
const link = z.string().url().refine(value => new URL(value).protocol === 'https:');
const assetId = z.string().regex(/^sh3f-[a-z0-9-]{1,70}$/u);
const packVersion = z.string().regex(/^sh3f-\d{1,4}\.\d{1,4}\.\d{1,4}$/u);
export const interiorReference = z.object({ id: assetId, version: packVersion, sha256: z.string().regex(/^[a-f0-9]{64}$/u) });
const dimension = z.number().finite().min(1).max(100_000);
const manifest = z.object({ version: packVersion, items: z.array(interiorReference.extend({
  name: label, category: label, aliases: z.array(label).max(64),
  kind: z.enum(['object', 'door', 'window']),
  dimensions: z.object({ widthMm: dimension, heightMm: dimension, depthMm: dimension }),
  credit: z.object({ author: label, license: label, licenseUrl: link, sourceUrl: link }),
  defaultElevationMm: z.number().finite().min(0).max(100_000).optional(),
})).min(1).max(2500) });

const loaded = new Map<string, Promise<{ items: InteriorCatalogEntry[]; byId: ReadonlyMap<string, InteriorCatalogEntry> }>>();

function packDirectory(pack: string) {
  return new URL(`${packVersion.parse(pack)}/`, directory);
}

function catalogIndex(pack = version) {
  const cached = loaded.get(pack);
  if (cached) return cached;
  const entry = (async () => {
    const data = await readFile(new URL('manifest.json', packDirectory(pack)), 'utf8');
    const { items, version } = manifest.parse(JSON.parse(data));
    if (version !== pack || items.some(item => item.version !== pack)) throw new Error('В каталоге смешаны версии моделей.');
    const byId = new Map(items.map(item => [item.id, item]));
    if (byId.size !== items.length) throw new Error('В каталоге повторяются идентификаторы моделей.');
    return { items, byId };
  })().catch(error => { loaded.delete(pack); throw error; });
  loaded.set(pack, entry);
  return entry;
}

export async function resolveInteriorAsset(reference: z.infer<typeof interiorReference>): Promise<InteriorCatalogEntry> {
  const asset = (await retainedCatalog(reference.version))?.byId.get(reference.id);
  if (!asset || asset.version !== reference.version || asset.sha256 !== reference.sha256)
    throw new WebError(422, 'Эта версия интерьерной модели отсутствует в каталоге.');
  return asset;
}

async function retainedCatalog(pack: string) {
  if (!packVersion.safeParse(pack).success) return;
  if (pack === version) return catalogIndex();
  return catalogIndex(pack).catch(error => {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
  });
}

export async function readInteriorGlb(asset: InteriorCatalogEntry) {
  const id = assetId.parse(asset.id);
  const bytes = await readFile(new URL(`models/${id}.glb.gz`, packDirectory(asset.version)));
  const glb = await unzip(bytes, { maxOutputLength: maxAssetBytes });
  if (createHash('sha256').update(glb).digest('hex') !== asset.sha256)
    throw new Error('Контрольная сумма интерьерной модели расходится с каталогом.');
  return glb;
}

export function registerInteriorCatalog(app: FastifyInstance, requireOwner: (request: FastifyRequest) => Promise<string>) {
  app.get(path, async request => {
    await requireOwner(request);
    return { items: (await catalogIndex()).items };
  });
  app.get<{ Params: { version: string; id: string; asset: string } }>(path + '/:version/:id/:asset', async (request, reply) => {
    await requireOwner(request);
    const { version, id, asset } = request.params;
    const entry = (await retainedCatalog(version))?.byId.get(id);
    if (!entry || entry.version !== version || !['scene', 'glb', 'thumb'].includes(asset))
      throw new WebError(404, 'Интерьерная модель не найдена.');
    reply.header('Cache-Control', 'private, max-age=86400');
    if (asset === 'thumb') return reply.type('image/webp').send(await readFile(new URL(`thumbs/${id}.webp`, packDirectory(entry.version))));
    const { widthMm, heightMm, depthMm } = entry.dimensions;
    const placement: PlannerCatalogGlbPlacement = { id: 'catalog-preview', name: entry.name, sha256: entry.sha256,
      glb: await readInteriorGlb(entry), dimensionsMm: [widthMm, heightMm, depthMm], originMm: [0, 0, 0], yawDegrees: 0, credit: entry.credit };
    const scene: Scene = { name: entry.name, units: 'mm', referenceView: { direction: [1, 1, 1.3], flipDepth: false },
      modules: [], materials: [], panels: [], bounds: { min: [0, 0, 0], max: [widthMm, heightMm, depthMm] } };
    if (asset === 'scene') return reply.send(appendPlannerCatalogScene(scene, [placement]));
    return reply.type('model/gltf-binary').send(appendPlannerCatalogGlb(makeGlb(scene), [placement]));
  });
}
