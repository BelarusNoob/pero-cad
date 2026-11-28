import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { declaredSchemaPath } from './cad-schema-diagnostic.js';
import { verifyCompoundAssemblyGeometry } from './compound-geometry.js';
import { applyCompoundRevision, compoundRevisionOperationSchema } from './compound-revision-edit.js';
import { describeEdits, editExisting, editObjectsSchema, editObjectsToolSchema } from './edit-plan.js';
import { scopeObjectEdits } from './edit-scope.js';
import { createStepContext, furnitureTool, readStep } from './model-steps.js';
import type { WebTurnInput, WebTurnResult } from './planner.js';
import { compileScene } from './scene.js';
import { semanticRevisionContent } from './semantic-revision-context.js';
import { modelError, webSpecSchema, type Scene, type WebSpec } from './spec.js';
import { checkpointKey, hasTurnCheckpoints, readTurnCheckpoint, saveTurnCheckpoint } from './validated-step-cache.js';

const editOperation = editObjectsSchema.shape.operations.element;
const requestNumber = z.number().int().min(1).max(999);
const scope = z.object({
  number: requestNumber,
  targets: z.array(editOperation.shape.target).min(1).max(64).describe('Именно изменяемые цели пункта; опора, ориентир и сохраняемые детали сюда не входят.'),
  actions: z.array(editOperation.shape.action).min(1).max(12),
  parameters: z.array(z.string().min(1).max(80)).min(1).max(24).optional().describe('Точные разрешённые имена изменяемых полей для setParameters.'),
}).strict();
const standardEdits = editObjectsToolSchema().extend({ requests: z.array(scope).min(1).max(64) });
const compoundEdits = z.array(z.object({ request:requestNumber, operation:compoundRevisionOperationSchema }).strict()).min(1).max(12);
const patch = z.object({ kind:z.literal('patch'), objectEdits: standardEdits.optional(), compoundEdits:compoundEdits.optional() }).strict();
const reply = z.string().trim().min(1).max(900);

export const semanticRevisionDecisionSchema = z.object({ decision:z.discriminatedUnion('kind', [
  patch,
  z.object({ kind:z.literal('clarify'), missing:z.enum(['target','dimension','datum','joint','source','conflict']), text:reply }).strict(),
  z.object({ kind:z.literal('answer'), text:reply }).strict(),
  z.object({ kind:z.literal('new-product'), quote:z.string().trim().min(8).max(500) }).strict(),
]) }).strict();
type RevisionPatch = z.infer<typeof patch>;
export type SemanticRevisionResult = WebTurnResult | { kind:'new-product'; text:string };

const revisionTool = furnitureTool('furniture_plan_revision', 'Один законченный результат по текущему запросу к сохранённой модели.', semanticRevisionDecisionSchema);
const system = [
  'Ты планировщик правок готовой мебели. Определи по смыслу текущего сообщения ровно одно решение: patch, clarify, answer или new-product.',
  'Рассматривай всю просьбу, включая несколько замечаний, синонимы, описания дефекта, указания «здесь» и ответы на предыдущие вопросы. Прежние сообщения разъясняют ссылки и ограничения, но не добавляют новых изменений сами по себе.',
  'Сопоставь утверждённый исходник, текущее вложение и опубликованную геометрию. Скриншот существующей модели служит свидетельством дефекта. Если пользователь передал новый эталон, следуй его прямому указанию.',
  'Определяй ориентацию по видимым признакам: по порядку секций, торцам, фасадам и направлению открывания. Отличай поворот камеры, поворот узла и изменение левой или правой компоновки. Устраняй только подтверждённое различие.',
  'Пользователь может попросить о стыке, опоре, примыкании или зазоре без числа. Выведи размеры по существующим деталям, если их плоскости определены однозначно. Для сохранённой составной конструкции используй compoundEdits для поддерживаемых поворотов корпуса и подгонки до контакта, с id из compound.nodes. Учитывай все связанные стыки; сохраняй остальные опоры, габариты и свойства, если они не затронуты просьбой.',
  'Для fitMemberToFaces задай contact для физического стыка встречных поверхностей, align для совпадения отметок граней без требования стыка. Каждая заданная грань меняет одну границу детали. Когда конец нужно состыковать с другой опорой, укажи прежний стык в replaceContacts и новый contact на той же грани. Конструкция может состоять из нескольких деталей, включая отдельное продолжение профиля; выбери элемент с нужной граничной гранью.',
  'Для objectEdits перечисли все пункты в requests. Присвой им номера пользователя, если они заданы, иначе последовательные от 1. Для каждого пункта отдельно задай точные цели, действия и, для setParameters, разрешённые имена параметров. В operations используй те же номера в request. Каждое действие получает подлинный id из индекса. Для addSource задай новый уникальный id, для остальных используй существующий. Для источника panel/solid используй id из sources, для операции над готовой деталью — part с полным id.',
  'План patch охватывает все однозначные замечания как одну операцию сохранения. Выбирай самые узкие группы или детали. Существующие элементы, материалы, размеры, обработку, крепления и механизмы распространяй только в пределах прямой просьбы и необходимых связанных узлов. Предыдущие изменения в recordedEdits действуют и могут быть изменены по индексу.',
  'Если без конкретного размера, грани, цели или вида допустимы разные результаты, верни один предметный вопрос clarify. Назови деталь и различие, которое нужно прояснить. Не спрашивай то, что уже можно установить по геометрии, переписке или изображениям. Если нужно объяснить состояние модели или действие уже выполнено, верни answer.',
  'Выбирай new-product только при прямой просьбе пользователя создать целиком другое изделие или начать полное проектирование заново. В quote дословно приведи разрешение из последнего сообщения. Указание исправить, сверить с фото, заменить узел или сделать отдельную деталь заново является правкой текущей редакции. Ни одно решение не публикует геометрию напрямую.',
  'Верни один краткий структурированный вызов. Итог выполненной правки сформирует CAD по реально изменившимся деталям.',
].join('\n');

function clarify(text: string): WebTurnResult {
  return { kind:'clarify',text };
}

function validatePatch(plan: RevisionPatch) {
  if (!plan.objectEdits && !plan.compoundEdits)
    throw modelError('MODEL_INVALID','В плане правки нет ни одной операции над сохранённой редакцией.');
  if (!plan.objectEdits) return;
  const { requests, operations } = plan.objectEdits;
  const requestNumbers = new Set(requests.map(request => request.number));
  if (requestNumbers.size !== requests.length || operations.some(operation => operation.request === undefined || !requestNumbers.has(operation.request)))
    throw modelError('MODEL_INVALID','В плане правки не удалось связать операции с отдельными замечаниями пользователя.');
}

function safeValidationReply(error: unknown): WebTurnResult {
  if (error instanceof Error && 'code' in error && error.code === 'MODEL_INVALID') return clarify(error.message);
  if (error instanceof z.ZodError) {
    const field = declaredSchemaPath(error, webSpecSchema, editObjectsSchema, semanticRevisionDecisionSchema);
    return clarify(field ? 'Не удалось проверить параметр «' + field + '» в плане правки. Нужны его допустимое значение и связанная деталь.' :
      'Не удалось проверить параметры выбранной детали. Уточните её размер или способ крепления, необходимый для правки.');
  }
  throw error;
}

function verifyMotionConflicts(before: Scene, after: Scene) {
  const key = (item: NonNullable<Scene['motionWarnings']>[number]) => JSON.stringify([item.motionId,item.partId,item.againstId]);
  const previous = new Set(before.motionWarnings?.map(key));
  const conflict = after.motionWarnings?.find(item => !previous.has(key(item)));
  if (conflict) {
    const motion = after.motions?.find(item => item.id === conflict.motionId);
    const blocker = [...after.panels,...after.solids ?? []].find(item => item.id === conflict.againstId);
    throw modelError('MODEL_INVALID','После правки движению «' + (motion?.label ?? conflict.motionId) +
      '» мешает «' + (blocker?.name ?? conflict.againstId) + '». Какой зазор нужен в этом месте?');
  }
}

function applyPlan(input: WebTurnInput, current: WebSpec, original: Scene, plan: RevisionPatch): WebTurnResult {
  try {
    validatePatch(plan);
    let spec = current;
    let scene = original;
    let compoundPlan = input.revisionCompound;
    let compoundResult: WebTurnResult | undefined;
    const reports: string[] = [];
    if (plan.compoundEdits) {
      if (!compoundPlan) return clarify('Для проверки стыков не сохранилась исходная схема сборки. Укажите сопрягаемые детали и их контактные грани.');
      const operations = [...plan.compoundEdits].sort((a,b) => a.request-b.request).map(edit => edit.operation);
      compoundResult = applyCompoundRevision(compoundPlan,operations,spec);
      if (compoundResult.kind === 'clarify') return compoundResult;
      if (compoundResult.kind === 'propose') {
        spec = compoundResult.spec;
        scene = compileScene(spec);
        compoundPlan = compoundResult.compoundPlan ?? compoundPlan;
        reports.push(compoundResult.text);
      }
    }
    if (plan.objectEdits) {
      const standard = editObjectsSchema.parse({operations:plan.objectEdits.operations});
      const candidate = editExisting(spec,standard);
      const applied = scopeObjectEdits(spec,scene,candidate.spec,candidate.scene,standard,plan.objectEdits.requests);
      if (applied.operations.length) {
        const checked = applied.skipped ? editExisting(spec,{operations:applied.operations}) : candidate;
        if (compoundPlan) verifyCompoundAssemblyGeometry(compoundPlan.input,checked.scene);
        reports.push(describeEdits({operations:applied.operations},checked.scene,checked.spec,spec,scene));
        spec = checked.spec;
        scene = checked.scene;
      }
    }
    if (!reports.length) return {kind:'answer',text:compoundResult?.text ?? 'В модели уже установлены указанные параметры.'};
    verifyMotionConflicts(original,scene);
    return {kind:'propose',spec,text:reports.join('\n'),...(compoundPlan && {compoundPlan})};
  } catch (error) {
    return safeValidationReply(error);
  }
}

function revisionCheckpoint(input: WebTurnInput) {
  if (!input.revisionId || !hasTurnCheckpoints()) return;
  return checkpointKey('semantic-revision-plan-v1',input.revisionId,input.modelId,input.text,input.history,
    input.revisionSources,input.revisionCompound?.sourceHash,input.images.map(image => [image.name,image.mimeType,image.source,image.originalReference,
      image.contentHash ?? createHash('sha256').update(image.data,'base64').digest('hex')]));
}

/** One model decision for an existing revision. The CAD compiler owns validation and mutation. */
export async function planSemanticRevision(input: WebTurnInput): Promise<SemanticRevisionResult> {
  const current = input.current;
  if (!current) throw modelError('MODEL_INVALID','Для правки нужна сохранённая редакция.');
  const original = input.previousScene ?? compileScene(current);
  const session = input.sessionId ?? randomUUID();
  const ctx = createStepContext(input.modelId,session,Infinity,input.onActivity);
  const key = revisionCheckpoint(input);
  const saved = key && input.resume ? readTurnCheckpoint(key,semanticRevisionDecisionSchema) : undefined;
  const name = revisionTool.function.name;
  async function decide() {
    input.onActivity?.({stage:'planning',title:'Сопоставляю просьбу с деталями сохранённой редакции'});
    const message = await ctx.call({session,deadline:ctx.deadline,retryConnection:false,forceTool:name,tools:[revisionTool],
      messages:[{role:'system',content:system},{role:'user',content:await semanticRevisionContent(input,current!,original)}]},'planning','split');
    return readStep(message,name,semanticRevisionDecisionSchema);
  }
  const response = saved ?? await decide();
  const {decision} = response;
  switch (decision.kind) {
    case 'answer': return {kind:'answer',text:decision.text};
    case 'clarify': return clarify(decision.text);
    case 'new-product': {
      const normalize = (text:string) => text.normalize('NFKC').replace(/\s+/gu,' ').trim();
      return normalize(input.text).includes(normalize(decision.quote)) ? {kind:'new-product',text:input.text} :
        clarify('Вы хотите продолжить правку этой редакции или спроектировать другое изделие с нуля?');
    }
    case 'patch':
      input.onActivity?.({stage:'validation',title:saved ? 'Повторно проверяю сохранённый план правки' : 'Проверяю геометрию и область правки'});
      const result = applyPlan(input,current,original,decision);
      if (key && !saved && result.kind === 'propose') await saveTurnCheckpoint(key,response);
      return result;
  }
}
