import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { CAD_RESUMABLE_UPLOAD_LIMIT, CAD_UPLOAD_CHUNK_SIZE, CadUploadOffsetError, type CadUploadStore } from './cad-upload-store.js';
import { WebError } from './types.js';
import { cadUploadSourceName, id, requestKey, stringValue } from './web-input.js';

type UploadRoutes = {
  store: CadUploadStore;
  requireOwner: (request: FastifyRequest) => Promise<string>;
  wake: () => void;
};
type UploadParams = { id: string };
type StartBody = { sourceName?: unknown; size?: unknown; projectId?: unknown; baseRevisionId?: unknown };

function uploadId(value: string) {
  return id(value, 'Загрузка не найдена или истекла.');
}

function sizeOfUpload(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new WebError(400, 'Укажите размер непустого CAD-файла.');
  }
  if (value > CAD_RESUMABLE_UPLOAD_LIMIT) throw new WebError(413, 'Размер CAD-файла превышает 250 МиБ.');
  return value;
}

function uploadOffset(value: unknown) {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,8})$/u.test(value)) {
    throw new WebError(400, 'Укажите смещение в заголовке Upload-Offset.');
  }
  return Number(value);
}

function offsetConflict(reply: FastifyReply, error: unknown) {
  if (error instanceof CadUploadOffsetError) {
    return reply.code(409).send({ error: error.message, offset: error.offset });
  }
  throw error;
}

export function registerCadUploadRoutes(app: FastifyInstance, { store, requireOwner, wake }: UploadRoutes) {
  return app.register(async scope => {
    await store.prepare();
    scope.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: CAD_UPLOAD_CHUNK_SIZE },
      (_request, body, done) => done(null, body));

    let timer: NodeJS.Timeout | undefined;
    let cleaning: Promise<void> | undefined;
    function clean() {
      cleaning ??= store.cleanup().catch(() => undefined).finally(() => { cleaning = undefined; });
    }
    scope.addHook('onReady', async () => {
      clean();
      timer = setInterval(clean, 60_000).unref();
    });
    scope.addHook('onClose', async () => {
      clearInterval(timer);
      await cleaning;
    });

    scope.post<{ Body: StartBody }>('/cad/uploads', { bodyLimit: 4096 }, async (request, reply) => {
      const owner = await requireOwner(request);
      const body = request.body ?? {};
      const key = requestKey(request);
      const name = cadUploadSourceName(body.sourceName);
      const size = sizeOfUpload(body.size);
      const projectId = body.projectId === undefined ? undefined
        : id(stringValue(body.projectId, 'проект', 36), 'Проект не найден.');
      const baseRevisionId = body.baseRevisionId === undefined ? undefined
        : id(stringValue(body.baseRevisionId, 'редакцию', 36), 'Редакция не найдена.');
      if (!projectId && baseRevisionId) throw new WebError(400, 'Укажите проект для замены модели.');
      const upload = await store.start(owner, { ...name, size, requestKey: key, projectId, baseRevisionId });
      return reply.code(201).send({ upload });
    });

    scope.get<{ Params: UploadParams }>('/cad/uploads/:id', async request => ({
      upload: await store.get(await requireOwner(request), uploadId(request.params.id)),
    }));

    scope.post<{ Params: UploadParams; Body: unknown }>('/cad/uploads/:id/chunks',
      { bodyLimit: CAD_UPLOAD_CHUNK_SIZE }, async (request, reply) => {
        const owner = await requireOwner(request);
        const id = uploadId(request.params.id);
        if (!Buffer.isBuffer(request.body)) throw new WebError(415, 'Передайте байты части CAD-файла.');
        const offset = uploadOffset(request.headers['upload-offset']);
        try {
          return { upload: await store.append(owner, id, offset, request.body) };
        } catch (error) {
          return offsetConflict(reply, error);
        }
      });

    scope.post<{ Params: UploadParams }>('/cad/uploads/:id/complete', { bodyLimit: 1024 }, async (request, reply) => {
      const owner = await requireOwner(request);
      const id = uploadId(request.params.id);
      try {
        const project = await store.complete(owner, id);
        wake();
        return reply.code(202).send({ project });
      } catch (error) {
        return offsetConflict(reply, error);
      }
    });
  });
}
