import type { FastifyInstance, FastifyRequest } from 'fastify';
import { defaultDecorCatalog } from '../../../../packages/web-model/src/decor-catalog.js';
import type { callModel } from '../../../../packages/web-model/src/go.js';
import { createPlannerAppearanceRevision, createPlannerOwnerAppearanceRevision } from '../../../../packages/web-model/src/planner-appearance.js';
import { archivedPreviewTextures } from './bazis-package.js';
import { ownerAppearanceChanges } from './cad-owner-appearance.js';
import { plannerFurnitureScene } from '../../../../packages/web-model/src/planner-export.js';
import type { CadPlannerStore } from './cad-planner-store.js';
import { plannerBodyLimit, preparePlannerRevision } from './cad-planner-projection.js';
import { registerPlannerSourceRoutes } from './cad-planner-source-routes.js';
import type { CadPlannerSources } from './cad-planner-sources.js';
import { registerCadPlannerCatalog } from './cad-planner-catalog.js';
import { registerConstructionSearch } from './construction-search.js';
import { registerCadPlannerAssistant } from './cad-planner-assistant.js';
import { registerInteriorCatalog } from './cad-interior-catalog.js';
import { attachPlannerInterior, withoutPlannerCatalogPreview } from './cad-planner-interior.js';
import { WebError, type Scene, type WebRuntime } from './types.js';
import { disposition, id, requestKey, stringValue } from './web-input.js';

const path = '/cad/planner/projects';
const maxColdExports = 2;

export function registerCadPlannerRoutes(
  app: FastifyInstance,
  store: CadPlannerStore,
  requireOwner: (request: FastifyRequest) => Promise<string>,
  exportB3d: WebRuntime['exportB3d'],
  sources: CadPlannerSources,
  callPlannerModel?: typeof callModel,
) {
  const exportFlights = new Map<string, Promise<Buffer>>();
  registerCadPlannerCatalog(app, requireOwner);
  registerConstructionSearch(app, requireOwner);
  registerInteriorCatalog(app, requireOwner);
  registerPlannerSourceRoutes(app, sources, requireOwner);
  registerCadPlannerAssistant(app, path, store, requireOwner, sources, exportB3d,callPlannerModel);
  app.get(path, async request => ({ projects: await store.list(await requireOwner(request)) }));

  app.post<{ Body: { name?: unknown; mode?: unknown; room?: unknown; blocks?: unknown; catalogItems?: unknown } }>(path, { bodyLimit: plannerBodyLimit }, async (request, reply) => {
    const owner = await requireOwner(request);
    const name = stringValue(request.body?.name, 'название проекта', 160);
    const key = requestKey(request);
    const standalone = request.body?.mode === 'product';
    const projection = standalone ? await preparePlannerRevision(name, {
      widthMm: 4000, depthMm: 3000, heightMm: 2700, wallThicknessMm: 100, openings: [], wallGraph: {vertices:[],walls:[]},
    }, undefined, undefined) : await preparePlannerRevision(name, request.body?.room, request.body?.blocks, request.body?.catalogItems);
    if (standalone) projection.snapshot.product = { turns: [] };
    const project = await store.create(owner, { name, ...projection, requestKey: key });
    return reply.code(201).send({ project });
  });

  app.get<{ Params: { projectId: string } }>(path + '/:projectId', async request => ({
    project: await store.project(await requireOwner(request), id(request.params.projectId, 'Проект не найден.')),
  }));

  app.post<{ Params: { projectId: string }; Body: { baseRevisionId?: unknown; changes?: unknown } }>(
    path + '/:projectId/appearance', { bodyLimit: 32_768 }, async (request, reply) => {
      const owner = await requireOwner(request);
      const projectId = id(request.params.projectId, 'Проект не найден.');
      const baseRevisionId = id(stringValue(request.body?.baseRevisionId, 'базовую редакцию', 36), 'Редакция не найдена.');
      const changes = ownerAppearanceChanges(request.body?.changes);
      const project = await store.setOwnerAppearance(owner, projectId, baseRevisionId, requestKey(request), changes, async (base, edits) => {
        try {
          const textures = archivedPreviewTextures(base.glb);
          if (!textures) throw new Error('В редакции нет сохранённой 3D-модели.');
          return await attachPlannerInterior(createPlannerOwnerAppearanceRevision(
            base.snapshot, withoutPlannerCatalogPreview(base.scene), edits, textures,
          ));
        } catch (failure) {
          throw new WebError(422, failure instanceof Error ? failure.message : 'Не удалось сохранить выбранный декор.');
        }
      });
      return reply.code(201).send({ project });
    },
  );

  app.post<{ Params: { projectId: string }; Body: { baseRevisionId?: unknown; room?: unknown; blocks?: unknown; catalogItems?: unknown } }>(
    path + '/:projectId/revisions', { bodyLimit: plannerBodyLimit }, async (request, reply) => {
      const owner = await requireOwner(request);
      const projectId = id(request.params.projectId, 'Проект не найден.');
      const baseRevisionId = id(stringValue(request.body?.baseRevisionId, 'базовую редакцию', 36), 'Редакция не найдена.');
      const key = requestKey(request);
      const current = await store.project(owner, projectId);
      const base = await store.revisionSnapshot(owner, projectId, baseRevisionId);
      if (base.product) throw new WebError(422,'Изделие редактируется через чат конструктора.');
      const archived = base.appearance?.length ? await store.revisionProjection(owner, projectId, baseRevisionId) : undefined;
      const selected = request.body?.blocks === undefined ? base.blocks : request.body.blocks;
      const project = await store.revise(owner, projectId, {
        baseRevisionId, ...await preparePlannerRevision(current.name, request.body?.room, selected, request.body?.catalogItems, base, archived),
        requestKey: key,
      });
      return reply.code(201).send({ project });
    },
  );

  app.get<{ Params: { projectId: string } }>(path + '/:projectId/reviewed-revisions', async request => ({
    revisions: await store.reviewedRevisions(await requireOwner(request), id(request.params.projectId, 'Проект не найден.')),
  }));
  app.get<{ Params: { projectId: string; revisionId: string } }>(
    path + '/:projectId/revisions/:revisionId/review-appearance', async request => {
      const appearance = await store.latestReviewAppearance(
        await requireOwner(request),
        id(request.params.projectId, 'Проект не найден.'),
        id(request.params.revisionId, 'Редакция не найдена.'),
      );
      if (!appearance) return { appearance: null };
      const catalog = defaultDecorCatalog();
      const overrides = appearance.overrides.map(choice => {
        const decor = catalog.find(choice.decorId);
        return decor ? { ...choice, decorName: decor.name, decorCode: decor.code } : choice;
      });
      return { appearance: { ...appearance, overrides } };
    },
  );

  app.post<{ Params: { projectId: string }; Body: { reviewId?: unknown; baseRevisionId?: unknown; appearanceVersion?: unknown } }>(
    path + '/:projectId/review-appearance', { bodyLimit: 1024 }, async (request, reply) => {
      const owner = await requireOwner(request);
      const projectId = id(request.params.projectId, 'Проект не найден.');
      const baseRevisionId = id(stringValue(request.body?.baseRevisionId, 'базовую редакцию', 36), 'Редакция не найдена.');
      const reviewId = id(stringValue(request.body?.reviewId, 'обзор', 36), 'Обзор не найден.');
      const appearanceVersion = request.body?.appearanceVersion;
      if (typeof appearanceVersion !== 'number' || !Number.isInteger(appearanceVersion) ||
          appearanceVersion < 0 || appearanceVersion > 2_147_483_647) {
        throw new WebError(400, 'Укажите версию выбора декора.');
      }
      const project = await store.applyReviewAppearance(owner, projectId, {
        baseRevisionId, reviewId, appearanceVersion, requestKey: requestKey(request),
      }, async (base, choices) => {
        try {
          return await attachPlannerInterior(createPlannerAppearanceRevision(
            base.snapshot, withoutPlannerCatalogPreview(base.scene), choices, archivedPreviewTextures(base.glb),
          ));
        } catch (failure) {
          throw new WebError(422, failure instanceof Error ? failure.message : 'Не удалось применить декоры обзора.');
        }
      });
      return reply.code(201).send({ project });
    },
  );

  app.get<{ Params: { projectId: string; revisionId: string } }>(
    path + '/:projectId/revisions/:revisionId/b3d', { exposeHeadRoute: false }, async (request, reply) => {
      const owner = await requireOwner(request);
      const projectId = id(request.params.projectId, 'Проект не найден.');
      const revisionId = id(request.params.revisionId, 'Редакция не найдена.');
      const source = await store.revisionExportSource(owner, projectId, revisionId);
      let bytes = source.b3d;
      if (!bytes) {
        const key = projectId + ':' + revisionId;
        let flight = exportFlights.get(key);
        if (!flight) {
          if (exportFlights.size >= maxColdExports) {
            throw new WebError(503, 'Сейчас готовятся другие выгрузки. Повторите скачивание через несколько секунд.');
          }
          flight = (async () => {
            const current = await store.revisionExportSource(owner, projectId, revisionId);
            if (current.b3d) return current.b3d;
            let furniture: Scene;
            try {
              furniture = plannerFurnitureScene(current.scene);
            } catch (failure) {
              throw new WebError(409, failure instanceof Error ? failure.message : 'Для выгрузки добавьте мебель.');
            }
            return store.saveRevisionB3d(owner, projectId, revisionId, await exportB3d(furniture));
          })().finally(() => exportFlights.delete(key));
          exportFlights.set(key, flight);
        }
        bytes = await flight;
      }
      const title = source.name.replace(/[<>:"/\\|?*\x00-\x1f\p{Surrogate}]/gu, ' ').trim() || 'Мебель';
      return reply.header('Content-Disposition', disposition(title + '.b3d', source.number))
        .type('application/octet-stream').send(bytes);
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
