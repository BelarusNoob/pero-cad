import { kitchenRevisionEvidence, needsCaseworkSource, requestedKitchenEvidenceRevision, withProviderReceipts } from '@bazis/web-model';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ActivityFeed } from './activity.js';
import type { WebStore } from './storage.js';
import { LEGACY_GLM_MODEL } from './types.js';
import type { Estimate, Job, Outcome, WebActivity, WebRuntime, WebSpec } from './types.js';

const SAFE_ERROR_CODES = new Set([
  'NEEDS_CONFIGURATION', 'PROVIDER_AUTH', 'PROVIDER_RATE_LIMIT', 'PROVIDER_UNAVAILABLE',
  'PROVIDER_TIMEOUT', 'PROVIDER_ERROR', 'PROVIDER_OUTPUT_LIMIT', 'PROVIDER_CONTEXT_LIMIT', 'MODEL_INVALID', 'MODEL_UNAVAILABLE', 'MATERIAL_INVALID',
  'PROVIDER_MODEL_MISMATCH', 'RECEIPT_UNAVAILABLE',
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

export function createWebWorker(store: WebStore, runtime: WebRuntime, activity: ActivityFeed) {
  const running = new Set<Promise<void>>();
  let timer: NodeJS.Timeout | undefined;

  async function processJob(job: Job, emit: (item: WebActivity) => void, imageDirectory?: string): Promise<Outcome> {
    if (job.attempts > 3) {
      return { status: 'failed', error: 'Обработка несколько раз прервалась. Повторите запрос.' };
    }
    const request = job.request;
    let spec: WebSpec;
    let text: string;
    let savedEstimate: Estimate | undefined;
    let execution: Extract<Outcome, { status: 'ready' }>['execution'];
    let caseworkSource: Extract<Outcome, { status: 'ready' }>['caseworkSource'];
    let dimensionParentId: string | undefined;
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
      text = 'Артефакты редакции пересобраны.';
    } else {
      emit({ stage: 'context', title: 'Загружаю проект', updateKey: 'worker-context' });
      if (request.kind === 'material') {
        const source = await store.rebuildSource(job.project_id, request.baseRevisionId);
        if (!source) return { status: 'failed', error: 'Исходная редакция не найдена.' };
        try {
          emit({ stage: 'validation', title: 'Проверяю замену материала' });
          spec = await runtime.changeMaterial(source.spec, request.fromId, request.toId, source.scene);
        } catch (error) {
          return { status: 'failed', error: safeError(error, 'Не удалось применить выбранный материал к этой редакции.') };
        }
        text = 'Заменил материал и пересчитал расход.';
      } else {
        const decision = request.dimensionReview;
        if (decision?.action === 'decline') return { status: 'clarify', text: 'Напишите поправку к размерам или приложите новый эскиз.', execution: 'local-parameters' };
        const review = await store.dimensionReviewContext(job);
        const construction = !decision && needsCaseworkSource(request.text) ? await store.currentCaseworkSource(job) : undefined;
        const [images, history, current] = await Promise.all([
          imageDirectory ? store.images(job, imageDirectory, review, construction) : [],
          store.history(job),
          store.currentSpec(job),
        ]);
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
          emit({ stage: 'planning', title: 'Передаю задачу планировщику' });
          const textForPlanner = decision?.action === 'prepare' ? review!.brief : request.text;
          let providerCalled = false;
          const plan = await withProviderReceipts(receipt => {
            if (decision?.action === 'confirm' || decision?.action === 'revise' && request.localDimensionReview)
              throw new Error('Этот ход выполняется по сохранённой версии размеров.');
            providerCalled = true;
            return store.writeProviderReceipt(job, receipt);
          }, () => runtime.plan({
            text: textForPlanner, current, images, history, sessionId: job.project_id,
            ...(construction && {caseworkSource:construction.input}),
            modelId: request.modelId ?? LEGACY_GLM_MODEL.id,
            ...(decision && { dimensionReview: { action: decision.action, draft: review?.draft } }),
            ...(request.retryGeneration && { resume: true }),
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
          }));
          execution = decision && !providerCalled ? 'local-parameters' : plan.execution;
          if (plan.kind === 'clarify') return { status: 'clarify', text: plan.text, execution,
            ...(plan.dimensionReview && { dimensionReview: { draft: plan.dimensionReview, brief: review?.brief ?? textForPlanner,
              sourceIds: images.length ? images.map(image => image.attachmentId) : review?.sourceIds ?? [] } }),
          };
          if (decision && decision.action !== 'confirm') return { status: 'clarify', execution,
            text: plan.kind === 'answer' ? plan.text : 'Подтвердите согласованную версию размеров перед сборкой изделия.' };
          if (plan.kind === 'answer') return { status: 'ready', text: plan.text, execution };
          if (plan.kind !== 'propose') throw new Error('Нет спецификации изделия.');
          spec = plan.spec;
          text = plan.text;
          if(plan.caseworkSource){
            caseworkSource={input:plan.caseworkSource,sourceIds:images.length?images.map(image=>image.attachmentId):construction?.sourceIds??[]};
            if(construction&&plan.preservedEnvelope)dimensionParentId=construction.revisionId;
          }
        } catch (error) {
          return { status: 'failed', error: safeError(error, 'Не удалось получить ответ планировщика мебели.') };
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
      emit({
        stage: 'compile', title: 'Детали и 3D-модель готовы', updateKey: 'worker-compile',
        detail: `Количество деталей — ${compiled.estimate.partCount}`,
      });
    } catch (error) {
      return { status: 'failed', error: safeError(error, 'Спецификация изделия не прошла проверку сборки.') };
    }
    try {
      emit({ stage: 'export', title: 'Собираю нативный файл БАЗИСа' });
      const b3d = await runtime.exportB3d(compiled.scene);
      emit({ stage: 'export', title: 'Файл БАЗИСа прочитан и проверен' });
      return { status: 'ready', text, execution, caseworkSource, dimensionParentId,
        artifact: { spec, ...compiled, estimate: savedEstimate ?? compiled.estimate, b3d } };
    } catch {
      console.error('Сбой экспорта B3D:', job.id);
      return { status: 'failed', error: 'Не удалось собрать файл БАЗИСа для этой редакции.' };
    }
  }

  async function drain() {
    while (timer) {
      const job = await store.claim();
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
        if (job.request.kind === 'chat' && job.request.referenceMode !== 'text-only' && !job.request.localDimensionReview &&
            job.request.dimensionReview?.action !== 'confirm')
          imageDirectory = await mkdtemp(join(tmpdir(), 'pero-cad-references-'));
        const result = await processJob(job, emit, imageDirectory);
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
    for (let lane = running.size; lane < 2; lane++) {
      const work = drain()
        .catch(() => console.error('Сайт: обработка очереди прервана, задача будет доступна по истечении аренды.'))
        .finally(() => running.delete(work));
      running.add(work);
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
      await Promise.all(running);
    },
  };
}
