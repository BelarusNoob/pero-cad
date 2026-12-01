import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { callModel } from '../../../../packages/web-model/src/go.js';
import { proposePlannerResize } from '../../../../packages/web-model/src/planner-resize.js';
import { withProviderReceipts } from '../../../../packages/web-model/src/provider-receipt.js';
import type { CadPlannerStore, PlannerProject } from './cad-planner-store.js';
import { WebError } from './types.js';
import { id, stringValue } from './web-input.js';

type Inference = { modelId: string; operation: string; durationMs?: number };
type ResizeInput = { baseRevisionId?: unknown; blockId?: unknown; instruction?: unknown };

function assertHead(project: PlannerProject, baseRevisionId: string) {
  if (project.revision.id !== baseRevisionId) {
    throw new WebError(409, 'Редакция проекта изменилась. Откройте актуальную перед запросом ИИ.');
  }
}

async function whileConnected<T>(reply: FastifyReply, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const close = () => {
    if (!reply.raw.writableFinished) controller.abort();
  };
  reply.raw.once('close', close);
  if (reply.raw.destroyed) close();
  try {
    return await work(controller.signal);
  } finally {
    reply.raw.off('close', close);
  }
}

function assistantFailure(error: unknown): never {
  if (!(error instanceof Error) || !('code' in error)) throw error;
  switch (error.code) {
    case 'MODEL_INVALID':
      throw new WebError(422, 'cadOperation' in error
        ? 'ИИ не смог подготовить предложение. Уточните требуемые размеры.'
        : error.message);
    case 'PROVIDER_TIMEOUT':
      throw new WebError(504, 'ИИ не ответил вовремя. Повторите запрос.');
    case 'PROVIDER_CANCELLED':
      console.info('Планировщик: вызов ИИ отменён клиентом.');
      throw new WebError(499, 'Запрос к ИИ отменён.');
    case 'PROVIDER_RATE_LIMIT':
      throw new WebError(429, 'Провайдер ИИ ограничил частоту запросов. Повторите через минуту.');
    case 'NEEDS_CONFIGURATION':
    case 'MODEL_UNAVAILABLE':
    case 'PROVIDER_AUTH':
    case 'PROVIDER_UNAVAILABLE':
    case 'PROVIDER_ERROR':
    case 'PROVIDER_CONTEXT_LIMIT':
    case 'PROVIDER_OUTPUT_LIMIT':
    case 'PROVIDER_MODEL_MISMATCH':
      throw new WebError(503, 'ИИ временно недоступен. Повторите запрос позже.');
    default:
      throw error;
  }
}

export function registerCadPlannerAssistant(
  app: FastifyInstance,
  path: string,
  store: CadPlannerStore,
  requireOwner: (request: FastifyRequest) => Promise<string>,
  invoke: typeof callModel = callModel,
) {
  const activeOwners = new Set<string>();

  async function infer<T>(owner: string, prepare: () => Promise<T>) {
    if (activeOwners.has(owner) || activeOwners.size >= 2) {
      throw new WebError(429, 'ИИ уже готовит предложение. Повторите запрос после завершения.');
    }
    activeOwners.add(owner);
    try {
      let inference: Inference | undefined;
      const proposal = await withProviderReceipts(async receipt => {
        if (receipt.status === 'completed' && receipt.validation === 'command-validated' && receipt.operation) {
          inference = { modelId: receipt.modelId, operation: receipt.operation, durationMs: receipt.durationMs };
        }
      }, prepare);
      return { proposal, inference };
    } catch (error) {
      return assistantFailure(error);
    } finally {
      activeOwners.delete(owner);
    }
  }

  app.post<{ Params: { projectId: string }; Body: ResizeInput }>(
    path + '/:projectId/resize-proposal', { bodyLimit: 8192 }, async (request, reply) => {
      const owner = await requireOwner(request);
      const projectId = id(request.params.projectId, 'Проект не найден.');
      const baseRevisionId = id(stringValue(request.body?.baseRevisionId, 'базовую редакцию', 36), 'Редакция не найдена.');
      const blockId = stringValue(request.body?.blockId, 'выбранный блок', 128);
      const instruction = stringValue(request.body?.instruction, 'команду для ИИ', 1_000);
      const project = await store.project(owner, projectId);
      assertHead(project, baseRevisionId);
      const snapshot = project.revision.snapshot;
      if (!snapshot.blocks?.some(block => block.id === blockId)) {
        throw new WebError(404, 'Выбранный блок не найден в этой редакции.');
      }

      const { proposal, inference } = await whileConnected(reply, signal =>
        infer(owner, () => proposePlannerResize({
          projectName: project.name, snapshot, blockId, instruction, signal,
        }, invoke)));
      assertHead(await store.project(owner, projectId), baseRevisionId);
      return { proposal: { ...proposal, baseRevisionId }, inference };
    },
  );
}
