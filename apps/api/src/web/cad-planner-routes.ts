import type { FastifyInstance, FastifyRequest } from 'fastify';
import { makeGlb } from '../../../../packages/web-model/src/glb.js';
import { buildRoomScene, plannerRoomSchema, type PlannerSnapshot } from '../../../../packages/web-model/src/planner-room.js';
import type { CadPlannerStore } from './cad-planner-store.js';
import { registerCadPlannerCatalog } from './cad-planner-catalog.js';
import { WebError } from './types.js';
import { id, requestKey, stringValue } from './web-input.js';

const path = '/cad/planner/projects';

function prepareRoom(name: string, value: unknown) {
  const parsed = plannerRoomSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new WebError(422, issue?.code === 'custom' ? issue.message : 'Проверьте размеры помещения и проёмов в миллиметрах.');
  }
  const snapshot: PlannerSnapshot = { schemaVersion: 1, room: parsed.data };
  const scene = buildRoomScene(name, snapshot.room);
  return { snapshot, scene, glb: makeGlb(scene) };
}

export function registerCadPlannerRoutes(
  app: FastifyInstance,
  store: CadPlannerStore,
  requireOwner: (request: FastifyRequest) => Promise<string>,
) {
  registerCadPlannerCatalog(app, requireOwner);
  app.get(path, async request => ({ projects: await store.list(await requireOwner(request)) }));

  app.post<{ Body: { name?: unknown; room?: unknown } }>(path, { bodyLimit: 32_768 }, async (request, reply) => {
    const owner = await requireOwner(request);
    const name = stringValue(request.body?.name, 'название проекта', 160);
    const key = requestKey(request);
    const project = await store.create(owner, { name, ...prepareRoom(name, request.body?.room), requestKey: key });
    return reply.code(201).send({ project });
  });

  app.get<{ Params: { projectId: string } }>(path + '/:projectId', async request => ({
    project: await store.project(await requireOwner(request), id(request.params.projectId, 'Проект не найден.')),
  }));

  app.post<{ Params: { projectId: string }; Body: { baseRevisionId?: unknown; room?: unknown } }>(
    path + '/:projectId/revisions', { bodyLimit: 32_768 }, async (request, reply) => {
      const owner = await requireOwner(request);
      const projectId = id(request.params.projectId, 'Проект не найден.');
      const baseRevisionId = id(stringValue(request.body?.baseRevisionId, 'базовую редакцию', 36), 'Редакция не найдена.');
      const key = requestKey(request);
      const current = await store.project(owner, projectId);
      const project = await store.revise(owner, projectId, {
        baseRevisionId, ...prepareRoom(current.name, request.body?.room), requestKey: key,
      });
      return reply.code(201).send({ project });
    },
  );

  app.get<{ Params: { projectId: string; revisionId: string; asset: string } }>(
    path + '/:projectId/revisions/:revisionId/:asset', async (request, reply) => {
      const owner = await requireOwner(request);
      const { projectId, revisionId, asset } = request.params;
      if (asset !== 'scene' && asset !== 'glb') throw new WebError(404, 'Файл редакции не найден.');
      const data = await store.revisionAsset(
        owner, id(projectId, 'Проект не найден.'), id(revisionId, 'Редакция не найдена.'), asset,
      );
      return asset === 'glb' ? reply.type('model/gltf-binary').send(data) : reply.send(data);
    },
  );
}
