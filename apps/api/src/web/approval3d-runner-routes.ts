import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { canEditDrawerBox } from './approval3d-drawer-box.js';
import { evaluateRunnerFit } from './approval3d-runner-fit.js';
import type { Approval3dStore } from './approval3d-store.js';
import type { WebOptions } from './config.js';
import { WebError } from './types.js';
import { id } from './web-input.js';

type Params = { id: string; revisionId: string };
const path = '/approval3d/projects/:id/revisions/:revisionId/production/runners';
const unavailable = () => new WebError(422, 'Библиотека направляющих недоступна. Обратитесь к администратору.');
const denied = () => new WebError(403, 'Для подбора направляющих нужен доступ к библиотеке крепежа.');

export function registerRunnerRoutes(
  app: FastifyInstance,
  store: Approval3dStore,
  requireOwner: (request: FastifyRequest) => Promise<string>,
  { productionKit, runners, invites }: Pick<WebOptions, 'productionKit' | 'runners' | 'invites'>,
) {
  app.register(async scope => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => done(null, body));
    scope.post<{ Params: Params; Body: string }>(path, { bodyLimit: 256 }, async (request, reply) => {
      const owner = await requireOwner(request);
      const allowed = () => invites.has(owner) && productionKit?.allowed(owner) === true;
      if (!allowed()) throw denied();
      const projectId = id(request.params.id, 'Проект не найден.');
      const revisionId = id(request.params.revisionId, 'Редакция не найдена.');
      if (request.url.includes('?')) throw new WebError(400, 'Передайте запрос без дополнительных параметров адреса.');
      if (!/^[\t\n\r ]*\{[\t\n\r ]*"version"[\t\n\r ]*:[\t\n\r ]*1[\t\n\r ]*\}[\t\n\r ]*$/u.test(request.body))
        throw new WebError(422, 'Проверьте запрос на подбор направляющих.');
      if (!runners) throw unavailable();

      const selected = { projectId, revisionId };
      const source = await store.sketchSource(owner, selected);
      if (!canEditDrawerBox(source.recipe, source.scene))
        throw new WebError(422, 'Выберите редакцию прямого изделия с ящиками и проверяемым рецептом.');
      const library = await runners.read(owner).catch(() => { throw unavailable(); });
      const { count, items } = evaluateRunnerFit(source, library.templates);
      if (!isDeepStrictEqual(source, await store.sketchSource(owner, selected)))
        throw new WebError(409, 'Редакция изменилась. Повторите подбор направляющих.');
      await library.recheck().catch(() => { throw unavailable(); });
      if (await requireOwner(request) !== owner || !allowed()) throw denied();
      return reply.send({
        version: 1, projectId, revisionId, number: source.number, kind: 'drawer-runner-options',
        releaseAllowed: false, installed: false, count, items,
      });
    });
  });
}
