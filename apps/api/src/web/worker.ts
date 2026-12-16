import { cadSchemaDiagnostic, checkpointKey, isPhotoScaleClarification, isPureEstimateApproval, kitchenRevisionEvidence, planLocalRevisionEdit, requestedKitchenEvidenceRevision,
  reviewedCaseworkInput, verifyCompoundFiles, webSpecSchema, withProviderReceipts, withTurnCheckpoints } from '@bazis/web-model';
import type {ArtifactReview, ProviderCallReceipt, WebTurnInput, WebTurnResult, WebStage} from '@bazis/web-model';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ActivityFeed } from './activity.js';
import { verifyReleaseOriginal } from './release-original-proof.js';
import type { WebStore } from './storage.js';
import { LEGACY_GLM_MODEL } from './types.js';
import type { Estimate, Job, Outcome, ReviewAttachment, WebActivity, WebRuntime, WebSpec, WorkLane } from './types.js';

const SAFE_ERROR_CODES = new Set([
  'NEEDS_CONFIGURATION', 'PROVIDER_AUTH', 'PROVIDER_RATE_LIMIT', 'PROVIDER_UNAVAILABLE',
  'PROVIDER_TIMEOUT', 'PROVIDER_ERROR', 'PROVIDER_OUTPUT_LIMIT', 'PROVIDER_CONTEXT_LIMIT', 'MODEL_INVALID', 'MODEL_UNAVAILABLE', 'MATERIAL_INVALID',
  'PROVIDER_MODEL_MISMATCH', 'RECEIPT_UNAVAILABLE', 'RELEASE_VERIFICATION_FAILED',
]);

function safeError(error: unknown, fallback: string): string {
  if (error instanceof Error && 'code' in error && SAFE_ERROR_CODES.has(String(error.code))) {
    if(error.code==='PROVIDER_OUTPUT_LIMIT' && 'limit' in error && error.limit && typeof error.limit==='object' && 'stage' in error.limit){
      const stages:Record<string,string>={reference:'при чтении референсов',detail:'при уточнении детали',planning:'при построении узла',review:'при сверке геометрии'};
      const where=stages[String(error.limit.stage)];
      if(where)return 'Ответ модели достиг предельной длины '+where+'. Попробуйте повторить незавершённый запрос.';
    }
    return error.message;
  }
  return fallback;
}

function referenceIntegrityError() {
  return Object.assign(new Error('Исходники сохранённого предложения изменились. Подготовьте новую карточку по проверенным изображениям.'),
    { code:'MODEL_INVALID' });
}

export function createWebWorker(store: WebStore, runtime: WebRuntime, activity: ActivityFeed) {
  const running = { model: new Set<Promise<void>>(), local: new Set<Promise<void>>() };
  let timer: NodeJS.Timeout | undefined;

  async function processJob(job: Job, notify: (item: WebActivity) => void, imageDirectory?: string): Promise<Outcome | 'defer'> {
    let stage: WebStage = 'context';
    const completed = new Set<WebStage>();
    const emit = (item: WebActivity) => {
      stage = item.stage;
      notify(item);
    };
    const failure = (error: unknown, fallback: string, defaultCode: string): Outcome => {
      const cause = error instanceof Error && 'code' in error ? String(error.code) : defaultCode;
      const code = SAFE_ERROR_CODES.has(cause) ? cause : defaultCode;
      const schema = cadSchemaDiagnostic(error);
      const evidence = schema ? undefined : error as {cadOperation?:string;observationIssue?:string;observationField?:string}|null|undefined;
      const issue = schema?.issue ?? evidence?.observationIssue;
      const field = schema?.field ?? evidence?.observationField;
      return {status: 'failed', error: schema ? schema.text ?? fallback : safeError(error, fallback), failure: {
        code, stage, retryable: !['PROVIDER_AUTH','PROVIDER_RATE_LIMIT','NEEDS_CONFIGURATION'].includes(code),
        completedStages: [...completed],
        ...(evidence?.cadOperation && /^[a-z][a-z0-9_]{0,63}$/u.test(evidence.cadOperation) && {operation:evidence.cadOperation}),
        ...(issue && /^[a-z-]{1,32}$/u.test(issue) && {issue}),
        ...(field && /^[a-zA-Z0-9_.]{1,150}$/u.test(field) && {field}),
      }};
    };
    if (job.attempts > 3) {
      return { status: 'failed', error: 'Обработка несколько раз прервалась. Повторите запрос.' };
    }
    const request = job.request;
    const releaseVerification = request.kind==='chat' ? request.releaseVerification : undefined;
    let releaseImages: readonly ReviewAttachment[] = [];
    let spec: WebSpec;
    let text: string;
    let savedEstimate: Estimate | undefined;
    let execution: Extract<Outcome, { status: 'ready' }>['execution'];
    let caseworkSource: Extract<Outcome, { status: 'ready' }>['caseworkSource'];
    let compoundSource: Extract<Outcome, { status: 'ready' }>['compoundSource'];
    let referenceSourceIds: string[] | undefined;
    let compoundPixels: Buffer | undefined;
    let dimensionParentId: string | undefined;
    let reviewArtifact: ((product:Awaited<ReturnType<WebRuntime['compile']>>, wasRepaired:boolean) =>
      Promise<Awaited<ReturnType<NonNullable<WebRuntime['reviewArtifact']>>>>) | undefined;
    let artifactReview:ArtifactReview|undefined;
    let checkpointVerified: (() => Promise<void>) | undefined;
    if (request.kind === 'demo') {
      emit({ stage: 'context', title: 'Загружаю демонстрационную конструкцию' });
      try {
        spec = request.spec ?? runtime.demo();
      } catch (error) {
        return { status: 'failed', error: safeError(error, 'Не удалось подготовить демонстрационную конструкцию.') };
      }
      text = 'Собрал демонстрационную редакцию. Проверьте конструкцию в проекциях или скачайте B3D.';
    } else if (request.kind === 'rebuild') {
      emit({ stage: 'context', title: 'Загружаю исходную редакцию и её смету' });
      const source = await store.rebuildSource(job.project_id, request.baseRevisionId);
      if (!source) return { status: 'failed', error: 'Исходная редакция не найдена.' };
      spec = source.spec;
      savedEstimate = source.estimate;
      referenceSourceIds = (await store.currentReferenceSource(job))?.sourceIds;
      text = 'Артефакты редакции пересобраны.';
    } else {
      emit({ stage: 'context', title: 'Загружаю проект', updateKey: 'worker-context' });
      if (request.kind === 'material') {
        const source = await store.rebuildSource(job.project_id, request.baseRevisionId);
        if (!source) return { status: 'failed', error: 'Исходная редакция не найдена.' };
        referenceSourceIds = (await store.currentReferenceSource(job))?.sourceIds;
        try {
          emit({ stage: 'validation', title: 'Проверяю замену материала' });
          spec = await runtime.changeMaterial(source.spec, request.fromId, request.toId, source.scene);
        } catch (error) {
          return { status: 'failed', error: safeError(error, 'Не удалось применить выбранный материал к этой редакции.') };
        }
        text = 'Заменил материал и пересчитал расход.';
      } else if (request.kind === 'appearance') {
        const source = await store.rebuildSource(job.project_id, request.baseRevisionId);
        if (!source) return { status: 'failed', error: 'Исходная редакция не найдена.' };
        referenceSourceIds = (await store.currentReferenceSource(job))?.sourceIds;
        try {
          emit({ stage: 'validation', title: 'Проверяю материал выбранных деталей' });
          const outcome = runtime.applyPartDecor(source.spec, { partIds: request.partIds, decorId: request.decorId });
          spec = outcome.spec;
          text = outcome.text;
        } catch (error) {
          return { status: 'failed', error: safeError(error, 'Не удалось применить выбранный декор к этой редакции.') };
        }
      } else {
        const decision = request.dimensionReview;
        const localEdit = releaseVerification === undefined && request.localEdit;
        const localReview = decision?.action === 'confirm' || decision?.action === 'revise' && request.localDimensionReview;
        if (decision?.action === 'decline') return { status: 'clarify', text: 'Напишите поправку к размерам или приложите новый эскиз.', execution: 'local-parameters' };
        const [review, history, base, storedCheckpoints] = await Promise.all([
          store.dimensionReviewContext(job),
          store.history(job),
          store.currentRevision(job),
          store.checkpoints(job),
        ]);
        const checkpointPrefix = releaseVerification===undefined ? undefined :
          `release-original:${request.retryGeneration}:${releaseVerification}:`;
        const checkpoints = checkpointPrefix === undefined ? storedCheckpoints : {
          values: new Map([...storedCheckpoints.values].flatMap(([key,value])=>key.startsWith(checkpointPrefix) ?
            [[key.slice(checkpointPrefix.length),value] as const] : [])),
          save: (key:string,value:unknown)=>storedCheckpoints.save(checkpointPrefix+key,value),
        };
        const sessionId = checkpointPrefix === undefined ? job.project_id : `${job.id}-${request.retryGeneration}`;
        const current = base?.spec ?? null;
        const [pending, construction, original] = !decision && base ? await Promise.all([
          store.pendingEdit(job, base.id), store.currentCaseworkSource(job), store.currentReferenceSource(job),
        ]) : [undefined, undefined, undefined];
        const savedSource = original ?? (construction?.sourceIds.length ? construction : undefined);
        const images=imageDirectory?await store.images(job,imageDirectory,review,savedSource):[];
        const useSavedScale = releaseVerification === undefined && !current && (decision?.action === 'prepare' ||
          !decision && (isPhotoScaleClarification(request.text) || isPureEstimateApproval(request.text)));
        const previousCompoundReading = useSavedScale ? await store.previousCompoundReading(job, images) : undefined;
        if (releaseVerification!==undefined) releaseImages=images;
        const requestedRevision = decision ? undefined : requestedKitchenEvidenceRevision(request.text, history);
        const reference = requestedRevision === undefined ? null : await store.publishedReference(job, requestedRevision);
        if (requestedRevision !== undefined && !reference) {
          return { status: 'clarify', text: 'Укажите номер предыдущей опубликованной редакции этого проекта. Редакция ' +
            requestedRevision + ' недоступна для сравнения.' };
        }
        emit({
          stage: 'context', title: 'Проект и контекст загружены', updateKey: 'worker-context',
          ...(images.length ? { detail: `${images.length} фото для проверки` } : {}),
        });
        try {
          completed.add('context');
          emit({ stage: 'planning', title: previousCompoundReading ? 'Использую сохранённую разметку исходного фото' :
            localEdit || localReview ? 'Проверяю параметры сохранённой конструкции' : 'Передаю задачу планировщику' });
          const textForPlanner = decision?.action === 'prepare' ? review!.brief : request.text;
          let providerCalled = false;
          const recordReceipt = (receipt: ProviderCallReceipt) => {
            if (localEdit || localReview || previousCompoundReading) throw new Error('Этот ход выполняется по сохранённой конструкции.');
            providerCalled = true;
            if (receipt.status === 'completed' && receipt.stage) completed.add(receipt.stage);
            return store.writeProviderReceipt(job, receipt);
          };
          const invoke = (resume: boolean) => withTurnCheckpoints(checkpoints, () => withProviderReceipts(recordReceipt, () => {
            const input: WebTurnInput = {
              text: textForPlanner, current, images, history, sessionId,
              previousScene: base?.scene, revisionId: base?.id, pendingEdit: pending, previousCompoundReading,
              ...(base && !decision && { revisionRetryGeneration: request.retryGeneration ?? 0 }),
              ...(savedSource && { revisionSources: true }),
              ...(original?.compound && {revisionCompound:original.compound.plan}),
              ...(construction && {caseworkSource:construction.input}),
              modelId: request.modelId ?? LEGACY_GLM_MODEL.id,
              ...(decision && { dimensionReview: { action: decision.action, draft: review?.draft } }),
              ...(resume && { resume: true }),
              ...(reference && {
                referenceSpec: reference.spec,
                referenceEvidence: kitchenRevisionEvidence(reference.spec, reference.scene, {
                  number: reference.number, publishedAt: reference.created_at.toISOString(),
                }),
              }),
              onActivity: (item) => emit({
                ...item,
                updateKey: item.updateKey ? `model-${item.updateKey}` : undefined,
              }),
            };
            return localEdit ? planLocalRevisionEdit(input) : runtime.plan(input);
          }));
          const planKey = checkpointKey('verified-construction-v2', process.env.PERO_CAD_RELEASE_IMAGE, base?.id,
            request.modelId, textForPlanner, decision, images.map(image => image.contentHash));
          const prepared = checkpoints.values.get(planKey) as
            (Extract<WebTurnResult,{kind:'propose'}> & {review?:ArtifactReview; reviewBinding?:string}) | undefined;
          let plan: WebTurnResult | undefined;
          const resuming = job.attempts > 1 || (releaseVerification===undefined && !!request.retryGeneration);
          if (resuming && prepared?.kind === 'propose' && webSpecSchema.safeParse(prepared.spec).success) {
            emit({stage:'validation', title:'Восстановил проверенную конструкцию, продолжаю сборку'});
            plan = prepared;
            artifactReview=prepared.review;
          } else {
            try {
              plan = await invoke(resuming);
            } catch (error) {
              const code = error instanceof Error && 'code' in error ? error.code : undefined;
              if (base && !decision) throw error;
              if (!(code === 'PROVIDER_INTERRUPTED' || (checkpoints.values.size &&
                (code === 'PROVIDER_TIMEOUT' || code === 'PROVIDER_UNAVAILABLE')))) throw error;
              emit({stage, title:'Связь прервалась. Продолжаю с последнего проверенного этапа'});
              plan = await invoke(true);
            }
          }
          if (!plan) {
            if (localEdit === 'candidate') return 'defer';
            return {status:'clarify',execution:'local-parameters',text:'Уточните деталь и её параметр в текущей редакции.'};
          }
          execution = localEdit || decision && !providerCalled ? 'local-parameters' : plan.execution;
          const planImages = plan.newProduct && images.some(image => image.source === 'current')
            ? images.filter(image => image.source === 'current') : images;
          if (releaseVerification!==undefined && plan.kind!=='propose')
            return failure(undefined, 'Редакция не сохранена. Для независимой проверки нужна собранная модель.',
              'RELEASE_VERIFICATION_FAILED');
          if (plan.kind === 'clarify') {
            const sourceIds = planImages.length ? planImages.map(image => image.attachmentId) : review?.sourceIds ?? [];
            const hashes = planImages.length ? planImages.map(image => image.contentHash) : review?.draft?.sourceHashes;
            const reference = plan.clarificationReference;
            const attachmentId = reference && planImages[reference.image - 1]?.attachmentId;
            return { status: 'clarify', text: plan.text, execution,
              pendingEdit:plan.pendingEdit, pendingEditBase:plan.pendingEdit ? base?.id : undefined,
              dimensionPrompt:plan.dimensionPrompt, questions: plan.questions,
              clarificationReference: reference && attachmentId ? {
                attachmentId, label: reference.label, bounds: reference.bounds, imageSize: reference.imageSize,
              } : undefined,
              ...(plan.dimensionReview && { dimensionReview: { draft: { ...plan.dimensionReview,
                sourceHashes: hashes?.length === sourceIds.length ? hashes : undefined }, brief: review?.brief ?? textForPlanner, sourceIds } }),
            };
          }
          if (decision && decision.action !== 'confirm') return { status: 'clarify', execution,
            text: plan.kind === 'answer' ? plan.text : 'Подтвердите согласованную версию размеров перед сборкой изделия.' };
          if (plan.kind === 'answer') return { status: 'ready', text: plan.text, execution };
          if (plan.kind !== 'propose') throw new Error('Нет спецификации изделия.');
          spec = plan.spec;
          text = plan.text;
          referenceSourceIds = decision?.action === 'confirm' ? review?.sourceIds :
            plan.newProduct ? planImages.map(image => image.attachmentId) :
              savedSource?.sourceIds ?? planImages.map(image => image.attachmentId);
          const builtPlan=plan;
          if (builtPlan.compoundPlan) {
            const plan = builtPlan.compoundPlan;
            const savedPlan = !builtPlan.newProduct && original?.compound;
            const keepsOriginal = savedPlan && plan.sourceHash === savedPlan.plan.sourceHash && plan.evidence.image === savedPlan.plan.evidence.image;
            const sourceIds = decision?.action === 'confirm' ? review?.sourceIds :
              keepsOriginal ? savedPlan.sourceIds : planImages.map(image => image.attachmentId);
            const number = plan.evidence.image;
            if (!sourceIds?.[number - 1] || new Set(sourceIds).size !== sourceIds.length) throw referenceIntegrityError();
            if (decision?.action === 'confirm') {
              const saved = review?.draft?.sourceHashes?.[number - 1];
              if (saved !== plan.sourceHash) throw referenceIntegrityError();
              compoundPixels = (await store.confirmedPixels(job, sourceIds, [number])).get(number);
            } else if (keepsOriginal) {
              const pixels = (await store.confirmedPixels(job, sourceIds, [number])).get(number);
              if (!pixels || createHash('sha256').update(pixels).digest('hex') !== plan.sourceHash) throw referenceIntegrityError();
              compoundPixels = pixels;
            } else {
              const image = planImages[number - 1];
              if (image?.contentHash !== plan.sourceHash) throw referenceIntegrityError();
              compoundPixels = Buffer.from(image.data, 'base64');
            }
            if (!compoundPixels) throw referenceIntegrityError();
            compoundSource = { plan, sourceIds };
          }
          const inspect=runtime.reviewArtifact;
          const approvedDraft = inspect && decision?.action==='confirm' && review?.sourceIds.length &&
            review.draft?.snapshot.kind==='casework' ? review.draft : undefined;
          const source = approvedDraft ? reviewedCaseworkInput(approvedDraft) : builtPlan.caseworkSource;
          const handleEvidence = approvedDraft?.snapshot.kind === 'casework' ? approvedDraft.snapshot.measuredHandle?.resolution : undefined;
          const selected = source ? [source.layout.visualImage,...(source.views??[]).flatMap(view=>view.image?[view.image]:[]),
            ...(handleEvidence?.method === 'closeup' ? [handleEvidence.image] : [])] : [];
          let approvedPixels: ReadonlyMap<number,Buffer> | undefined;
          let reviewBinding: string | undefined;
          if (approvedDraft && review) {
            const { sourceIds } = review, expected = approvedDraft.sourceHashes;
            if (new Set(sourceIds).size !== sourceIds.length || expected !== undefined &&
                (!Array.isArray(expected) || expected.length !== sourceIds.length ||
                  expected.some(hash=>typeof hash!=='string'||!(/^[0-9a-f]{64}$/u.test(hash)))))
              throw referenceIntegrityError();
            approvedPixels = await store.confirmedPixels(job, sourceIds, selected);
            const actual = [...approvedPixels].sort(([a],[b])=>a-b).map(([number,bytes])=>{
              const hash=createHash('sha256').update(bytes).digest('hex');
              if (expected && expected[number-1]!==hash) throw referenceIntegrityError();
              return [number,hash] as const;
            });
            reviewBinding = checkpointKey('approved-casework-reference-v1',decision,sourceIds,actual);
            if (prepared?.reviewBinding!==undefined && prepared.reviewBinding!==reviewBinding) throw referenceIntegrityError();
            if (prepared?.reviewBinding !== reviewBinding) artifactReview=undefined;
          }
          checkpointVerified=()=>checkpoints.save(planKey,{kind:'propose',spec,text,execution:builtPlan.execution,
            caseworkSource:builtPlan.caseworkSource,compoundPlan:builtPlan.compoundPlan,kitchenPhotoEvidence:builtPlan.kitchenPhotoEvidence,
            preservedEnvelope:builtPlan.preservedEnvelope,newProduct:builtPlan.newProduct,review:artifactReview,reviewBinding});
          if (inspect && !builtPlan.compoundPlan && !artifactReview && (!base || builtPlan.newProduct || approvedDraft) && (planImages.length || review?.sourceIds.length)) {
            reviewArtifact=async (product,wasRepaired)=>{
              const sourcePixels=approvedPixels??(!images.length && source && review ?
                await store.confirmedPixels(job,review.sourceIds,selected) : undefined);
              return withTurnCheckpoints(checkpoints,()=>withProviderReceipts(recordReceipt,()=>
                inspect({text:review?.brief??textForPlanner,current:null,history,images:planImages,
                  modelId:request.modelId,sessionId,onActivity:emit},{...builtPlan,spec,caseworkSource:source},product.scene,product.glb,{
                  approved:decision?.action==='confirm'||wasRepaired,alreadyReviewed:completed.has('review'),sourcePixels,approvedDraft,
                })));
            };
          }
          if(plan.caseworkSource){
            caseworkSource={input:plan.caseworkSource,sourceIds:planImages.length?planImages.map(image=>image.attachmentId):construction?.sourceIds??[]};
            if(construction&&plan.preservedEnvelope)dimensionParentId=construction.revisionId;
          }
        } catch (error) {
          return failure(error, 'Построение остановилось при разборе задания. Исходные данные сохранены.', 'PLANNING_FAILED');
        }
      }
    }
    let compiled;
    try {
      emit({
        stage: 'compile', updateKey: 'worker-compile',
        title: request.kind === 'rebuild' ? 'Пересобираю детали и 3D-модель' : 'Собираю детали, смету и 3D-модель',
      });
      const usePublishedRates = request.kind === 'chat' || request.kind === 'material';
      compiled = await runtime.compile(spec, usePublishedRates);
      if (compiled.glb.subarray(0, 4).toString('ascii') !== 'glTF') throw new Error('Некорректный GLB.');
      if(reviewArtifact){
        emit({stage:'review',title:'Сверяю готовую геометрию с исходным видом'});
        const checked=await reviewArtifact(compiled,false);
        artifactReview=checked.review;
        if(checked.proposal.spec!==spec){
          spec=checked.proposal.spec;text=checked.proposal.text;
          compiled=await runtime.compile(spec,usePublishedRates);
          const second=await reviewArtifact(compiled,true);
          if(second.review.method==='pixel-projection')artifactReview=second.review;
        }
        completed.add('review');
      }
      completed.add('compile');
      if (releaseVerification===undefined) await checkpointVerified?.();
      emit({
        stage: 'compile', title: 'Детали и 3D-модель готовы', updateKey: 'worker-compile',
        detail: `Количество деталей — ${compiled.estimate.partCount}`,
      });
    } catch (error) {
      return failure(error, 'Не удалось собрать 3D из сохранённой конструкции.', 'COMPILE_FAILED');
    }
    let b3d:Buffer;
    try {
      emit({ stage: 'export', title: 'Собираю нативный файл БАЗИСа' });
      b3d = await runtime.exportB3d(compiled.scene);
      emit({ stage: 'export', title: 'Файл БАЗИСа прочитан и проверен' });
    } catch {
      console.error('Сбой экспорта B3D:', job.id);
      return failure(undefined, 'Не удалось собрать файл БАЗИСа для этой редакции.', 'EXPORT_FAILED');
    }
    if (compoundSource && compoundPixels) {
      completed.add('export');
      emit({ stage:'review', title:'Сверяю узлы, опоры и размеры в готовых B3D и GLB' });
      try {
        artifactReview = verifyCompoundFiles(compoundSource.plan, { ...compiled, b3d }, compoundPixels);
        completed.add('review');
      } catch (error) {
        return failure(error, 'В готовой выгрузке не удалось подтвердить все узлы составного изделия.', 'MODEL_INVALID');
      }
    }
    if (request.kind==='chat' && releaseVerification!==undefined) {
      completed.add('export');
      emit({stage:'review',title:'Проверяю готовую редакцию по исходному заданию'});
      try {
        if (!await store.hasReleaseGlmReceipt(job)) return failure(undefined,
          'Редакция не сохранена. Для этой попытки нет подтверждённой обработки исходного задания моделью GLM.',
          'RELEASE_VERIFICATION_FAILED');
        await verifyReleaseOriginal({...job,request},releaseVerification,{...compiled,b3d},releaseImages);
      } catch (error) {
        return failure(error,'Редакция не сохранена. Не удалось выполнить независимую проверку.',
          'RELEASE_VERIFICATION_FAILED');
      }
      emit({stage:'review',title:'Исходное задание и готовая редакция сверены'});
    }
    return { status: 'ready', text, execution, caseworkSource, compoundSource, referenceSourceIds, dimensionParentId, artifactReview,
      artifact: { spec, ...compiled, estimate: savedEstimate ?? compiled.estimate, b3d } };
  }

  async function drain(lane: WorkLane) {
    while (timer) {
      const job = await store.claim(lane);
      if (!job) return;
      activity.claim(job);
      const emit = (item: WebActivity) => activity.publish(job, item);
      // Сбой PostgreSQL оставляет задание доступным после истечения аренды.
      // Сбой планировщика или экспортёра сохраняется как результат этого хода.
      let renewing = false;
      const heartbeat = setInterval(async () => {
        if (renewing) return;
        renewing = true;
        try {
          const until = await store.renew(job);
          if (until) activity.renew(job, until);
          else activity.release(job);
        } catch {
          console.error('Не удалось продлить резервирование задания сайта.');
        } finally {
          renewing = false;
        }
      }, 35_000).unref();
      let imageDirectory: string | undefined;
      try {
        if (job.request.kind === 'chat' && job.request.referenceMode !== 'text-only' &&
            (!job.request.localDimensionReview || job.request.localMeasuredHandleImage) &&
            job.request.dimensionReview?.action !== 'confirm' && (!job.request.localEdit || job.request.releaseVerification))
          imageDirectory = await mkdtemp(join(tmpdir(), 'pero-cad-references-'));
        const result = await processJob(job, emit, imageDirectory);
        if (result === 'defer') {
          if (await store.deferLocalEdit(job)) wake();
          continue;
        }
        emit({
          stage: 'save',
          title: result.status === 'ready' && result.artifact ? 'Сохраняю редакцию' : 'Сохраняю результат',
        });
        if (await store.finish(job, result)) {
          activity.finish({ turnId: job.id, projectId: job.project_id, startedAt: job.created_at.toISOString() });
        }
      } finally {
        clearInterval(heartbeat);
        activity.release(job);
        if (imageDirectory) await rm(imageDirectory, { recursive: true, force: true });
      }
    }
  }

  function wake() {
    if (!timer) return;
    for (const [lane, capacity] of [['model', 2], ['local', 1]] as const) {
      const active = running[lane];
      while (active.size < capacity) {
        const work = drain(lane)
          .catch(() => console.error('Сайт: обработка очереди прервана, задача будет доступна по истечении аренды.'))
          .finally(() => active.delete(work));
        active.add(work);
      }
    }
  }

  return {
    wake,
    start() {
      timer = setInterval(wake, 750).unref();
      wake();
    },
    async stop() {
      clearInterval(timer);
      timer = undefined;
      await Promise.all([...running.model, ...running.local]);
    },
  };
}
