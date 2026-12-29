import { isDeepStrictEqual as same } from 'node:util';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Approval3dEngineeringStore } from './approval3d-engineering-store.js';
import type { createApprovalExportGate } from './approval3d-export-gate.js';
import { watchKit } from './approval3d-production-routes.js';
import { changed, prepareRunnerAssembly, runnerCommand, runnerFingerprint } from './approval3d-runner-assembly.js';
import type { WebOptions } from './config.js';
import { WebError } from './types.js';
import { id } from './web-input.js';

type Params = { id: string; revisionId: string };
const path = '/approval3d/projects/:id/revisions/:revisionId/production/runners/';
const denied = () => new WebError(403, 'Для проверки направляющих нужен доступ к библиотеке крепежа.');
const unavailable = () => new WebError(422, 'Библиотека направляющих недоступна. Обратитесь к администратору.');

export function registerRunnerAssemblyRoutes(
  app: FastifyInstance,
  store: Approval3dEngineeringStore,
  requireOwner: (request: FastifyRequest) => Promise<string>,
  claimExport: ReturnType<typeof createApprovalExportGate>,
  { productionKit, runners, invites, runtime }: WebOptions,
) {
  app.register(async scope => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => done(null, body));
    for (const route of ['preview', 'copy.b3d']) {
      scope.post<{ Params: Params; Body: string }>(path + route, { bodyLimit: 4096 }, async (request, reply) => {
        const owner = await requireOwner(request);
        const allowed = () => invites.has(owner) && productionKit?.allowed(owner) === true;
        if (!allowed()) throw denied();
        const projectId = id(request.params.id, 'Проект не найден.');
        const revisionId = id(request.params.revisionId, 'Редакция не найдена.');
        if (request.url.includes('?')) throw new WebError(400, 'Передайте запрос без дополнительных параметров адреса.');
        const command = runnerCommand(request.body, route === 'copy.b3d');
        if (!runners || !productionKit) throw unavailable();
        let release;
        try { release = claimExport(owner, 'assembly'); }
        catch (error) {
          if (error instanceof WebError && error.statusCode === 409) reply.header('X-Pero-Production-Busy', '1');
          throw error;
        }
        try {
          const selected = { owner, projectId, revisionId };
          const context = await store.productionSource(selected);
          const library = await runners.read(owner).catch(() => { throw unavailable(); });
          const base = watchKit(productionKit, owner);
          if (!allowed() || !base.kit) throw denied();
          const result = await prepareRunnerAssembly(context, base.kit, runtime.exportB3d, library, command);
          if (await requireOwner(request) !== owner || !allowed()) throw denied();
          try {
            await base.check();
            const current = await runners.read(owner);
            if (runnerFingerprint(current) !== result.fingerprint) throw changed();
            await library.recheck();
          } catch {
            if (!allowed()) throw denied();
            throw changed();
          }
          if (!same(context, await store.productionSource(selected))) throw changed();
          if (await requireOwner(request) !== owner || !allowed()) throw denied();
          if (!('pose' in command)) return reply.send(result.info);
          if (!result.bytes) throw changed();
          const { pose } = command, { number } = context;
          const state = pose === 'closed' ? 'закрыты' : 'выдвинуты';
          const name = encodeURIComponent(`ПРОВЕРКА-с-направляющими-ящики-${state}-редакция-${number}.b3d`);
          return reply.type('application/octet-stream')
            .header('Content-Length', result.bytes.length)
            .header('Content-Disposition', `attachment; filename="RUNNER-CHECK-${pose}-rev-${number}.b3d"; filename*=UTF-8''${name}`)
            .header('X-Pero-Production-Kind', result.info.kind)
            .header('X-Pero-Production-Revision', revisionId)
            .header('X-Pero-Production-Plan', result.info.planSha256)
            .header('X-Pero-Production-Sha256', result.info[`${pose}Sha256`])
            .header('X-Pero-Production-Release', 'blocked')
            .header('X-Pero-Runner-Pose', pose)
            .send(result.bytes);
        } finally {
          release();
        }
      });
    }
  });
}
