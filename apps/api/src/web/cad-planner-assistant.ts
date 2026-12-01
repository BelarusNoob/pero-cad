import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { callModel } from '../../../../packages/web-model/src/go.js';
import { inferPlannerKitchen } from '../../../../packages/web-model/src/planner-kitchen-inference.js';
import { solvePlannerKitchen } from '../../../../packages/web-model/src/planner-kitchen-layout.js';
import { proposePlannerResize } from '../../../../packages/web-model/src/planner-resize.js';
import { withProviderReceipts } from '../../../../packages/web-model/src/provider-receipt.js';
import type { CadPlannerStore, PlannerProject } from './cad-planner-store.js';
import { WebError } from './types.js';
import { id, stringValue } from './web-input.js';

type Inference = { modelId: string; operation: string; durationMs?: number };
type ProposalInput = { baseRevisionId?: unknown; instruction?: unknown };
type ResizeInput = ProposalInput & { blockId?: unknown };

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

  async function savedInput(owner: string, rawProjectId: string, input: ProposalInput | undefined) {
    const projectId = id(rawProjectId, 'Проект не найден.');
    const baseRevisionId = id(stringValue(input?.baseRevisionId, 'базовую редакцию', 36), 'Редакция не найдена.');
    const instruction = stringValue(input?.instruction, 'команду для ИИ', 1_000);
    const project = await store.project(owner, projectId);
    assertHead(project, baseRevisionId);
    return { project, instruction };
  }

  async function propose<T extends object>(
    owner: string, reply: FastifyReply, project: PlannerProject, prepare: (signal: AbortSignal) => Promise<T>,
  ) {
    if (activeOwners.has(owner) || activeOwners.size >= 2) {
      throw new WebError(429, 'ИИ уже готовит предложение. Повторите запрос после завершения.');
    }
    activeOwners.add(owner);
    try {
      let inference: Inference | undefined;
      const proposal = await whileConnected(reply, signal => withProviderReceipts(async receipt => {
        if (receipt.status === 'completed' && receipt.validation === 'command-validated' && receipt.operation) {
          inference = { modelId: receipt.modelId, operation: receipt.operation, durationMs: receipt.durationMs };
        }
      }, () => prepare(signal)));
      const baseRevisionId = project.revision.id;
      assertHead(await store.project(owner, project.id), baseRevisionId);
      return { proposal: { ...proposal, baseRevisionId }, inference };
    } catch (error) {
      return assistantFailure(error);
    } finally {
      activeOwners.delete(owner);
    }
  }

  app.post<{ Params: { projectId: string }; Body: ResizeInput }>(
    path + '/:projectId/resize-proposal', { bodyLimit: 8192 }, async (request, reply) => {
      const owner = await requireOwner(request);
      const { project, instruction } = await savedInput(owner, request.params.projectId, request.body);
      const blockId = stringValue(request.body?.blockId, 'выбранный блок', 128);
      const snapshot = project.revision.snapshot;
      if (!snapshot.blocks?.some(block => block.id === blockId)) {
        throw new WebError(404, 'Выбранный блок не найден в этой редакции.');
      }

      return propose(owner, reply, project, signal => proposePlannerResize({
        projectName: project.name, snapshot, blockId, instruction, signal,
      }, invoke));
    },
  );

  app.post<{ Params: { projectId: string }; Body: ProposalInput }>(
    path + '/:projectId/kitchen-proposal', { bodyLimit: 8192 }, async (request, reply) => {
      const owner = await requireOwner(request);
      const { project, instruction } = await savedInput(owner, request.params.projectId, request.body);
      const snapshot = project.revision.snapshot;
      return propose(owner, reply, project, async signal => {
        const answer = await inferPlannerKitchen({ room: snapshot.room, instruction, signal }, invoke);
        if (answer.kind === 'clarify') return answer;
        const layout = solvePlannerKitchen(project.name, snapshot, answer.layout);
        return { kind: 'kitchen' as const, ...layout };
      });
    },
  );
}
