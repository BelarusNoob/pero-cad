import type { FastifyInstance, FastifyRequest } from 'fastify';
import { makeGlb } from '../../../../packages/web-model/src/glb.js';
import { buildPlannerBlockSpec, plannerTemplates, type PlannerDimensions } from '../../../../packages/web-model/src/planner-catalog.js';
import { compileScene } from '../../../../packages/web-model/src/scene.js';
import { WebError } from './types.js';

const path = '/cad/planner/catalog';

function dimension(raw: unknown, fallback: number, min: number, max: number) {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !/^\d+(?:\.\d+)?$/u.test(raw)) {
    throw new WebError(422, 'Введите размеры блока в миллиметрах.');
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) throw new WebError(422, `Допустимый размер этого блока от ${min} до ${max} мм.`);
  return value;
}

export function registerCadPlannerCatalog(
  app: FastifyInstance,
  requireOwner: (request: FastifyRequest) => Promise<string>,
) {
  app.get(path, async request => {
    await requireOwner(request);
    return { templates: plannerTemplates };
  });

  app.get<{ Params: { id: string; version: string; asset: string }; Querystring: Partial<Record<keyof PlannerDimensions, string>> }>(
    path + '/:id/:version/:asset', async (request, reply) => {
      await requireOwner(request);
      const { id, version, asset } = request.params;
      const template = plannerTemplates.find(item => item.id === id && String(item.version) === version);
      if (!template || (asset !== 'scene' && asset !== 'glb')) throw new WebError(404, 'Шаблон блока не найден.');
      const { defaults, min, max } = template;
      const query = request.query;
      const dimensions = {
        widthMm: dimension(query.widthMm, defaults.widthMm, min.widthMm, max.widthMm),
        heightMm: dimension(query.heightMm, defaults.heightMm, min.heightMm, max.heightMm),
        depthMm: dimension(query.depthMm, defaults.depthMm, min.depthMm, max.depthMm),
      };
      const scene = compileScene(buildPlannerBlockSpec({
        instanceId: 'catalog-preview', templateId: template.id, templateVersion: template.version, dimensions,
      }));
      return asset === 'glb' ? reply.type('model/gltf-binary').send(makeGlb(scene)) : reply.send(scene);
    },
  );
}
