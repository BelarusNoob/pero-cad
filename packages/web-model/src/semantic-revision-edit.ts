import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { questionsSchema, questionInstructions } from './clarification.js';
import { declaredSchemaPath } from './cad-schema-diagnostic.js';
import { verifyCompoundAssemblyGeometry } from './compound-geometry.js';
import { applyCompoundRevision, compoundRevisionOperationSchema } from './compound-revision-edit.js';
import { describeEdits, editExisting, editObjectsSchema, editObjectsToolSchema, geometryTarget } from './edit-plan.js';
import { scopeObjectEdits } from './edit-scope.js';
import type { ProviderMessage } from './go.js';
import { DEFAULT_WEB_MODEL } from './model-catalog.js';
import { createStepContext, furnitureTool, readStep } from './model-steps.js';
import type { WebTurnInput, WebTurnResult } from './planner.js';
import { parseProviderJson } from './provider-json.js';
import { compileScene } from './scene.js';
import { checkRevisionReferenceOrientation, semanticRevisionContent } from './semantic-revision-context.js';
import { modelError, webSpecSchema, type Scene, type WebSpec } from './spec.js';
import { checkpointKey, hasTurnCheckpoints, readTurnCheckpoint, saveTurnCheckpoint } from './validated-step-cache.js';

const editOperation = editObjectsSchema.shape.operations.element;
const editId = editOperation.shape.target.shape.id;
const requestNumber = z.number().int().min(1).max(999);
const scope = z.object({
  number: requestNumber,
  targets: z.array(editOperation.shape.target).min(1).max(64).describe('Именно изменяемые цели пункта; опора, ориентир и сохраняемые детали сюда не входят.'),
  actions: z.array(editOperation.shape.action).min(1).max(12),
  parameters: z.array(z.string().min(1).max(80)).min(1).max(24).optional().describe('Точные разрешённые имена изменяемых полей для setParameters.'),
}).strict();
const standardEdits = editObjectsToolSchema().extend({ requests: z.array(scope).min(1).max(64) });
const compoundEdits = z.array(z.object({ request:requestNumber, operation:compoundRevisionOperationSchema }).strict()).min(1).max(12);
const orientationChecks = z.array(z.object({request:requestNumber,nodeId:editId,image:z.number().int().positive(),
  leftToRightBayIds:z.array(editId).min(2).max(40).refine(ids => new Set(ids).size === ids.length)}).strict()).min(1).max(12);
const patch = z.object({ kind:z.literal('patch'), objectEdits: standardEdits.optional(), compoundEdits:compoundEdits.optional(),
  orientationChecks:orientationChecks.optional() }).strict();
const reply = z.string().trim().min(1).max(900);

export const semanticRevisionDecisionSchema = z.object({ decision:z.discriminatedUnion('kind', [
  patch,
  z.object({ kind:z.literal('clarify'), missing:z.enum(['target','dimension','datum','joint','source','conflict']), text:reply, questions:questionsSchema.optional() }).strict(),
  z.object({ kind:z.literal('answer'), text:reply }).strict(),
  z.object({ kind:z.literal('new-product'), quote:z.string().trim().min(8).max(500) }).strict(),
]) }).strict();
type RevisionPatch = z.infer<typeof patch>;
export type SemanticRevisionResult = WebTurnResult | { kind:'new-product'; text:string };

const rejectionSchema = z.discriminatedUnion('kind', [
  z.object({kind:z.literal('contact'),reason:z.enum(['gap','area']),lowerId:editId,upperId:editId,axis:z.enum(['x','y','z']),
    gapMm:z.number().finite(),minAreaMm2:z.number().positive(),areaMm2:z.number().finite().optional()}).strict(),
  z.object({kind:z.literal('fixed-wall'),nodeId:editId,targetId:editId,axis:z.enum(['x','z']),reason:z.enum(['missing','stile-unavailable']),
    movingFacadePartIds:z.array(editId)}).strict(),
  z.object({kind:z.literal('motion'),motionId:editId,againstId:editId}).strict(),
  z.object({kind:z.literal('orientation'),nodeId:editId}).strict(),
  z.object({kind:z.literal('scope')}).strict(),
  z.object({kind:z.literal('source')}).strict(),
  z.object({kind:z.literal('patch'),field:z.string().max(150).optional()}).strict(),
  z.object({kind:z.literal('plan'),field:z.string().max(150).optional()}).strict(),
]);
type RevisionRejection = z.infer<typeof rejectionSchema>;
const savedPlanSchema = z.object({decision:patch,state:z.enum(['planned','verified','rejected']).optional(),
  generation:z.number().int().nonnegative().optional(),rejection:rejectionSchema.optional()}).strict();
type SavedPlan = z.infer<typeof savedPlanSchema>;

class RejectedRevisionPatch extends Error {
  constructor(readonly rejection: RevisionRejection, cause?: unknown) {
    super('CAD revision patch rejected', {cause});
  }
}

const revisionTool = furnitureTool('furniture_plan_revision', 'Один законченный результат по текущему запросу к сохранённой модели.', semanticRevisionDecisionSchema);
const system = [
  questionInstructions,
  'Ты планировщик правок готовой мебели. Определи по смыслу текущего сообщения ровно одно решение: patch, clarify, answer или new-product.',
  'Рассматривай всю просьбу, включая несколько замечаний, синонимы, описания дефекта, указания «здесь» и ответы на предыдущие вопросы. Прежние сообщения разъясняют ссылки и ограничения, но не добавляют новых изменений сами по себе.',
  'Сопоставь утверждённый исходник, текущее вложение и опубликованную геометрию. Скриншот существующей модели служит свидетельством дефекта. Если пользователь передал новый эталон, следуй его прямому указанию.',
  'Определяй ориентацию по видимым признакам: по порядку секций, торцам, фасадам и направлению открывания. Отличай поворот камеры, поворот узла и изменение левой или правой компоновки. Устраняй только подтверждённое различие.',
  'Если замечание об отражении относится к совпадению с исходником, а сохранённые фасады уже обращены к его камере и секции следуют в наблюдаемом порядке, добавь orientationChecks с номером утверждённого исходного фото, id корпуса и id видимых секций слева направо. CAD проверит этот порядок и направление фасадов. Проверку можно совмещать с подгонкой стыков. rotateCasework используй для заданного физического поворота. При конфликте данных о требуемом направлении выбери один точный вопрос.',
  'Пользователь может попросить о стыке, опоре, примыкании или зазоре без числа. Выведи размеры по существующим деталям, если их плоскости определены однозначно. Для сохранённой составной конструкции используй compoundEdits для поддерживаемых поворотов корпуса и подгонки до контакта, с id из compound.nodes. Учитывай все связанные стыки; сохраняй остальные опоры, габариты и свойства, если они не затронуты просьбой.',
  'Для fitMemberToFaces задай contact для физического стыка встречных поверхностей, align для совпадения отметок граней без требования стыка. Каждая заданная грань меняет одну границу детали. Когда конец нужно состыковать с другой опорой, укажи прежний стык в replaceContacts и новый contact на той же грани. Конструкция может состоять из нескольких деталей, включая отдельное продолжение профиля; выбери элемент с нужной граничной гранью.',
  'Укажи scope selectedNode, когда пользователь назвал конкретную физическую деталь сборки. Укажи continuousMember, когда речь о стыке целого узла из нескольких непрерывных деталей и конкретный сегмент не задан. CAD сохраняет заданные связи между сегментами.',
  'Для бокового стыка с корпусом задай whenMissingFixedWall integrateStile внутри contact только если пользователь разрешил встроить соединение в неподвижную стенку корпуса, а на выбранной грани нет готовой стенки. CAD проверяет возможность закрепить неподвижную часть на существующем корпусе с сохранением работы створок и ящиков.',
  'Для objectEdits перечисли все пункты в requests. Присвой им номера пользователя, если они заданы, иначе последовательные от 1. Для каждого пункта отдельно задай точные цели, действия и, для setParameters, разрешённые имена параметров. В operations используй те же номера в request. Каждое действие получает подлинный id из индекса. Для addSource задай новый уникальный id, для остальных используй существующий. Для источника panel/solid используй id из sources, для операции над готовой деталью — part с полным id.',
  'План patch охватывает все однозначные замечания как одну операцию сохранения. Выбирай самые узкие группы или детали. Существующие элементы, материалы, размеры, обработку, крепления и механизмы распространяй только в пределах прямой просьбы и необходимых связанных узлов. Предыдущие изменения в recordedEdits действуют и могут быть изменены по индексу.',
  'Если без конкретного размера, грани, цели или вида допустимы разные результаты, верни один предметный вопрос clarify. Назови деталь и различие, которое нужно прояснить. Не спрашивай то, что уже можно установить по геометрии, переписке или изображениям. Если нужно объяснить состояние модели или действие уже выполнено, верни answer.',
  'Выбирай new-product только при прямой просьбе пользователя создать целиком другое изделие или начать полное проектирование заново. В quote дословно приведи разрешение из последнего сообщения. Указание исправить, сверить с фото, заменить узел или сделать отдельную деталь заново является правкой текущей редакции. Ни одно решение не публикует геометрию напрямую.',
  'Итог выполненной правки сформирует CAD по реально изменившимся деталям.',
].join('\n');

const jsonContract = [
  'Верни ровно один JSON-объект {"decision":{...}} без пояснений и Markdown. Бери одно значение kind. Имена ключей и строки заключай в двойные кавычки. Знак ? ниже означает необязательное поле и в JSON не пишется.',
  'Варианты decision: {"kind":"answer","text":"…"}; {"kind":"clarify","missing":"target|dimension|datum|joint|source|conflict","text":"…","questions"?:[]}; {"kind":"new-product","quote":"…"}; {"kind":"patch","compoundEdits"?:[],"orientationChecks"?:[],"objectEdits"?:{...}}. В patch нужен хотя бы один непустой раздел. В missing подставь одно значение.',
  'compoundEdits: до 12 записей {request,operation}. operation для поворота — {action:"rotateCasework",nodeId,angleDegrees}, угол кратен 90° и отличен от нуля, -270..270.',
  'operation для стыков — {action:"fitMemberToFaces",nodeId,scope?,constraints,replaceContacts?}. scope:"continuousMember" для целого ребра или опоры по их роли, когда допустима пригонка другого звена той же связанной конструкции; "selectedNode" для прямо указанной отдельной детали.',
  'constraints: 1..6 записей {kind:"contact"|"align",axis:"x"|"y"|"z",side:"min"|"max",targetId,targetSide:"min"|"max"}. В contact также допустимы targetSide:"nearest" и whenMissingFixedWall:"integrateStile" по указанному разрешению. replaceContacts: до 6 записей {nodeId,axis}.',
  'orientationChecks: до 12 записей {request,nodeId,image,leftToRightBayIds}. image — номер утверждённого исходника в показанном наборе. leftToRightBayIds — от двух разных id секций в порядке слева направо на нём.',
  'objectEdits: {requests:[{number,targets:[{kind,id}],actions:[...],parameters?}],operations:[{request,action,target:{kind,id},params:{...}}]}. Номера 1..999; до 64 операций. kind адреса — part, group, module, panel, solid или assembly. parameters содержит разрешённые имена полей для setParameters.',
  'params: setParameters и addSource — поля исходного узла; removeSource — {}. changeFeature — {index,recordedAction,parameters}; removeFeature — {index,recordedAction}.',
  'params преобразований: translate {delta:[x,y,z]}; moveTo {point:[x,y,z],anchor?}; align {axis,anchor,to:{coordinate}|{target:{kind,id},anchor,offset?}}; rotate {axis:[x,y,z],angleDeg,pivot:[x,y,z]}; relocateMount {host,holeIndices,deltaUV:[u,v],fasteners?}. anchor — min, center или max. host — id панели; fasteners — массив адресов.',
  'params отделки: setMaterial {materialId}; setAppearance {color?,texture?:{image,rotationDeg?,scaleMm?}}. color — #RRGGBB. setEdge {selector:{kind:"segment",segmentIndex,contourIndex?}|{kind:"side",side:"bottom"|"right"|"top"|"left"},edge:null|{materialId,thickness,width?}}.',
  'params панели: resizePanel {size:{u?,v?,thickness?},anchor?}; treatCorners {corners,treatment:"round"|"chamfer",size}; corners — массив bottom-left, bottom-right, top-left, top-right. replaceContours {contours}, где каждый контур — массив сегментов.',
  'Сегмент: {type:"line",start,end}, {type:"arc",start,end,center,clockwise}, либо {type:"circle",center,radius}; точки — [u,v]. addHole {hole}; replaceHoles {holes}; отверстие {center:[u,v],diameter,depth,face:"min"|"max",name?}. addMilling {operation}; replaceMilling {operations}; фрезеровка {id,name,face,path,profile,boundary?}, path — сегменты, profile — точки, boundary — edge-open.',
].join('\n');


function validatePatch(plan: RevisionPatch) {
  if (!plan.objectEdits && !plan.compoundEdits && !plan.orientationChecks)
    throw modelError('MODEL_INVALID','В плане правки нет ни одной операции над сохранённой редакцией.');
  if (!plan.objectEdits) return;
  const { requests, operations } = plan.objectEdits;
  const requestNumbers = new Set(requests.map(request => request.number));
  if (requestNumbers.size !== requests.length || operations.some(operation => operation.request === undefined || !requestNumbers.has(operation.request)))
    throw modelError('MODEL_INVALID','В плане правки не удалось связать операции с отдельными замечаниями пользователя.');
}

function readJsonDecision(message: ProviderMessage) {
  if (message.tool_calls?.length) throw modelError('MODEL_INVALID','Для решения в JSON не требуются вызовы инструментов.');
  const result = semanticRevisionDecisionSchema.parse(parseProviderJson(message.content));
  if (result.decision.kind === 'patch') validatePatch(result.decision);
  return result;
}

function invalidModel(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'MODEL_INVALID';
}

function rejectionOf(error:unknown):RevisionRejection | undefined {
  if (error instanceof RejectedRevisionPatch) return error.rejection;
  if (error instanceof Error && 'compoundConstraint' in error) {
    const constraint = rejectionSchema.safeParse(error.compoundConstraint);
    if (constraint.success) return constraint.data;
  }
  if (error instanceof z.ZodError) return {kind:'patch',field:declaredSchemaPath(error, webSpecSchema,editObjectsSchema,semanticRevisionDecisionSchema)};
  if (invalidModel(error)) return {kind:'patch'};
}

function revisionError(input:WebTurnInput, scene:Scene, rejection:RevisionRejection, patch?:RevisionPatch, cause?:unknown) {
  const byId = new Map([...scene.modules,...scene.groups ?? [],...scene.panels,...scene.solids ?? [],...input.revisionCompound?.input.nodes ?? []]
    .map(({id,name}) => [id,name]));
  function label(id:string) {
    const name = byId.get(id)?.trim();
    return name && !byId.has(name) ? '«' + name + '»' : undefined;
  }
  const targets = [...patch?.compoundEdits?.map(item => item.operation.nodeId) ?? [],
    ...patch?.objectEdits?.requests.flatMap(item => item.targets.map(target => geometryTarget(input.current!,target).id)) ?? []];
  const affected = [...new Set(targets.map(label).filter(Boolean))].slice(0,3).join(', ');
  let message: string;
  switch (rejection.kind) {
    case 'contact': {
      const first = label(rejection.lowerId), second = label(rejection.upperId);
      const joint = first && second ? 'между ' + first + ' и ' + second : 'между сопрягаемыми деталями';
      const distance = Math.abs(rejection.gapMm);
      const axis = {x:'по ширине',y:'по высоте',z:'по глубине'}[rejection.axis];
      const measure = (value:number) => value.toLocaleString('ru-RU',{maximumFractionDigits:2});
      const detail = rejection.reason === 'gap' ? ' Контактные поверхности расходятся ' + axis + ' на ' + measure(distance) + ' мм.' :
        rejection.areaMm2 === undefined ? '' : ' Площадь прилегания ' + measure(rejection.areaMm2) +
          ' мм² при необходимых ' + measure(rejection.minAreaMm2) + ' мм².';
      const existing = input.revisionCompound?.input.relations.some(link => link.kind === 'contact' && link.axis === rejection.axis &&
        link.lowerId === rejection.lowerId && link.upperId === rejection.upperId);
      message = 'Предложенная правка не прошла проверку стыка ' + joint + '.' + detail +
        (existing ? ' Этот стык должен сохраниться при подгонке.' : ' Для соединения нужна общая опорная поверхность.');
      break;
    }
    case 'fixed-wall': {
      const part = label(rejection.nodeId) ?? 'выбранную деталь';
      const cabinet = label(rejection.targetId) ?? 'корпусом';
      const problem = rejection.reason === 'missing' ? 'На выбранной стороне корпуса нет неподвижной стенки для этого стыка.' :
        'На выбранной стороне корпуса не удалось разместить неподвижную часть стенки для этого стыка.';
      const moving = [...new Set(rejection.movingFacadePartIds.map(label).filter(Boolean))].slice(0,3).join(', ');
      const travel = rejection.movingFacadePartIds.length ? ' Стык попадает в зону движения фасадов' + (moving ? ' ' + moving : '') + '.' : '';
      message = 'Не удалось состыковать ' + part + ' с ' + cabinet + '. ' + problem + travel;
      break;
    }
    case 'motion': {
      const motion = scene.motions?.find(item => item.id === rejection.motionId);
      const moving = motion && motion.label !== motion.id ? 'движению «' + motion.label + '»' : 'движению механизма';
      const blocker = label(rejection.againstId) ?? 'соседняя деталь';
      message = 'После предложенной правки ' + moving + ' мешает ' + blocker + '. Нужно сохранить свободный ход.';
      break;
    }
    case 'scope':
      message = 'Не удалось подтвердить, что операции' + (affected ? ' для ' + affected : '') + ' выполняют запрошенные изменения в нужных деталях.';
      break;
    case 'orientation': {
      const node = label(rejection.nodeId);
      message = 'Не удалось подтвердить по утверждённому виду направление фасадов и порядок секций ' + (node ?? 'корпуса') + '.';
      break;
    }
    case 'source':
      message = 'Для проверки стыков этой редакции недоступна сохранённая схема составной сборки.';
      break;
    case 'patch':
      message = affected ? 'Не удалось проверить геометрию предложенной правки для ' + affected + '.' : 'Не удалось проверить параметры предложенной правки.';
      break;
    case 'plan':
      message = 'Модель не вернула проверяемый план правки по текущему сообщению.';
      break;
  }
  return Object.assign(modelError('MODEL_INVALID', message + ' Исходная редакция сохранена.'), {
    cause,cadOperation:revisionTool.function.name,observationIssue:'revision-' + rejection.kind,
    ...('field' in rejection && rejection.field && {observationField:rejection.field}),
  });
}

function verifyMotionConflicts(before: Scene, after: Scene) {
  const key = (item: NonNullable<Scene['motionWarnings']>[number]) => JSON.stringify([item.motionId,item.partId,item.againstId]);
  const previous = new Set(before.motionWarnings?.map(key));
  const conflict = after.motionWarnings?.find(item => !previous.has(key(item)));
  if (conflict) throw new RejectedRevisionPatch({kind:'motion',motionId:conflict.motionId,againstId:conflict.againstId});
}

function applyPlan(input: WebTurnInput, current: WebSpec, original: Scene, plan: RevisionPatch): WebTurnResult {
  let spec = current;
  let scene = original;
  let compoundPlan = input.revisionCompound;
  let compoundResult: WebTurnResult | undefined;
  const reports: string[] = [];
  if (plan.compoundEdits) {
    if (!compoundPlan) throw new RejectedRevisionPatch({kind:'source'});
    const operations = [...plan.compoundEdits].sort((a,b) => a.request-b.request).map(edit => edit.operation);
    compoundResult = applyCompoundRevision(compoundPlan,operations,spec);
    if (compoundResult.kind === 'clarify') throw new RejectedRevisionPatch({kind:'patch'},compoundResult.text);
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
    let applied;
    try {
      applied = scopeObjectEdits(spec,scene,candidate.spec,candidate.scene,standard,plan.objectEdits.requests);
    } catch (error) {
      if (!invalidModel(error)) throw error;
      throw new RejectedRevisionPatch({kind:'scope'},error);
    }
    if (applied.operations.length) {
      const checked = applied.skipped ? editExisting(spec,{operations:applied.operations}) : candidate;
      if (compoundPlan) verifyCompoundAssemblyGeometry(compoundPlan.input,checked.scene);
      reports.push(describeEdits({operations:applied.operations},checked.scene,checked.spec,spec,scene));
      spec = checked.spec;
      scene = checked.scene;
    }
  }
  const observations = plan.orientationChecks?.map(check => {
    const note = compoundPlan && checkRevisionReferenceOrientation(input,compoundPlan,scene,check.nodeId,check.image,check.leftToRightBayIds);
    if (!note) throw new RejectedRevisionPatch({kind:'orientation',nodeId:check.nodeId});
    return note;
  }) ?? [];
  if (!reports.length) return {kind:'answer',text:observations.join('\n') || compoundResult?.text || 'В модели уже установлены указанные параметры.'};
  verifyMotionConflicts(original,scene);
  return {kind:'propose',spec,text:[...reports,...observations].join('\n'),...(compoundPlan && {compoundPlan})};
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
  const generation = input.revisionRetryGeneration ?? 0;
  const saved = key && input.resume ? readTurnCheckpoint(key,savedPlanSchema) : undefined;
  const rejected = saved?.state === 'rejected' ? saved : undefined;
  if (rejected && generation <= (rejected.generation ?? 0)) {
    input.onActivity?.({stage:'validation',title:'Проверка правки показала несовместимость'});
    throw revisionError(input,original,rejected.rejection ?? {kind:'patch'},rejected.decision);
  }
  const restored = saved && !rejected ? saved : undefined;
  const name = revisionTool.function.name;
  const direct = (input.modelId ?? DEFAULT_WEB_MODEL) === DEFAULT_WEB_MODEL;
  async function decide(prior?:SavedPlan) {
    input.onActivity?.({stage:'planning',title:'Сопоставляю просьбу с деталями сохранённой редакции'});
    const content = await semanticRevisionContent(input,current!,original);
    if (prior) content.push({type:'text',text:'Повтор того же запроса к той же редакции. CAD отклонил предыдущий вариант. ' +
      'Сохрани цель и обязательные изменения из сообщения пользователя. Предложи другой способ выполнить ту же правку с учётом проверки. ' +
      'Данные предыдущей проверки\n' + JSON.stringify({patch:prior.decision,rejection:prior.rejection})});
    let message;
    try {
      message = await ctx.call({session,deadline:ctx.deadline,retryConnection:false,
        ...(direct ? {tools:[],jsonObject:true,outputValidator:{operation:name,validate:reply => Boolean(readJsonDecision(reply))}} :
          {tools:[revisionTool],forceTool:name}),
        messages:[{role:'system',content:system+'\n'+(direct ? jsonContract : 'Верни один вызов '+name+'.')},{role:'user',content}]},'planning','split');
    } catch (error) {
      if (invalidModel(error)) throw revisionError(input,original,{kind:'plan'},undefined,error);
      throw error;
    }
    try {
      return direct ? readJsonDecision(message) : readStep(message,name,semanticRevisionDecisionSchema);
    } catch (error) {
      throw revisionError(input,original,{kind:'plan',field:declaredSchemaPath(error,semanticRevisionDecisionSchema)},undefined,error);
    }
  }
  const {decision} = restored ?? await decide(rejected);
  switch (decision.kind) {
    case 'answer':
      if (rejected) throw revisionError(input,original,{kind:'plan'});
      return {kind:'answer',text:decision.text};
    case 'clarify': return { kind: 'clarify', text: decision.text, questions: decision.questions };
    case 'new-product': {
      const normalize = (text:string) => text.normalize('NFKC').replace(/\s+/gu,' ').trim();
      if (rejected || !normalize(input.text).includes(normalize(decision.quote)))
        throw revisionError(input,original,{kind:'plan'});
      return {kind:'new-product',text:input.text};
    }
    case 'patch': {
      input.onActivity?.({stage:'validation',title:restored ? 'Повторно проверяю сохранённый план правки' : 'Проверяю геометрию и область правки'});
      try {
        validatePatch(decision);
      } catch (error) {
        throw revisionError(input,original,{kind:'plan'},undefined,error);
      }
      if (key && !restored) await saveTurnCheckpoint(key,{decision,generation,state:'planned'});
      let result: WebTurnResult;
      try {
        result = applyPlan(input,current,original,decision);
      } catch (error) {
        const rejection = rejectionOf(error);
        if (!rejection) throw error;
        if (key) await saveTurnCheckpoint(key,{decision,generation,state:'rejected',rejection});
        throw revisionError(input,original,rejection,decision,error);
      }
      if (key && restored?.state !== 'verified') await saveTurnCheckpoint(key,{decision,generation,state:'verified'});
      return result;
    }
  }
}
