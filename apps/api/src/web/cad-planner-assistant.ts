import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { defaultDecorCatalog } from '../../../../packages/web-model/src/decor-catalog.js';
import { callModel } from '../../../../packages/web-model/src/go.js';
import { plannerClarification } from '../../../../packages/web-model/src/clarification.js';
import { designProduct, type ProductReference } from '../../../../packages/web-model/src/product-design.js';
import {observeProduct,repairAction,reviewProduct,reviewQuestion,type VisualReview} from '../../../../packages/web-model/src/product-review.js';
import { reuseConstruction, reuseRequest } from '../../../../packages/web-model/src/construction-reuse.js';
import { constructionIndex, suggestions } from './construction-search.js';
import { cadInvoker, parseCadProfile } from '../../../../packages/web-model/src/cad-profile.js';
import { inferenceCancelled } from '../../../../packages/web-model/src/inference-watchdog.js';
import { applyPlannerCommands } from '../../../../packages/web-model/src/planner-ai-commands.js';
import { inferPlannerCommands } from '../../../../packages/web-model/src/planner-ai-inference.js';
import { buildPlannerScene } from '../../../../packages/web-model/src/planner-layout.js';
import type { PlannerAiInference, PlannerAiReply } from '../../../../packages/web-model/src/planner-ai-types.js';
import { inferPlannerKitchen } from '../../../../packages/web-model/src/planner-kitchen-inference.js';
import { solvePlannerKitchen } from '../../../../packages/web-model/src/planner-kitchen-layout.js';
import { proposePlannerResize } from '../../../../packages/web-model/src/planner-resize.js';
import { plannerWallGraphMatchesRectangle } from '../../../../packages/web-model/src/planner-wall-graph.js';
import { withProviderReceipts } from '../../../../packages/web-model/src/provider-receipt.js';
import { plannerBodyLimit, projectPlannerScene, readPlannerSnapshot } from './cad-planner-projection.js';
import { CadPlannerProposals } from './cad-planner-proposals.js';
import type { CadPlannerSources } from './cad-planner-sources.js';
import { composePlannerVision } from './cad-planner-vision-compose.js';
import type { CadPlannerStore, PlannerProject } from './cad-planner-store.js';
import { WebError,type WebRuntime } from './types.js';
import { id, requestKey, stringValue } from './web-input.js';

type ProposalInput = { baseRevisionId?: unknown; instruction?: unknown; profile?: unknown };
type ResizeInput = ProposalInput & { blockId?: unknown };
type CommandInput = ProposalInput & { selection?: unknown; draft?: unknown; renditions?: unknown; reuse?: unknown; useExamples?: unknown; continuePreview?:unknown };
const selectionSchema = z.object({ blockId: z.string().min(1).max(64).optional(),
  openingId: z.string().min(1).max(128).optional(), partId: z.string().min(1).max(768).optional() }).strict();
const draftSchema = z.object({ room: z.unknown(), blocks: z.unknown().optional(), catalogItems: z.unknown().optional() }).strict();
const renditionsSchema = z.array(z.string().uuid()).refine(values => new Set(values).size === values.length);
const inferenceTimeoutMessage = 'ИИ не ответил вовремя. Повторите запрос.';
const activity = new WeakMap<AbortSignal, () => void>();

function decorCandidates(instruction: string) {
  const catalog = defaultDecorCatalog();
  const query = [...new Set(instruction.toLowerCase().match(/[\p{L}\p{N}-]{3,}/gu) ?? [])].slice(0, 30);
  const exact = query.flatMap(term => catalog.page({ q: term, limit: 6 }).items);
  const example = ['дуб', 'белый', 'серый', 'чёрный', 'орех', 'камень', 'бежевый'];
  const defaults = example.flatMap(q => catalog.page({ q, limit: 4 }).items);
  const matches = [...new Map([...exact, ...defaults].map(item => [item.id, item])).values()].slice(0, 64);
  return matches.map(({ id, name, code }) => ({ id, name, code }));
}

function kitchenOnly(instruction: string) {
  return /^(?:(?:спроектируй|собери|предложи)\p{Z}+)?(?:прям\p{L}*|г[-‑– ]образн\p{L}*)\p{Z}+кухн/iu.test(instruction.trim()) &&
    !/(перенес|передвин|убери|удали|увелич|уменьш|поменя|декор|контур|начерт|нарис|про[её]м|окно|дверь)/iu.test(instruction);
}

function assertHead(project: PlannerProject, baseRevisionId: string) {
  if (project.revision.id !== baseRevisionId) {
    throw new WebError(409, 'Редакция проекта изменилась. Откройте актуальную перед запросом ИИ.');
  }
}

async function whileConnected<T>(reply: FastifyReply, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let rejectInterrupted!: (error: Error) => void;
  const interrupted = new Promise<never>((_, reject) => { rejectInterrupted = reject; });
  const interrupt = (error: Error) => {
    rejectInterrupted(error);
    controller.abort();
  };
  const close = () => {
    if (!reply.raw.writableFinished) interrupt(inferenceCancelled());
  };
  // Считаем только периоды без данных, без общего предела на построение.
  const timer = setTimeout(() => interrupt(new WebError(504, inferenceTimeoutMessage)), 280_000).unref();
  activity.set(controller.signal, () => { timer.refresh(); });
  reply.raw.once('close', close);
  try {
    if (reply.raw.destroyed && !reply.raw.writableFinished) throw inferenceCancelled();
    return await Promise.race([interrupted, work(controller.signal)]);
  } finally {
    activity.delete(controller.signal);
    clearTimeout(timer);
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
      throw new WebError(504, inferenceTimeoutMessage);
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
  sources: CadPlannerSources,
  exportB3d:WebRuntime['exportB3d'],
  provider: typeof callModel = callModel,
) {
  const activeOwners = new Set<string>();
  const pending = new CadPlannerProposals();

  async function savedInput(owner: string, rawProjectId: string, input: CommandInput | undefined, max = 1000) {
    const projectId = id(rawProjectId, 'Проект не найден.');
    const baseRevisionId = id(stringValue(input?.baseRevisionId, 'базовую редакцию', 36), 'Редакция не найдена.');
    const project = await store.project(owner, projectId);
    assertHead(project, baseRevisionId);
    const imageOnly = project.revision.snapshot.product && (input?.instruction == null || input.instruction === '') &&
      Array.isArray(input?.renditions) && input.renditions.length > 0;
    const instruction = imageOnly ? 'Спроектируй изделие по приложенным материалам.' :
      stringValue(input?.instruction, 'команду для ИИ', max);
    try { return { project, instruction, invoke: cadInvoker(call => {
      const onModelActivity = call.signal && activity.get(call.signal);
      onModelActivity?.();
      return provider({ ...call, onModelActivity });
    }, parseCadProfile(input?.profile)) }; }
    catch { throw new WebError(422, 'Выберите модель и глубину рассуждения из списка конструктора.'); }
  }

  async function propose<T extends object>(
    owner: string, reply: FastifyReply, project: PlannerProject, prepare: (signal: AbortSignal) => Promise<T>,
  ) {
    if (activeOwners.has(owner) || activeOwners.size >= 2) {
      throw new WebError(429, 'ИИ уже готовит предложение. Повторите запрос после завершения.');
    }
    activeOwners.add(owner);
    try {
      const inferences: PlannerAiInference[] = [];
      const baseRevisionId = project.revision.id;
      const proposal = await whileConnected(reply, async signal => {
        const result = await withProviderReceipts(async receipt => {
          if (receipt.status === 'completed' && receipt.validation === 'command-validated' && receipt.operation) {
            inferences.push({ modelId: receipt.modelId, operation: receipt.operation, durationMs: receipt.durationMs });
          }
        }, () => prepare(signal));
        if (signal.aborted) throw inferenceCancelled();
        assertHead(await store.project(owner, project.id), baseRevisionId);
        if (signal.aborted) throw inferenceCancelled();
        return result;
      });
      return { proposal: { ...proposal, baseRevisionId }, inference: inferences.at(-1), inferences: inferences.length > 1 ? inferences : undefined };
    } catch (error) {
      return assistantFailure(error);
    } finally {
      activeOwners.delete(owner);
    }
  }

  app.post<{ Params: { projectId: string }; Body: ResizeInput }>(
    path + '/:projectId/resize-proposal', { bodyLimit: 8192 }, async (request, reply) => {
      const owner = await requireOwner(request);
      const { project, instruction, invoke } = await savedInput(owner, request.params.projectId, request.body);
      const blockId = stringValue(request.body?.blockId, 'выбранный блок', 128);
      const snapshot = project.revision.snapshot;
      if (snapshot.product) throw new WebError(422,'Изделие редактируется через чат конструктора.');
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
      const { project, instruction, invoke } = await savedInput(owner, request.params.projectId, request.body);
      const snapshot = project.revision.snapshot;
      if (snapshot.product) throw new WebError(422,'Изделие редактируется через чат конструктора.');
      return propose(owner, reply, project, async signal => {
        const answer = await inferPlannerKitchen({ room: snapshot.room, instruction, signal }, invoke);
        if (answer.kind === 'clarify') return answer;
        const layout = solvePlannerKitchen(project.name, snapshot, answer.layout);
        return { kind: 'kitchen' as const, ...layout };
      });
    },
  );

  app.post<{ Params: { projectId: string }; Body: CommandInput }>(
    path + '/:projectId/command-proposal', { bodyLimit: plannerBodyLimit }, async (request, reply): Promise<PlannerAiReply> => {
      const owner = await requireOwner(request);
      const { project, instruction, invoke } = await savedInput(owner, request.params.projectId, request.body, 8000);
      const selection = selectionSchema.safeParse(request.body?.selection ?? {});
      const draft = draftSchema.optional().safeParse(request.body?.draft);
      const renditions = renditionsSchema.safeParse(request.body?.renditions ?? []);
      if (!selection.success || !draft.success || !renditions.success)
        throw new WebError(422, 'Проверьте выбранный объект, план помещения и черновик планировки.');
      const { proposal, inference, inferences } = await propose(owner, reply, project, async signal => {
        const base = project.revision.snapshot;
        if (base.product) {
          const prepared=async<T extends {projection:Awaited<ReturnType<typeof projectPlannerScene>>}>(result:T)=>
            ({...result,projection:await pending.prepareProduct(result.projection,exportB3d,signal)});
          if (draft.data) throw new WebError(422, 'К изделию нельзя подставить черновик помещения.');
          const current=request.body.continuePreview===undefined?undefined:
            pending.get(owner,project.id,id(stringValue(request.body.continuePreview,'предпросмотр',36),'Предпросмотр не найден.'));
          if(current&&(!current.proposal.pendingQuestion||!current.projection.snapshot.product||request.body.reuse!==undefined))
            throw new WebError(422,'Продолжить можно только предпросмотр с нерешённым вопросом.');
          if(current&&current.proposal.baseRevisionId!==project.revision.id)
            throw new WebError(409,'Предпросмотр относится к другой редакции изделия.');
          const ids = new Set([...(base.sourceInputs ?? []).map(item=>item.renditionId), ...renditions.data]);
          if(current?.projection.snapshot.sourceInputs?.some(page=>!ids.has(page.renditionId)))
            throw new WebError(422,'Состав исходных файлов изменился. Отмените старый предпросмотр и отправьте задание заново.');
          const sourceInputs = [];
          const references: ProductReference[] = [];
          let bytes = 0;
          for (const id of ids) {
            signal.throwIfAborted();
            const page = await sources.rendered(owner, project.id, id);
            bytes += page.png.length;
            if (bytes > 32*1024*1024) throw new WebError(413,'После кодирования фото превысят размер запроса модели. Выберите ключевые страницы.');
            references.push({png:page.png,page:page.receipt.page,labels:page.labels.map(label=>label.text)});
            sourceInputs.push(page.receipt);
          }
          let answer;
          if(request.body.reuse!==undefined){
            const parsed=reuseRequest.safeParse(request.body.reuse);
            if(!parsed.success||request.body.useExamples===false) throw new WebError(422,'Выберите узел и укажите его размеры.');
            const item=(await constructionIndex()).find(c=>c.id===parsed.data.card);
            if(!item)throw new WebError(404,'Узел не найден в базе конструкций.');
            answer=reuseConstruction(base.product,item,parsed.data);
            const turn=answer.product.turns.at(-1)!;
            turn.request=instruction+'\n'+turn.request;
          } else {
            let previous=current?.projection.snapshot.product?
              {...current.projection.snapshot.product,turns:base.product.turns}:base.product;
            const observation=previous.spec&&references.length===(base.sourceInputs?.length??0)
              ?previous.observation:await observeProduct({instruction,references,signal},invoke);
            let differences:string[]|undefined;
            let priorReview:VisualReview|undefined;
            let held: {kind:'prepared';projection:Awaited<ReturnType<typeof projectPlannerScene>>;summary:string[]}|undefined;
            const archived=base.appearance?.length?await store.revisionProjection(owner,project.id,project.revision.id):undefined;
            for(let corrections=0;;corrections++){
              let candidate;
              try {
                candidate=await designProduct({instruction,previous,references,signal,differences,observation},invoke);
              } catch(error) {
                signal.throwIfAborted();
                if(!held || !(error instanceof Error && 'code' in error && error.code==='MODEL_INVALID'))throw error;
                const message='Автоматическое исправление отклонено. Показана последняя допустимая конструкция. '+error.message;
                held.projection.snapshot.product?.checks?.review.push(message);
                held.summary.unshift(message);
                if(!priorReview)throw error;
                return prepared({...held,pendingQuestion:reviewQuestion(priorReview)});
              }
              if(candidate.kind==='clarify'){
                if(!held)return candidate;
                held.summary.unshift('Перед применением нужно уточнение. '+candidate.message);
                return prepared({...held,pendingQuestion:candidate});
              }
              const product=candidate.product;
              const projection=await projectPlannerScene(project.name,{...base,product,sourceInputs},archived,candidate.scene);
              const brief=[...base.product.turns.map(turn=>turn.request),instruction].join('\n');
              const review=await reviewProduct({instruction:brief,scene:projection.scene,glb:projection.glb,references,signal,
                separation:product.checks?.separation,profileConflicts:product.checks?.profileConflicts,observation},invoke);
              product.visual={...review,corrections};
              const summary=[...candidate.summary];
              if(review.verdict!=='match'){
                const pending=['Сверьте спорные места с исходником перед применением.',...review.differences];
                if(product.checks) {
                  product.checks.modelStatus='review';
                  product.checks.productionReadiness='incomplete';
                  product.checks.review.push(...pending);
                }
                summary.push(...pending,...review.observations);
              } else summary.push('Визуальная сверка выполнена. Исправлений по контрольным видам '+corrections+'.');
              const reviewed={kind:'prepared' as const,projection:{...projection,snapshot:{...projection.snapshot,product}},summary};
              if(candidate.pendingRepair)return prepared({...reviewed,pendingQuestion:candidate.pendingRepair});
              // Замечания к остальному изделию видны, но не разрешают менять его при правке отделки.
              const scope=base.product.spec&&corrections===0?candidate.finishScope:undefined;
              const action=repairAction(review,priorReview,scope);
              if(action==='preserve'){
                summary.unshift('Применяется только заданный цвет выбранных деталей. Прочие замечания сохранены для отдельной проверки.');
                return prepared(reviewed);
              }
              if(action==='retry'){
                held=reviewed;
                priorReview=review;
                previous={...product,turns:base.product.turns};
                differences=review.differences;
                continue;
              }
              if(action==='clarify'){
                if(scope&&candidate.finishIds?.length)product.pendingFinishIds=candidate.finishIds;
                return prepared({...reviewed,pendingQuestion:reviewQuestion(review)});
              }
              return prepared(reviewed);
            }
          }
          const archived = base.appearance?.length ? await store.revisionProjection(owner,project.id,project.revision.id) : undefined;
          const projection = await projectPlannerScene(project.name,{...base,product:answer.product,sourceInputs},archived,answer.scene);
          return prepared({kind:'prepared' as const,projection,summary:answer.summary});
        }
        if (renditions.data.length > 3) throw new WebError(422,'Выберите по одному плану помещения, схеме мебели и референсу.');
        const archived = await store.revisionProjection(owner, project.id, project.revision.id);
        const snapshot = draft.data ? await readPlannerSnapshot(draft.data.room,
          draft.data.blocks ?? base.blocks, draft.data.catalogItems, base) : base;
        const pages = await Promise.all(renditions.data.map(rendition => sources.rendered(owner, project.id, rendition)));
        if (new Set(pages.map(page => page.receipt.kind)).size !== pages.length)
          throw new WebError(422, 'Выберите по одному плану помещения, схеме мебели и референсу.');
        let edited: ReturnType<typeof applyPlannerCommands>;
        if (pages.length) {
          const result = await composePlannerVision({ name: project.name, snapshot, pages, instruction, selection: selection.data, signal }, invoke);
          if (result.kind === 'clarify') return result;
          edited = result.edit;
        } else {
          const scene = draft.data ? buildPlannerScene(project.name, snapshot) : archived.scene;
          const kitchen = kitchenOnly(instruction) && plannerWallGraphMatchesRectangle(snapshot.room) &&
            !Object.values(selection.data).some(Boolean);
          const answer = kitchen ? await inferPlannerKitchen({ room: snapshot.room, instruction, signal }, invoke).then(reply =>
            reply.kind === 'clarify' ? reply : { kind: 'commands' as const, commands: [{ op: 'kitchen' as const, intent: reply.layout }] }) :
            await inferPlannerCommands({ snapshot, scene, instruction, selection: selection.data,
              decorations: decorCandidates(instruction), signal }, invoke);
          if (answer.kind === 'clarify') return answer;
          edited = applyPlannerCommands(project.name, snapshot, answer.commands, selection.data);
        }
        const projection = await projectPlannerScene(project.name, edited.snapshot, archived, edited.scene, edited.appearanceChanges);
        return { kind: 'prepared' as const, projection, summary: edited.summary };
      });
      const matches=project.revision.snapshot.product && request.body.useExamples!==false && !request.body.reuse
        ? await suggestions(instruction+' '+(proposal.kind==='clarify'?proposal.message:proposal.summary[0])) : undefined;
      if (proposal.kind === 'clarify') return { ...proposal, inference, inferences, matches };
      if (reply.raw.destroyed && !reply.raw.writableFinished) throw new WebError(499, 'Запрос к ИИ отменён.');
      return { ...pending.remember(owner, project.id, proposal.baseRevisionId, proposal.projection, proposal.summary,
        'pendingQuestion' in proposal?plannerClarification.parse(proposal.pendingQuestion):undefined), inference, inferences, matches };
    },
  );

  type ProposalParams = { projectId: string; proposalId: string };
  async function proposalAddress(request: FastifyRequest<{ Params: ProposalParams }>) {
    return { owner: await requireOwner(request), projectId: id(request.params.projectId, 'Проект не найден.'),
      proposalId: id(request.params.proposalId, 'Предложение не найдено.') };
  }

  app.get<{ Params: ProposalParams & { asset: string } }>(path + '/:projectId/proposals/:proposalId/:asset', async (request, reply) => {
    const { owner, projectId, proposalId } = await proposalAddress(request);
    const { projection } = pending.get(owner, projectId, proposalId);
    if (request.params.asset === 'scene') return reply.send(projection.scene);
    if (request.params.asset === 'glb') return reply.type('model/gltf-binary').send(projection.glb);
    throw new WebError(404, 'Файл предпросмотра не найден.');
  });

  app.post<{ Params: ProposalParams }>(path + '/:projectId/proposals/:proposalId/apply', { bodyLimit: 1024 }, async (request, reply) => {
    const { owner, projectId, proposalId } = await proposalAddress(request);
    const project = await pending.apply(store, owner, projectId, proposalId, requestKey(request));
    return reply.code(201).send({ project });
  });

  app.delete<{ Params: ProposalParams }>(path + '/:projectId/proposals/:proposalId', async (request, reply) => {
    const { owner, projectId, proposalId } = await proposalAddress(request);
    pending.discard(owner, projectId, proposalId);
    return reply.code(204).send();
  });
}
