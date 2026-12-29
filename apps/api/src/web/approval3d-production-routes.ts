import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Approval3dEngineeringStore } from './approval3d-engineering-store.js';
import type { createApprovalExportGate } from './approval3d-export-gate.js';
import type { ProductionKit, ProductionKitProvider } from './approval3d-production-catalog.js';
import { isProductionConfirmation, prepareProduction } from './approval3d-production.js';
import { WebError, type WebRuntime } from './types.js';
import { id } from './web-input.js';

type Params = { id: string; revisionId: string };
const path = '/approval3d/projects/:id/revisions/:revisionId/production/';
const changed = () => new WebError(409, 'Данные проверки изменились. Заново подготовьте редакцию и сверьте образец.');

function command(body: string, copy: boolean) {
  try {
    const data: unknown = JSON.parse(body, (key, value: unknown, context?: { source?: string }) => {
      if (key === 'version' && context?.source !== '1') throw new Error();
      return value;
    });
    // В разрешённых ключах и значениях нет двоеточий. Каждый повтор поля добавляет разделитель.
    if (body.split(':').length !== JSON.stringify(data).split(':').length) throw new Error();
    if (!copy && isDeepStrictEqual(data, { version: 1 })) return;
    if (copy && isProductionConfirmation(data)) return data;
  } catch {
    // Ответ не содержит полученные поля и значения.
  }
  throw new WebError(422, 'Проверьте поля и подтверждения задания подготовки.');
}

function snapshot({ reference, ...fields }: ProductionKit) {
  return { ...structuredClone(fields), sha256: createHash('sha256').update(reference).digest('hex') };
}

// Фиксируем именно тот образец, который запросил расчёт. До выдачи сверяем и карточку, и сами байты.
export function watchKit(provider: ProductionKitProvider | undefined, owner: string) {
  let selected: ReturnType<typeof snapshot> | undefined;
  const allowed = () => provider?.allowed(owner) === true;
  const kit = provider && {
    allowed,
    async read(_owner: string, thicknessMm: number) {
      const item = await provider.read(owner, thicknessMm);
      if (item) selected = snapshot(item);
      return item;
    },
  };
  async function check() {
    if (!selected) return;
    try {
      const current = allowed() && await provider?.read(owner, selected.thicknessMm);
      if (current && isDeepStrictEqual(selected, snapshot(current))) return;
    } catch {
      // Ошибки файловой системы остаются на сервере.
    }
    throw changed();
  }
  return { kit, check, revoked: () => selected !== undefined && !allowed() };
}

export function registerApproval3dProductionRoutes(
  app: FastifyInstance,
  store: Approval3dEngineeringStore,
  requireOwner: (request: FastifyRequest) => Promise<string>,
  exportB3d: WebRuntime['exportB3d'],
  claimExport: ReturnType<typeof createApprovalExportGate>,
  provider?: ProductionKitProvider,
) {
  app.register(async scope => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => done(null, body));
    for (const route of ['prepare', 'copy.b3d']) {
      const copy = route === 'copy.b3d';
      scope.post<{ Params: Params; Body: string }>(path + route, { bodyLimit: 4096 }, async (request, reply) => {
        const owner = await requireOwner(request);
        const projectId = id(request.params.id, 'Проект не найден.');
        const revisionId = id(request.params.revisionId, 'Редакция не найдена.');
        if (request.url.includes('?')) throw new WebError(400, 'Передайте задание без дополнительных параметров адреса.');
        const confirmation = command(request.body, copy);
        let release;
        try { release = claimExport(owner, 'assembly'); }
        catch (error) {
          if (error instanceof WebError && error.statusCode === 409) reply.header('X-Pero-Production-Busy', '1');
          throw error;
        }
        try {
          const selected = { owner, projectId, revisionId };
          const context = await store.productionSource(selected);
          const library = watchKit(provider, owner);
          const { report, bytes } = await prepareProduction(context, library.kit, exportB3d, confirmation);
          await library.check();
          if (await requireOwner(request) !== owner) throw new WebError(403, 'Доступ к проекту изменился.');
          if (!isDeepStrictEqual(context, await store.productionSource(selected)) || library.revoked()) throw changed();
          if (!copy) return reply.send(report);
          if (!bytes || report.status !== 'review') throw changed();
          const name = encodeURIComponent(`ПРОВЕРКА-с-крепежом-редакция-${context.number}.b3d`);
          return reply.type('application/octet-stream')
            .header('Content-Disposition', `attachment; filename="PRODUCTION-CHECK-rev-${context.number}.b3d"; filename*=UTF-8''${name}`)
            .header('X-Pero-Production-Kind', report.kind)
            .header('X-Pero-Production-Revision', revisionId)
            .header('X-Pero-Production-Sha256', report.candidateSha256)
            .header('X-Pero-Production-Plan', report.planSha256)
            .header('X-Pero-Production-Release', 'blocked')
            .send(bytes);
        } finally {
          release();
        }
      });
    }
  });
}
