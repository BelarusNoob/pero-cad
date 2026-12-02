import { buffer } from 'node:stream/consumers';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { inspectPlannerSource, maxPlannerSourceBytes, PlannerSourceFileError,
  preparePlannerSourcePage } from '../../../../packages/web-model/src/planner-source-file.js';
import type { PlannerAiSourceMime } from '../../../../packages/web-model/src/planner-ai-source-types.js';
import type { CadPlannerSources } from './cad-planner-sources.js';
import { WebError } from './types.js';
import { disposition, id } from './web-input.js';

const sourcePath = '/cad/planner/projects/:projectId/sources';
const maxPage = 50;
const sourceBodyLimit = maxPlannerSourceBytes + 4096;
const extensions: Record<PlannerAiSourceMime, string> = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };

function safeSourceName(filename: string, mime: PlannerAiSourceMime) {
  const raw = filename.replace(/\p{Surrogate}/gu, '').split(/[\\/]/u).at(-1)?.replace(/[\x00-\x1f\x7f<>:"|?*]/gu, '-').trim() ?? '';
  const extension = extensions[mime];
  const stem = raw.replace(/\.[^.]*$/u, '').slice(0, 154).replace(/[.\s]+$/u, '').replace(/\p{Surrogate}/gu, '');
  return `${stem || 'Чертёж'}.${extension}`;
}

function sourceFailure(failure: unknown): never {
  if (failure instanceof PlannerSourceFileError) {
    const status = { SOURCE_INVALID: 422, SOURCE_TIMEOUT: 504, SOURCE_UNAVAILABLE: 503, SOURCE_CANCELLED: 499 }[failure.code];
    throw new WebError(status, failure.message);
  }
  throw failure;
}

async function sourceWhileConnected<T>(reply: FastifyReply, work: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const abort = () => { if (!reply.raw.writableFinished) controller.abort(); };
  reply.raw.once('close', abort);
  if (reply.raw.destroyed) abort();
  try { return await work(controller.signal); }
  catch (failure) { return sourceFailure(failure); }
  finally { reply.raw.off('close', abort); }
}

async function sourceUpload(request: FastifyRequest) {
  if (!request.isMultipart()) throw new WebError(400, 'Выберите JPEG, PNG или PDF с планом.');
  let bytes: Buffer | undefined, name = '', purpose: string | undefined;
  for await (const part of request.parts({ limits: { fileSize: maxPlannerSourceBytes + 1, parts: 3,
    files: 1, fields: 1, fieldSize: 64, headerPairs: 30 } })) {
    if (part.type === 'field') {
      if (part.fieldname !== 'purpose' || purpose !== undefined || part.valueTruncated || typeof part.value !== 'string')
        throw new WebError(400, 'Укажите назначение файла.');
      purpose = part.value;
      continue;
    }
    const data = await buffer(part.file);
    if (part.file.truncated || data.length > maxPlannerSourceBytes) throw new WebError(413, 'Размер чертежа не должен превышать 12 МиБ.');
    if (bytes || part.fieldname !== 'file') throw new WebError(400, 'Выберите один файл чертежа.');
    bytes = data;
    name = part.filename ?? '';
  }
  if (!bytes?.length) throw new WebError(400, 'Выберите файл для команды ИИ.');
  if (purpose !== 'room-plan' && purpose !== 'furniture-diagram' && purpose !== 'reference')
    throw new WebError(422, 'Выберите план помещения, схему мебели или референс.');
  return { bytes, name, kind: purpose } as const;
}

export function registerPlannerSourceRoutes(app: FastifyInstance, sources: CadPlannerSources,
  requireOwner: (request: FastifyRequest) => Promise<string>) {
  type ProjectParams = { projectId: string };
  type SourceParams = ProjectParams & { sourceId: string };
  const projectOf = (request: FastifyRequest<{ Params: ProjectParams }>) => id(request.params.projectId, 'Проект не найден.');
  const sourceOf = (request: FastifyRequest<{ Params: SourceParams }>) => id(request.params.sourceId, 'Исходник не найден.');
  let converting = 0;

  async function convert<T>(reply: FastifyReply, action: (signal: AbortSignal) => Promise<T>) {
    if (converting >= 3) throw new WebError(503, 'Сейчас готовятся другие страницы. Повторите через несколько секунд.');
    converting++;
    try { return await sourceWhileConnected(reply, action); }
    finally { converting--; }
  }

  app.get<{ Params: ProjectParams }>(sourcePath, async request => ({
    sources: await sources.list(await requireOwner(request), projectOf(request)),
  }));

  app.post<{ Params: ProjectParams }>(sourcePath, { bodyLimit: sourceBodyLimit, onRequest: async request => {
    // Multipart читает исходный поток. Предел файла в Busboy не считает преамбулу и поля MIME.
    const length = request.headers['content-length'];
    if (typeof length !== 'string' || request.headers['transfer-encoding'])
      throw new WebError(411, 'Для загрузки чертежа требуется указать размер запроса.');
    const size = Number(length);
    if (!/^\d+$/u.test(length) || !Number.isSafeInteger(size) || size > sourceBodyLimit)
      throw new WebError(413, 'Размер запроса с чертежом превышает 12 МиБ.');
  } }, async (request, reply) => {
    const owner = await requireOwner(request), projectId = projectOf(request);
    await sources.requireProject(owner, projectId);
    const file = await sourceUpload(request);
    const response = await convert(reply, async signal => {
      const { mimeType, pageCount } = await inspectPlannerSource(file.bytes, signal);
      const source = await sources.add(owner, projectId, { name: safeSourceName(file.name, mimeType), kind: file.kind, mimeType, pageCount }, file.bytes);
      if (pageCount > 1) return { source };
      const cached = await sources.renditionForPage(owner, projectId, source.id, 1);
      const rendition = cached ?? await sources.rememberPage(owner, projectId, source.id, await preparePlannerSourcePage(file.bytes, 1, signal));
      return { source, rendition };
    });
    return reply.code(201).send(response);
  });

  app.get<{ Params: SourceParams }>(sourcePath + '/:sourceId/original', async (request, reply) => {
    const { source, bytes } = await sources.original(await requireOwner(request), projectOf(request), sourceOf(request));
    return reply.header('Content-Disposition', disposition(source.name, 1)).type(source.mimeType).send(bytes);
  });

  app.post<{ Params: SourceParams; Body: { page?: unknown } }>(sourcePath + '/:sourceId/renditions', { bodyLimit: 1024 }, async (request, reply) => {
    const owner = await requireOwner(request), projectId = projectOf(request), sourceId = sourceOf(request);
    const page = request.body?.page;
    if (typeof page !== 'number' || !Number.isInteger(page) || page < 1 || page > maxPage)
      throw new WebError(422, 'Выберите страницу PDF.');
    const cached = await sources.renditionForPage(owner, projectId, sourceId, page);
    if (cached) return { rendition: cached };
    const { source, bytes } = await sources.original(owner, projectId, sourceId);
    if (page > source.pageCount) throw new WebError(422, 'У файла нет такой страницы.');
    return convert(reply, async signal => ({
      rendition: await sources.rememberPage(owner, projectId, sourceId, await preparePlannerSourcePage(bytes, page, signal)),
    }));
  });

  app.get<{ Params: SourceParams & { renditionId: string } }>(sourcePath + '/:sourceId/renditions/:renditionId', async (request, reply) => {
    const asset = await sources.rendered(await requireOwner(request), projectOf(request), id(request.params.renditionId, 'Страница не найдена.'));
    if (asset.rendition.sourceId !== sourceOf(request)) throw new WebError(404, 'Страница не найдена.');
    return reply.type('image/png').send(asset.png);
  });
}
