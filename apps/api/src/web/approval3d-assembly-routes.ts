import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { exportApprovalAssembly, previewApprovalAssembly } from './approval3d-assembly.js';
import { parseAssemblyInput } from './approval3d-assembly-input.js';
import { receiveAssembly } from './approval3d-assembly-receive.js';
import type { Approval3dEngineeringStore } from './approval3d-engineering-store.js';
import { createApprovalExportGate } from './approval3d-export-gate.js';
import { WebError, type WebRuntime } from './types.js';
import { id } from './web-input.js';

type Params = { id: string; revisionId: string; decisionId: string };
const path = '/approval3d/projects/:id/revisions/:revisionId/engineering/:decisionId/assembly/';

export function registerApproval3dAssemblyRoutes(
  app: FastifyInstance,
  store: Approval3dEngineeringStore,
  requireOwner: (request: FastifyRequest) => Promise<string>,
  exportB3d: WebRuntime['exportB3d'],
  claimExport = createApprovalExportGate(),
) {
  app.register(async scope => {
    // Оставляем поток нетронутым до проверки сессии, редакции, решения и лимита одновременных запросов.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_request, _payload, done) => done(null, undefined));
    scope.addHook('onRequest', async (_request, reply) => { reply.header('Cache-Control', 'no-store'); });
    scope.addHook('onError', async (request, reply) => {
      if (!request.raw.readableEnded) reply.header('Connection', 'close');
    });
    for (const route of ['preview', 'copy.b3d']) {
      scope.post<{ Params: Params }>(path + route, async (request, reply) => {
        const owner = await requireOwner(request);
        const projectId = id(request.params.id, 'Проект не найден.');
        const revisionId = id(request.params.revisionId, 'Редакция не найдена.');
        const decisionId = id(request.params.decisionId, 'Решение не найдено.');
        if (request.url.includes('?')) throw new WebError(400, 'Передайте задание без дополнительных параметров адреса.');
        const release = claimExport(owner, 'assembly');
        try {
          const selected = { owner, projectId, revisionId };
          const source = await store.assemblySource(selected, decisionId);
          const { reference, command } = await receiveAssembly(request);
          const build = route === 'copy.b3d';
          const input = parseAssemblyInput(command, build ? 'build' : 'preview');
          if (input.revisionId !== revisionId || input.decisionId !== decisionId)
            throw new WebError(422, 'Выберите ту же редакцию и решение сотрудника.');
          if (!build && (input.sample || input.targets || input.offsets || input.sketchSha256) &&
              !(input.sample && input.targets && input.offsets && input.sketchSha256))
            throw new WebError(422, 'Укажите образец крепежа, стыки, отступы и отпечаток эскиза вместе.');
          const result = build
            ? await exportApprovalAssembly(source.revision, reference, input, exportB3d)
            : { report: await previewApprovalAssembly(source.revision, reference, input, exportB3d) };
          if (await requireOwner(request) !== owner) throw new WebError(403, 'Доступ к проекту изменился.');
          if (!isDeepStrictEqual(source, await store.assemblySource(selected, decisionId)))
            throw new WebError(409, 'Редакция или решение изменились. Обновите историю и повторите проверку.');
          const { report } = result;
          if (!('bytes' in result)) return reply.send(report);
          const name = encodeURIComponent(`ПРОВЕРКА-редакция-${source.number}.b3d`);
          return reply.type('application/octet-stream')
            .header('Content-Disposition', `attachment; filename="ASSEMBLY-CHECK-rev-${source.number}.b3d"; filename*=UTF-8''${name}`)
            .header('X-Pero-Assembly-Kind', report.kind)
            .header('X-Pero-Assembly-Revision', revisionId)
            .header('X-Pero-Assembly-Decision', decisionId)
            .header('X-Pero-Assembly-Sha256', report.candidateSha256)
            .header('X-Pero-Assembly-Plan', report.planSha256)
            .header('X-Pero-Assembly-Count', report.placements.length)
            .header('X-Pero-Assembly-Release', 'blocked')
            .send(result.bytes);
        } finally {
          release();
        }
      });
    }
  });
}
