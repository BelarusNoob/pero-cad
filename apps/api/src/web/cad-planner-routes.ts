import type { FastifyInstance, FastifyRequest } from 'fastify';
import { makeGlb } from '../../../../packages/web-model/src/glb.js';
import { buildPlannerScene, plannerBlocksSchema } from '../../../../packages/web-model/src/planner-layout.js';
import { plannerRoomSchema, type PlannerSnapshot } from '../../../../packages/web-model/src/planner-room.js';
import type { CadPlannerStore } from './cad-planner-store.js';
import { registerCadPlannerCatalog } from './cad-planner-catalog.js';
import { WebError } from './types.js';
import { id, requestKey, stringValue } from './web-input.js';

const path = '/cad/planner/projects';
const plannerBodyLimit = 64 * 1024;

function preparePlannerRevision(name: string, value: unknown, selected: unknown, hadBlocks = false) {
  const parsed = plannerRoomSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new WebError(422, issue?.code === 'custom' ? issue.message : 'Проверьте размеры помещения и проёмов в миллиметрах.');
  }
  const blocks = plannerBlocksSchema.safeParse(selected === undefined ? [] : selected);
  if (!blocks.success) {
    const issue = blocks.error.issues[0];
    throw new WebError(422, issue?.code === 'custom' ? issue.message : 'Проверьте параметры и положение блоков.');
  }
  const snapshot: PlannerSnapshot = { schemaVersion: 1, room: parsed.data };
  if (blocks.data.length || hadBlocks) snapshot.blocks = blocks.data;
  try {
    const scene = buildPlannerScene(name, snapshot);
    return { snapshot, scene, glb: makeGlb(scene) };
  } catch (failure) {
    throw new WebError(422, failure instanceof Error ? failure.message : 'Проверьте размещение мебели.');
  }
}

export function registerCadPlannerRoutes(
  app: FastifyInstance,
  store: CadPlannerStore,
  requireOwner: (request: FastifyRequest) => Promise<string>,
) {
  registerCadPlannerCatalog(app, requireOwner);
  app.get(path, async request => ({ projects: await store.list(await requireOwner(request)) }));

  app.post<{ Body: { name?: unknown; room?: unknown; blocks?: unknown } }>(path, { bodyLimit: plannerBodyLimit }, async (request, reply) => {
    const owner = await requireOwner(request);
    const name = stringValue(request.body?.name, 'название проекта', 160);
    const key = requestKey(request);
    const project = await store.create(owner, { name, ...preparePlannerRevision(name, request.body?.room, request.body?.blocks), requestKey: key });
    return reply.code(201).send({ project });
  });

  app.get<{ Params: { projectId: string } }>(path + '/:projectId', async request => ({
    project: await store.project(await requireOwner(request), id(request.params.projectId, 'Проект не найден.')),
  }));

  app.post<{ Params: { projectId: string }; Body: { baseRevisionId?: unknown; room?: unknown; blocks?: unknown } }>(
    path + '/:projectId/revisions', { bodyLimit: plannerBodyLimit }, async (request, reply) => {
      const owner = await requireOwner(request);
      const projectId = id(request.params.projectId, 'Проект не найден.');
      const baseRevisionId = id(stringValue(request.body?.baseRevisionId, 'базовую редакцию', 36), 'Редакция не найдена.');
      const key = requestKey(request);
      const current = await store.project(owner, projectId);
      const base = await store.revisionSnapshot(owner, projectId, baseRevisionId);
      const selected = request.body?.blocks === undefined ? base.blocks : request.body.blocks;
      const project = await store.revise(owner, projectId, {
        baseRevisionId, ...preparePlannerRevision(current.name, request.body?.room, selected, base.blocks !== undefined),
        requestKey: key,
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
