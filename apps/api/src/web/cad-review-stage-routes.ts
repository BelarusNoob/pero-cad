import { buffer } from 'node:stream/consumers';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { inspectPlannerSource, PlannerSourceFileError } from '../../../../packages/web-model/src/planner-source-file.js';
import { cadPriceByn } from './cad-library-store.js';
import type { CadReviewStageDraft, CadReviewStageStore } from './cad-review-stage-store.js';
import type { ReviewOwnerAccess } from './cad-review-store.js';
import { WebError } from './types.js';
import { id, requestKey, stringValue } from './web-input.js';

const ownerPath = '/cad/projects/:projectId/review/:reviewId/stages';
const guestPath = '/cad/review/stages';
const photoPath = '/:stageId/photo';
const maxPhotoBytes = 8 * 1024 * 1024;
const stageFields = ['label', 'comment', 'priceByn'] as const;
type StageField = typeof stageFields[number];
type StageFields = Partial<Record<StageField, unknown>>;
type OwnerParams = { projectId: string; reviewId: string };
type PhotoParams = { stageId: string };

interface StageRouteOptions {
  store: CadReviewStageStore;
  requireOwner: (request: FastifyRequest) => Promise<ReviewOwnerAccess>;
  guestToken: (request: FastifyRequest, reply: FastifyReply) => string;
  expectedReview: (request: FastifyRequest) => string;
  refresh: (reviewId: string) => void;
}

function stageField(key: string): key is StageField {
  return stageFields.some(field => field === key);
}

function invalidFields() {
  return new WebError(400, 'Укажите название, комментарий, цену и при необходимости одно фото этапа.');
}

function stageComment(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > 2000 || value.includes('\u0000'))
    throw new WebError(400, 'Комментарий к этапу должен содержать не более 2000 символов.');
  return value.trim() || null;
}

async function stagePhoto(bytes: Buffer, mime: string): Promise<NonNullable<CadReviewStageDraft['photo']>> {
  const invalid = () => new WebError(415, 'Выберите исправное фото в формате PNG или JPEG.');
  if ((mime !== 'image/png' && mime !== 'image/jpeg') || bytes.toString('ascii', 0, 5) === '%PDF-') throw invalid();
  try {
    const image = await inspectPlannerSource(bytes);
    if (image.mimeType !== mime) throw invalid();
  } catch (error) {
    if (!(error instanceof PlannerSourceFileError)) throw error;
    if (error.code === 'SOURCE_TIMEOUT') throw new WebError(504, 'Фото этапа не удалось проверить вовремя.');
    throw invalid();
  }
  return { bytes, mimeType: mime };
}

function validateStageLength(request: FastifyRequest) {
  const contentType = request.headers['content-type'] ?? '';
  if (!/^multipart\/form-data(?:\s*;|$)/iu.test(contentType)) return;
  const length = request.headers['content-length'];
  // Multipart читает исходный поток. Общий предел учитывает также заголовки и поля формы.
  if (typeof length !== 'string' || request.headers['transfer-encoding'])
    throw new WebError(411, 'Для загрузки фото требуется указать размер запроса.');
  if (!/^\d+$/u.test(length) || Number(length) > maxPhotoBytes + 16 * 1024)
    throw new WebError(413, 'Размер фото этапа не должен превышать 8 МиБ.');
}

async function stageDraft(request: FastifyRequest): Promise<CadReviewStageDraft> {
  const key = requestKey(request);
  const fields: StageFields = {};
  let photo: CadReviewStageDraft['photo'] = null;
  if (request.isMultipart()) {
    const parts = request.parts({ limits: { fileSize: maxPhotoBytes + 1, parts: 5, files: 1, fields: 3,
      fieldSize: 8_000, headerPairs: 30 } });
    for await (const part of parts) {
      if (part.type === 'field') {
        if (!stageField(part.fieldname) || Object.hasOwn(fields, part.fieldname) || part.valueTruncated)
          throw invalidFields();
        fields[part.fieldname] = part.value;
        continue;
      }
      const bytes = await buffer(part.file);
      if (part.file.truncated || bytes.length > maxPhotoBytes)
        throw new WebError(413, 'Размер фото этапа не должен превышать 8 МиБ.');
      if (part.fieldname !== 'photo' || photo !== null) throw invalidFields();
      photo = await stagePhoto(bytes, part.mimetype);
    }
  } else {
    const input = request.body;
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalidFields();
    for (const [field, value] of Object.entries(input)) {
      if (!stageField(field)) throw invalidFields();
      fields[field] = value;
    }
  }
  return { label: stringValue(fields.label, 'название этапа', 120), comment: stageComment(fields.comment),
    priceByn: cadPriceByn(fields.priceByn ?? null), photo, requestKey: key };
}

function ownerIds({ projectId, reviewId }: OwnerParams) {
  return [id(projectId, 'Проект не найден.'), id(reviewId, 'Обзор не найден.')] as const;
}

function noCache(reply: FastifyReply) {
  reply.header('Cache-Control', 'no-store');
}

function sendPhoto(reply: FastifyReply, photo: NonNullable<CadReviewStageDraft['photo']>) {
  return reply.header('X-Content-Type-Options', 'nosniff').type(photo.mimeType).send(photo.bytes);
}

export function registerCadReviewStageRoutes(app: FastifyInstance, options: StageRouteOptions) {
  const { store, requireOwner, guestToken, expectedReview, refresh } = options;

  app.get<{ Params: OwnerParams }>(ownerPath, async (request, reply) => {
    noCache(reply);
    return store.ownerStages(await requireOwner(request), ...ownerIds(request.params));
  });

  app.post<{ Params: OwnerParams }>(ownerPath, { bodyLimit: 16 * 1024, onRequest: async request => {
    validateStageLength(request);
  } }, async (request, reply) => {
    noCache(reply);
    const owner = await requireOwner(request);
    const [projectId, reviewId] = ownerIds(request.params);
    await store.requireOwnerPublication(owner, projectId, reviewId);
    const { state, created } = await store.add(owner, projectId, reviewId, await stageDraft(request));
    if (created) refresh(reviewId);
    return state;
  });

  app.get<{ Params: OwnerParams & PhotoParams }>(ownerPath + photoPath, async (request, reply) => {
    noCache(reply);
    const photo = await store.ownerPhoto(await requireOwner(request), ...ownerIds(request.params),
      id(request.params.stageId, 'Фото этапа недоступно.'));
    return sendPhoto(reply, photo);
  });

  app.get(guestPath, async (request, reply) => {
    noCache(reply);
    return store.guestStages(guestToken(request, reply), expectedReview(request));
  });

  app.get<{ Params: PhotoParams }>(guestPath + photoPath, async (request, reply) => {
    noCache(reply);
    const photo = await store.guestPhoto(guestToken(request, reply), expectedReview(request),
      id(request.params.stageId, 'Фото этапа недоступно.'));
    return sendPhoto(reply, photo);
  });
}
