import type { FastifyInstance, FastifyRequest } from 'fastify';
import { calculateProductionSheet } from '@bazis/web-model';
import { offlineArchiveFormatHeader, offlineGzipAssemblySvg } from '../../../../packages/web-model/src/assembly-offline-contract.js';
import { registerAssemblyDocumentRoutes } from './cad-assembly-document-routes.js';
import { assignmentNotFound, type CadAssemblyStore } from './cad-assembly-store.js';
import { compressOfflineZipOnSend } from './cad-asset-encoding.js';
import { drawingHeaders } from './cad-drawing-files.js';
import { buildOfflineAssemblyPackage } from './cad-offline-package.js';
import { registerCadPartDrawingRoutes } from './cad-part-drawing-routes.js';
import type { CadStore } from './cad-store.js';
import { id, stringValue } from './web-input.js';

type RouteDependencies = {
  store: CadAssemblyStore;
  cad: CadStore;
  requireMaster: (request: FastifyRequest) => Promise<string>;
  requireAssembler: (request: FastifyRequest) => Promise<string>;
};

type RevisionParams = { assignmentId: string; revisionId: string };

function assignmentId(value: string) {
  return id(value, 'Назначение или его редакция недоступны.');
}

export function registerCadAssemblyRoutes(app: FastifyInstance, { store, cad, requireMaster, requireAssembler }: RouteDependencies) {
  const projectPath = '/cad/projects/:projectId/assignments';
  app.get<{ Params: { projectId: string } }>(projectPath, async request => ({
    assignments: await store.listForMaster(await requireMaster(request), id(request.params.projectId, 'Проект не найден.')),
  }));

  app.post<{ Params: { projectId: string }; Body: { assemblerId?: unknown; revisionId?: unknown } }>(
    projectPath, { bodyLimit: 1024 }, async (request, reply) => {
      const organizationId = await requireMaster(request);
      const projectId = id(request.params.projectId, 'Проект не найден.');
      const assembler = id(stringValue(request.body?.assemblerId, 'сборщика', 36), 'Сборщик не найден.');
      const revision = id(stringValue(request.body?.revisionId, 'редакцию', 36), 'Редакция не найдена.');
      const assignment = await store.assign(organizationId, projectId, assembler, revision);
      return reply.code(201).send({ assignment });
    },
  );

  app.delete<{ Params: { projectId: string; assignmentId: string } }>(
    `${projectPath}/:assignmentId`, async (request, reply) => {
      await store.revoke(await requireMaster(request), id(request.params.projectId, 'Проект не найден.'),
        assignmentId(request.params.assignmentId));
      return reply.code(204).send();
    },
  );

  const assemblerPath = '/assembly/assignments';
  const revisionPath = `${assemblerPath}/:assignmentId/revisions/:revisionId`;
  app.get(assemblerPath, async request => ({ assignments: await store.listForAssembler(await requireAssembler(request)) }));
  app.get<{ Params: { assignmentId: string } }>(`${assemblerPath}/:assignmentId`, async request => ({
    assignment: await store.getForAssembler(await requireAssembler(request), assignmentId(request.params.assignmentId)),
  }));
  app.get<{ Params: { assignmentId: string } }>(`${assemblerPath}/:assignmentId/production-sheet`, async request => {
    const { revisionId, scene } = await store.assignedScene(await requireAssembler(request), assignmentId(request.params.assignmentId));
    return { revisionId, sheet: calculateProductionSheet(scene) };
  });
  registerCadPartDrawingRoutes(app, `${assemblerPath}/:assignmentId/drawings`, async request =>
    store.assignedScene(await requireAssembler(request), assignmentId(request.params.assignmentId ?? '')));
  registerAssemblyDocumentRoutes(app, `${assemblerPath}/:assignmentId/assembly-documents`, async request => {
    const sessionHash = await requireAssembler(request);
    const id = assignmentId(request.params.assignmentId ?? '');
    const source = await store.assignedScene(sessionHash, id);
    return { ...source,
      async assertCurrent() {
        const current = await store.getForAssembler(sessionHash, id);
        if (current.revision.id !== source.revisionId) throw assignmentNotFound();
      },
      async readGlb() {
        const data = await store.asset(sessionHash, id, source.revisionId, 'glb');
        if (!Buffer.isBuffer(data)) throw assignmentNotFound();
        return data;
      },
    };
  });

  app.get<{ Params: RevisionParams }>(`${revisionPath}/appearance`, async request => ({
    overrides: await cad.getAssignedOwnerAppearance(await requireAssembler(request),
      assignmentId(request.params.assignmentId), assignmentId(request.params.revisionId)),
  }));

  app.get<{ Params: RevisionParams & { sha256: string } }>(
    `${revisionPath}/appearance/images/:sha256`, async (request, reply) => {
      const texture = await cad.getAssignedOwnerAppearanceImage(await requireAssembler(request),
        assignmentId(request.params.assignmentId), assignmentId(request.params.revisionId), request.params.sha256);
      return reply.type(texture.mimeType).send(texture.bytes);
    },
  );

  app.get<{ Params: RevisionParams }>(`${revisionPath}/offline`, { onSend: compressOfflineZipOnSend }, async (request, reply) => {
    reply.header('X-Robots-Tag', 'noindex, nofollow');
    const sessionHash = await requireAssembler(request);
    const assignmentKey = assignmentId(request.params.assignmentId);
    const revisionId = assignmentId(request.params.revisionId);
    const assignment = await store.getForAssembler(sessionHash, assignmentKey);
    if (assignment.revision.id !== revisionId) throw assignmentNotFound();
    const [scene, glb, appearance] = await Promise.all([
      store.asset(sessionHash, assignmentKey, revisionId, 'scene'),
      store.asset(sessionHash, assignmentKey, revisionId, 'glb'),
      cad.getAssignedOwnerAppearance(sessionHash, assignmentKey, revisionId),
    ]);
    if (Buffer.isBuffer(scene) || !Buffer.isBuffer(glb)) throw assignmentNotFound();
    const assertCurrent = async () => {
      const current = await store.getForAssembler(sessionHash, assignmentKey);
      if (current.revision.id !== revisionId || current.assignedAt !== assignment.assignedAt) throw assignmentNotFound();
    };
    const archive = buildOfflineAssemblyPackage({ assignment, scene, glb, appearance, assertCurrent,
      gzipAssemblySvg: request.headers[offlineArchiveFormatHeader] === offlineGzipAssemblySvg,
      readTexture: sha256 => cad.getAssignedOwnerAppearanceImage(sessionHash, assignmentKey, revisionId, sha256) });
    await assertCurrent();
    drawingHeaders(reply, revisionId);
    return reply.header('Content-Disposition', `attachment; filename="assembly-rev-${assignment.revision.number}.zip"`)
      .type('application/zip').send(archive);
  });

  app.get<{ Params: RevisionParams & { asset: string } }>(`${revisionPath}/:asset`, async (request, reply) => {
    const sessionHash = await requireAssembler(request);
    const params = request.params;
    if (params.asset !== 'scene' && params.asset !== 'glb') throw assignmentNotFound();
    const data = await store.asset(sessionHash, assignmentId(params.assignmentId), assignmentId(params.revisionId), params.asset);
    if (params.asset === 'glb') return reply.type('model/gltf-binary').send(data);
    return reply.send(data);
  });
}
