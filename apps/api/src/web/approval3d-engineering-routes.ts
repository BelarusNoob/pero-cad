import type { FastifyInstance, FastifyRequest } from 'fastify';
import { parseEngineering } from './approval3d-engineering-input.js';
import type { Approval3dEngineeringStore } from './approval3d-engineering-store.js';
import { id, requestKey } from './web-input.js';

type Params = { id: string; revisionId: string };
const path = '/approval3d/projects/:id/revisions/:revisionId/engineering';

export function registerApproval3dEngineeringRoutes(
  app: FastifyInstance,
  store: Approval3dEngineeringStore,
  requireOwner: (request: FastifyRequest) => Promise<string>,
) {
  async function selected(request: FastifyRequest<{ Params: Params }>) {
    return {
      owner: await requireOwner(request),
      projectId: id(request.params.id, 'Проект не найден.'),
      revisionId: id(request.params.revisionId, 'Редакция не найдена.'),
    };
  }

  app.get<{ Params: Params }>(path, async request => store.state(await selected(request)));
  app.get<{ Params: Params & { decisionId: string } }>(path + '/:decisionId/job', async request =>
    store.job(await selected(request), id(request.params.decisionId, 'Решение не найдено.')));
  app.register(async scope => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => done(null, body));
    scope.post<{ Params: Params; Body: string }>(path, { bodyLimit: 64 * 1024 }, async request =>
      store.save(await selected(request), requestKey(request), parseEngineering(request.body)));
  });
}
