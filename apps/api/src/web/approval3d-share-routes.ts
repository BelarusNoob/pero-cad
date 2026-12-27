import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createAuthThrottle } from './account-auth.js';
import type { Approval3dShareStore } from './approval3d-share-store.js';
import { digest } from './storage.js';
import { WebError } from './types.js';
import { id, requestKey, stringValue } from './web-input.js';

type Params = { id: string };
type Revision = { revisionId?: unknown; shareId?: unknown };
const sharePath = '/approval3d/projects/:id/share';

function expectedShare(value: unknown) {
  if (value === undefined || value === null) return value;
  return id(stringValue(value, 'ссылку', 36), 'Ссылка не найдена.');
}

function guestHash(request: FastifyRequest, reply: FastifyReply) {
  reply.header('Referrer-Policy', 'no-referrer').header('X-Robots-Tag', 'noindex, nofollow');
  const token = request.headers['x-pero-approval-token'];
  if (typeof token !== 'string' || !/^[\w-]{43}$/u.test(token)) throw new WebError(404, 'Ссылка на модель недоступна.');
  return digest(token);
}

export function registerApproval3dShareRoutes(
  app: FastifyInstance,
  store: Approval3dShareStore,
  requireOwner: (request: FastifyRequest) => Promise<string>,
) {
  const throttle = createAuthThrottle();
  async function selected(request: FastifyRequest<{ Params: Params }>, revisionId: unknown) {
    const owner = await requireOwner(request);
    return {
      owner, projectId: id(request.params.id, 'Проект не найден.'),
      revisionId: id(stringValue(revisionId, 'редакцию', 36), 'Редакция не найдена.'),
    };
  }

  app.get<{ Params: Params; Querystring: Revision }>(sharePath, async request =>
    store.state(await selected(request, request.query.revisionId)));
  app.post<{ Params: Params; Body: Revision }>(sharePath, { bodyLimit: 1024 }, async request =>
    store.change(await selected(request, request.body?.revisionId), 'publish', expectedShare(request.body?.shareId)));
  app.delete<{ Params: Params; Querystring: Revision }>(sharePath, async request =>
    store.change(await selected(request, request.query.revisionId), 'revoke', expectedShare(request.query.shareId)));
  app.get('/approval3d/guest', async (request, reply) => store.guest(guestHash(request, reply)));
  app.get('/approval3d/guest/comments', async (request, reply) => store.comments(guestHash(request, reply)));
  app.post<{ Body: { author?: unknown; text?: unknown } }>(
    '/approval3d/guest/comments', { bodyLimit: 16_384 }, async (request, reply) => {
      throttle('ip:' + request.ip, 60, 60_000);
      const hash = guestHash(request, reply);
      const key = requestKey(request);
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(key))
        throw new WebError(400, 'Укажите UUID в заголовке Idempotency-Key.');
      return store.add(hash, key, {
        author: stringValue(request.body?.author, 'имя', 80),
        text: stringValue(request.body?.text, 'комментарий', 2_000),
      }, () => throttle('share:' + hash, 12, 60_000));
    });
}
