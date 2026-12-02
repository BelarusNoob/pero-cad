import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { inspectPlannerSource, PlannerSourceFileError } from '../../../../packages/web-model/src/planner-source-file.js';
import type { CadImportedTexture, CadOwnerAppearanceImage, CadStore } from './cad-store.js';
import { WebError } from './types.js';
import { id, requestKey, stringValue } from './web-input.js';

const maxImageBytes = 8 * 1024 * 1024;
const maxTotalBytes = 64 * 1024 * 1024;
const maxMappings = 128;
const maxFields = 3;
const maxFieldBytes = 32 * 1024;
const bodyLimit = maxTotalBytes + maxFieldBytes + maxMappings * 2048;
const fileIdPattern = /^[A-Za-z0-9._-]{1,64}(?![\s\S])/u;
const materialIdPattern = /^[A-Za-z0-9._~:/-]{1,200}(?![\s\S])/u;
const sha256Pattern = /^[a-f0-9]{64}(?![\s\S])/u;
const mappingFields = ['materialId', 'fileId', 'scaleMm', 'scaleMmY', 'rotationDeg'];
const fields = ['baseRevisionId', 'mappings', 'modelSha256'];

type Mapping = Omit<CadImportedTexture, 'imageSha256'> & { fileId: string };
type RouteDependencies = { cad: CadStore; requireOwner: (request: FastifyRequest) => Promise<string> };

function invalidMappings() {
  return new WebError(400, 'Подтвердите исходные материалы и соответствующие им файлы текстур.');
}

function invalidImage() {
  return new WebError(415, 'Выберите исправную текстуру в формате PNG или JPEG.');
}

function scale(value: unknown): number {
  if (typeof value !== 'number' || !(value >= .001 && value <= 1_000_000)) {
    throw new WebError(400, 'Укажите размер повторения текстуры в миллиметрах.');
  }
  return value;
}

function parseMappings(value: unknown): Mapping[] {
  let input: unknown = value;
  if (typeof value === 'string') {
    try { input = JSON.parse(value); } catch { throw invalidMappings(); }
  }
  if (!Array.isArray(input) || !input.length || input.length > maxMappings) throw invalidMappings();
  const materials = new Set<string>();
  return input.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
      Object.keys(entry).some(field => !mappingFields.includes(field))) throw invalidMappings();
    const { materialId, fileId, scaleMm, scaleMmY, rotationDeg } = entry as Record<string, unknown>;
    if (typeof materialId !== 'string' || !materialIdPattern.test(materialId) || materials.has(materialId) ||
      typeof fileId !== 'string' || !fileIdPattern.test(fileId)) throw invalidMappings();
    if (rotationDeg !== undefined && (typeof rotationDeg !== 'number' || !Number.isFinite(rotationDeg))) {
      throw new WebError(400, 'Укажите угол поворота текстуры.');
    }
    const size = scale(scaleMm);
    materials.add(materialId);
    return { materialId, fileId, scaleMm: size, scaleMmY: scaleMmY === undefined ? size : scale(scaleMmY),
      rotationDeg: rotationDeg === undefined ? 0 : rotationDeg % 360 };
  });
}

async function validateImage(bytes: Buffer, mimeType: CadOwnerAppearanceImage['mimeType']) {
  if (bytes.toString('ascii', 0, 5) === '%PDF-') throw invalidImage();
  try {
    const image = await inspectPlannerSource(bytes);
    if (image.format !== 'image' || image.mimeType !== mimeType) throw invalidImage();
  } catch (error) {
    if (!(error instanceof PlannerSourceFileError)) throw error;
    if (error.code === 'SOURCE_TIMEOUT') throw new WebError(504, 'Текстуру не удалось проверить вовремя.');
    throw invalidImage();
  }
}

async function textureFolder(request: FastifyRequest) {
  if (!request.isMultipart()) throw new WebError(400, 'Передайте выбранные текстуры и сопоставления одной формой.');
  const length = request.headers['content-length'];
  if (typeof length === 'string' && Number(length) > bodyLimit) {
    throw new WebError(413, 'Общий размер текстур не должен превышать 64 МиБ.');
  }
  const metadata = new Map<string, unknown>();
  const files = new Map<string, CadOwnerAppearanceImage>();
  let total = 0;
  const parts = request.parts({ limits: { fileSize: maxImageBytes + 1, parts: maxMappings + maxFields + 1,
    files: maxMappings + 1, fields: maxFields + 1, fieldSize: maxFieldBytes, headerPairs: 30 } });
  for await (const part of parts) {
    if (part.type === 'field') {
      if (!fields.includes(part.fieldname) || metadata.has(part.fieldname) || part.valueTruncated) throw invalidMappings();
      metadata.set(part.fieldname, part.value);
      continue;
    }
    const fileId = part.fieldname.startsWith('texture:') ? part.fieldname.slice('texture:'.length) : '';
    if (!fileIdPattern.test(fileId) || files.has(fileId) || files.size >= maxMappings) throw invalidMappings();
    const mimeType = part.mimetype.toLowerCase();
    if (mimeType !== 'image/png' && mimeType !== 'image/jpeg') throw invalidImage();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of part.file as AsyncIterable<unknown>) {
      if (!Buffer.isBuffer(chunk)) throw invalidImage();
      size += chunk.length;
      total += chunk.length;
      if (size > maxImageBytes) throw new WebError(413, 'Размер одной текстуры не должен превышать 8 МиБ.');
      if (total > maxTotalBytes) throw new WebError(413, 'Общий размер текстур не должен превышать 64 МиБ.');
      chunks.push(chunk);
    }
    if (part.file.truncated) throw new WebError(413, 'Размер одной текстуры не должен превышать 8 МиБ.');
    if (!size) throw invalidImage();
    files.set(fileId, { bytes: Buffer.concat(chunks, size), mimeType });
  }

  const baseRevisionId = id(stringValue(metadata.get('baseRevisionId'), 'базовую редакцию', 36), 'Редакция не найдена.');
  const modelSha256 = metadata.get('modelSha256');
  if (modelSha256 !== undefined && (typeof modelSha256 !== 'string' || !sha256Pattern.test(modelSha256))) {
    throw new WebError(400, 'Проверьте SHA-256 исходной модели в пакете текстур.');
  }
  const mappings = parseMappings(metadata.get('mappings'));
  const referenced = new Set(mappings.map(mapping => mapping.fileId));
  if (referenced.size !== files.size || [...referenced].some(fileId => !files.has(fileId))) throw invalidMappings();

  const images = new Map<string, CadOwnerAppearanceImage>();
  const hashes = new Map<string, string>();
  for (const [fileId, asset] of files) {
    const sha256 = createHash('sha256').update(asset.bytes).digest('hex');
    const previous = images.get(sha256);
    if (!previous || previous.mimeType !== asset.mimeType) await validateImage(asset.bytes, asset.mimeType);
    images.set(sha256, asset);
    hashes.set(fileId, sha256);
  }
  const bindings = mappings.map(({ fileId, ...mapping }) => ({ ...mapping, imageSha256: hashes.get(fileId)! }));
  return { baseRevisionId, bindings, images, modelSha256 };
}

export function registerCadTextureFolderRoutes(app: FastifyInstance, { cad, requireOwner }: RouteDependencies) {
  app.post<{ Params: { projectId: string } }>('/cad/projects/:projectId/texture-folder', { bodyLimit }, async (request, reply) => {
    const owner = await requireOwner(request);
    const projectId = id(request.params.projectId, 'Проект не найден.');
    const key = requestKey(request);
    const { baseRevisionId, bindings, images, modelSha256 } = await textureFolder(request);
    const project = await cad.setImportedTextureFolder(owner, projectId, baseRevisionId, key, bindings, images, modelSha256);
    return reply.code(201).send({ project });
  });
}
