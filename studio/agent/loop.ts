import { Agent, type AgentTool, type AgentToolResult } from '@earendil-works/pi-agent-core';
import type { ImageContent, Message } from '@earendil-works/pi-ai';
import { libraryTools, previewTool, type Library } from '../library/tools.js';
import { manualTool, type Reference } from '../library/references.js';
import { arr, int, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import {buildTool,type SaveMountPlan} from './build-tool.js';
import type { createProvider } from '../provider/agent.js';
import { handbook } from './handbook.js';
import { askTool } from './dialog.js';
import { renderView } from './render.js';
import {viewTools} from './view-tool.js';
import {assemblyReview} from './assembly-review.js';
import type {ScreenViews} from './screen-views.js';
import type { Workspace } from './workspace.js';
import {assessRunner} from './runner-fit.js';
import {runnerChoice,runnerPlanner,selectRunner} from './runner-tool.js';
import {assembleTrial} from './runner-trial.js';
import {runnerInspection} from './runner-measurement.js';
import type {TrialFile} from './archive.js';
import {jointTools} from './joint-tools.js';
import {hardwareTools} from './hardware-tools.js';
import {mountMemory,type MountMemory} from './mount-memory.js';
import {panelTool,drillingText} from './panel-tools.js';
import {finishCatalog} from './finish-catalog.js';
import {refinishTool} from './refinish-tool.js';

export type Progress =
  | { type:'tool_start'; id:string; tool:string; label:string }
  | { type:'tool_end'; id:string; tool:string; ok:boolean; durationMs?:number }
  | { type:'text'; delta:string }
  | { type:'turn' }
  | { type:'error'; message:string };

type Options = {
  provider: ReturnType<typeof createProvider>;
  workspace: Workspace;
  history?: Message[];
  priorTrial?:TrialFile;
  library?: Library;
  references?: readonly Reference[];
  onProgress?: (event:Progress)=>void|Promise<void>;
  onTrial?:(trial:TrialFile|undefined)=>void;
  onPlacement?:(file:TrialFile)=>void;
  onReplan?:SaveMountPlan;
  onClearAssembly?:(revisionId:string)=>void;
  render?: typeof renderView;
  questions?: Parameters<typeof askTool>;
  screens?:ScreenViews;
};

const instructions = `Ты проектируешь мебель PERO. Общайся с человеком простым языком на языке его сообщения.
Давай изделиям краткие имена без декоративных разделителей и маркировочных символов.
Пользователь может дать только изображение. Изучи все ракурсы и каждое пожелание. Считай подтверждённые размеры важнее пропорций фото.
Если решение зависит от выбора пользователя, задай понятные вопросы, предложи наглядные варианты и жди ответа. Если задание достаточно ясное, приступай к нему.
Поддерживай диалог. Кратко сообщай о действиях и результатах. Не показывай код, служебные данные и внутренние рассуждения.
У тебя есть программируемая геометрия. Решай самостоятельно, как построить изделие. Получай справку по мере надобности, начиная с geometry_help по теме build.
Для поиска материала и образцов есть material_catalog. При назначении декора по точному ID обратись к geometry_help по теме material. Различай поворот картинки PERO и направление волокон в БАЗИСе. Сохраняй простой цвет, если декор не нужен.
Пиши программу параметрически, давай деталям устойчивые id и ясные названия. Оси в мм, Y вверх, Z от наблюдателя вглубь. Для поворота используй Hinge, для выдвижения Slide. Смотри темы hinge и slide.
Проектируй одно законченное изделие. По умолчанию включай необходимые крепления, присадку, механизмы, кромку и отделку в этом же задании, без отдельной просьбы поставить фурнитуру. Состав и способ установки выбирай по конструкции, реальным данным и пожеланиям человека. Если он просил только обсудить или проверить, не меняй изделие. После первого построения человек уже видит форму. Продолжай проверять и дополнять её. Если компонент не подтверждён, назови конкретное недостающее решение, не выдавай имитацию за установленный узел. Итоговый B3D скачивается одной кнопкой над моделью.
При правке изучи действующую модель. Сохрани незатронутые детали, их обозначения, отделку и привязки. Применяй все изменения из сообщения.
По умолчанию заданная глубина корпусной мебели измеряется по закрытым панелям с фасадом, без выступающих ручек. Считай заданную глубину с ручками только по явной просьбе пользователя. При замене ручки сохрани глубину по панелям, если пользователь не задал общий размер. Для ниши или ограничения по внешнему габариту сверь весь узел с выступами. Если он не помещается, назови оба размера и согласуй изменение. Перед ответом о габаритах смотри в measure или read_program поле shown.closedSizeMm закрытого файла, либо closedSizeMm в render_view. panels — по плитам, overall — весь показанный объём. Не приписывай любой выступ ручке.
При изменении габаритов сохрани ID деталей и вызови build_model с новыми параметрами. Прежние монтажные операции пересчитаются автоматически. Если в результате mounting=adapt, проверь изменения, доступ и новые требования. Повторять монтаж вручную не нужно. Если установка не подходит, изучи причину и исправь конструкцию или используй mounting=replan с указанным prepared для установки узлов заново. Не заменяй согласованные детали только ради прохождения проверки.
Для изменения только отделки используй finish_panels, если задание выполнимо этим способом. Нужные ID и текущее покрытие доступны в inspect_panels, получать всю программу для этого необязательно. Успешная правка переносит и сверяет прежнюю сборку автоматически. В read_program поле finishes хранит назначения поверх программы. При изменении конструкции учитывай их, они сохраняются у неизменённых деталей.
После построения измерь результат, проверь вид и состав по задаче, исправляй расхождения. Выборки и движения сверяй с данными, а не только с видом.
При проверке изображения через render_view учитывай источник и позу. У монтажной сборки видны сетки установленной фурнитуры с её ходом. parts — общее число отображаемых объектов, meshes — дополнительные тела фурнитуры, unresolvedFasteners — количество креплений без видимого тела. По одной картинке нельзя судить о наличии крепежа. Проверяй отверстия и комплект по данным инструментов. При estimatedMaterials цвет показан приблизительно. Когда пользователь указывает на проблему, сверь текущее задание с приложенным видом и выделенной деталью. Смена вида или видимости сама по себе не снимает установленную фурнитуру.
В geometryReview видны возможные пересечения деталей в закрытом виде. Для остальных пар и их размеров используй review_geometry. Разбери причину, при необходимости исправь конструкцию и повтори проверку. Сверяй малые наложения на кривых с программой, сетка приближённая. Для partial и unavailable объясняй, что не проверено. Это не проверка прочности или полного хода.
Проверь, как опираются и к чему крепятся элементы. В geometryReview.contacts перечислены детали и узлы с зазором до остальной сборки. Запрашивай measure_contacts для площадей плоских стыков. У пары по Y первая деталь снизу. Отдельно оцени подвижные группы и подвесы. Соприкосновение не доказывает прочность, а отсутствие плоского контакта не исключает крепёж, паз или гнутую поверхность.
Проверка движения geometryReview.motion отделена от проверки закрытой модели. После монтажа проверь возможные столкновения через review_motion. Учитывай отдельно данные hardware по точным сеткам этого B3D, включая помехи, посадки и неполные замеры. Не считай внутренний контакт частей одного механизма автоматическим доказательством дефекта. По ящику можно вызвать inspect_drawer и указать, какие детали играют роль бортов, короба и фасада. Указывай только роли, которые действительно есть. Выбирай сами детали по программе и измерениям. Сверяй зазоры с конкретной фурнитурой. Если нужны промежуточные положения, не обещай больше, чем измерил инструмент.
Для сверки материала и присадки выбранного файла есть inspect_panels. Сверяй число отверстий по drilling именно текущего файла. edge — все входы в торец, edgeWithBand — только через кромочную ленту. Если есть такие сверления, уточни порядок обработки. Отсутствие каталожных отверстий само по себе не доказывает отсутствие крепления. Сквозные отверстия крепежа проверяй по данным through. Не смешивай их с вырезами в контуре. Размер распила не выводи по одной толщине кромки.
В монтажной сборке panelSummary.connections показывает группы с раздельными частями и примеры отдельных панелей. Даже если все детали двигаются вместе и у каждой есть отверстия, проверь связь фасадов, дна и стенок с остальной конструкцией. При сомнении вызови inspect_panels с view=connections, затем сверь предполагаемые стыки и технологию. Для съёмных частей, пазов и клея могут не требоваться дополнительные стяжки. Не меняй детали за пределами просьбы пользователя, сообщи о выявленной проблеме.
Во время повторной установки фурнитуры пользователь продолжает видеть последнюю полную сборку той же редакции. Если инструмент сообщил pending, заверши расчёт. В render_view и inspect_panels по умолчанию виден файл с экрана, для сверки незавершённого монтажа есть source=calculation. Не повторяй успешный перенос узлов только ради измерений.
Различай внешний вид, движение, имитацию механизма панелями и реальную фурнитуру. Не заявляй о наличии направляющих, отверстий или крепежа без подтверждения в сборке. Перед заменой уже выбранного размера из-за конфликта требований согласуй компромисс с пользователем.
Укажи, что принято условно и что ещё не проверено. Это рабочий B3D для согласования. Передача в производство требует отдельной проверки.
Если инструмент сообщил об ошибке, используй замечание для исправления. При невозможности завершить работу объясни, что осталось, не выдавай старое изделие за новое.`;

function textResult(value:unknown):AgentToolResult {
  return {content:[{type:'text',text:typeof value==='string'?value:JSON.stringify(value)}],details:undefined};
}

function toolsFor(space:Workspace,memory:MountMemory,render:typeof renderView,images:boolean,library?:Library,publish?:Options['onTrial'],
  history?:Message[],messages=():readonly Message[]=>history??[],progress?:Options['onProgress'],
  screens?:ScreenViews,onReplan?:SaveMountPlan) {
  const {show,shownSizes,select}=viewTools(space,memory,render,screens);
  const inspect=assemblyReview(space,select);
  const help = obj({topic:opt(str({description:'Тема из оглавления. Для получения списка не передавай topic.'}))});
  const helpTool: AgentTool<typeof help> = {
    name:'geometry_help',label:'Справочник геометрии',description:'Получить точные сигнатуры Python и правила применения. Темы build, material, panel, contour, machining, bend, oriented, turned, slide, hinge, check.',
    parameters:help, replay:'safe', execute:async(_id,{topic})=>textResult(handbook(topic)),
  };
  const nothing=obj({});
  const read:AgentTool<typeof nothing> = {
    name:'read_program',label:'Текущая конструкция',description:'Прочитать действующую программу, значения параметров и сводку последнего успешного построения.',
    parameters:nothing,replay:'safe',execute:async()=>{
      const current=space.current;
      return textResult({model:space.inspect(),program:current?.program,finishes:current?.finishes,
        shown:shownSizes(current),assembly:memory.summary(current,'display'),placements:current?.copies?.map(c=>c.request)});
    },
  };
  const create=buildTool(space,memory,library,messages,progress,onReplan);
  const review=obj({
    source:opt(oneOf(['assembly','sketch','calculation'] as const)),
    sha256:opt(str({description:'Для сверки с ранее осмотренным или показанным B3D.'})),
    ids:opt(arr(str(),{description:'Детали, для которых нужны пары. По умолчанию всё изделие.'})),
    offset:opt(int({minimum:0,description:'Для следующей страницы передай next.'})),
    limit:opt(int({minimum:1})),
  });
  const conflicts:AgentTool<typeof review>={
    name:'review_geometry',label:'Проверка пересечений',
    description:'Сверить закрытую сборку на экране. В findings пересечения панелей и заготовок, в hardware отдельно фурнитура. ID деталей из программы или показанного файла. seat — посадка, mechanism — внутри узла. beforeDrilling означает измерение до вычета отверстий. Объём доступен у подтверждённых замкнутых тел. Для внутренней незавершённой проверки есть source=calculation.',
    parameters:review,replay:'safe',
    execute:async(_id,query,signal)=>textResult(await inspect(false,query,signal)),
  };
  const areas=obj({
    ids:opt(arr(str(),{description:'Выбрать стыки, касающиеся хотя бы одной из перечисленных деталей.'})),
    axis:opt(oneOf(['x','y','z'])),
    offset:opt(int({minimum:0,description:'Для следующей страницы передай next.'})),
    limit:opt(int({minimum:1})),
  });
  const contacts:AgentTool<typeof areas>={
    name:'measure_contacts',label:'Проверка опор и примыканий',
    description:'Измерить плоские стыки по сеткам B3D в закрытом виде. Для axis=y ищи опору снизу вверх, для x и z порядок произвольный. Площади в мм². Без axis сначала получишь detached — раздельные детали с зазором до остальной сборки. Одинаковый group означает группу деталей. Проверь примыкания и зазоры с учётом назначения деталей.',
    parameters:areas,replay:'safe',
    execute:async(_id,query)=>textResult(space.contacts(query)),
  };
  const travel:AgentTool<typeof review>={
    name:'review_motion',label:'Проверка открывания',
    description:'Проверить открывание показанной сборки. findings относятся к деталям программы, hardware — к парам с фурнитурой. У hardware.findings travel — помеха в пути, closed — в закрытом виде, seat — сопряжение, mechanism — контакт внутри узла. crossing подтверждает пересечение поверхностей без измеренного объёма. beforeDrilling — до вычета сверлений, проверь посадку. В render_view передай sha256 и motions для motionId с open=fraction, открой requiresOpen, закрой остальные. Частичная проверка и отдельные позы не гарантируют свободный ход.',
    parameters:review,replay:'safe',
    execute:async(_id,query,signal)=>textResult(await inspect(true,query,signal)),
  };
  const roles=obj({
    leftSide:str({description:'ID левой стенки подвижного короба.'}),
    rightSide:str({description:'ID правой стенки подвижного короба.'}),
    bottom:opt(str({description:'Дно короба.'})),
    rear:opt(str({description:'Задняя стенка короба.'})),
    front:opt(str({description:'Внутренняя передняя стенка при наличии отдельного фасада.'})),
    facade:opt(str({description:'Фасад.'})),
    leftSupport:opt(str({description:'Неподвижная стенка проёма слева.'})),
    rightSupport:opt(str({description:'Неподвижная стенка проёма справа.'})),
    backSupport:opt(str({description:'Задняя стенка корпуса.'})),
  });
  const drawer:AgentTool<typeof roles>={
    name:'inspect_drawer',label:'Проверка ящика',
    description:'Проверить осевой выдвижной ящик по идентификаторам программы. Измерить ширину короба, место в проёме, примыкания и ход в мм. Указывай стороны слева направо при взгляде на фасад.',
    parameters:roles,replay:'safe',execute:async(_id,input)=>textResult(space.drawer(input)),
  };
  const search=obj({
    offset:opt(int({minimum:0,description:'Для следующей страницы передай next.'})),
    limit:opt(int({minimum:1})),
  });
  const runners=library?.runners;
  async function references(){
    if(!runners)throw Error('Образцы направляющих не подключены.');
    try{
      await runners.recheck();
      return runners.templates;
    }catch{throw Error('Не удалось подтвердить комплект образцов направляющих.');}
  }
  const offer:AgentTool<typeof search>={
    name:'runner_catalog',label:'Подбор направляющих',
    description:'Посмотреть проверенные образцы пар направляющих и требования к коробу в мм. Доступны до построения. Установка и присадка требуют отдельного подтверждения.',
    parameters:search,replay:'safe',
    execute:async(_id,{offset=0,limit=8})=>{
      const all=await references();
      const items=all.slice(offset,offset+limit).map(t=>{
        const {depthMm,travelMm,wallMm,bottom,bottomMm,riseMm,gapMm}=t.box;
        return {id:t.hardwareId,notes:t.notes,travelStagesMm:t.travelStagesMm,maker:t.maker,article:t.article,nominalMm:t.nominalMm,physicalDepthMm:t.physicalDepthMm,
          supportThicknessMm:t.supportThicknessMm,facadeThicknessMm:t.facadeThicknessMm,
          facadeInsetMm:t.facadeInsetMm,baseOffsetYMm:t.baseOffsetYMm,
          facadeOffsetZMm:t.facadeOffsetZMm,
          box:{depthMm,travelMm,wallMm,bottom,bottomMm,riseMm,gapMm}};
      });
      return textResult({items,total:all.length,next:offset+items.length<all.length?offset+items.length:undefined,
        releaseAllowed:false,installed:false,
        note:'Сверь условия и замечания конкретного образца. Ограничения одного артикула могут отличаться от другого.'});
    },
  };
  const trial=obj({
    ...runnerChoice,
    action:opt(oneOf(['compare','assemble'])),
    omit:opt(arr(oneOf(['joints','hardware'] as const),{description:'Явно отказаться от указанных прежних слоёв в этой сборке.'})),
    drawers:arr(roles,{description:'Роли деталей каждого проверяемого ящика.'}),
  });
  const fit:AgentTool<typeof trial>={
    name:'assess_runner',label:'Сверка направляющих с ящиками',
    description:'Сравнить размеры с требованиями направляющих. compare даёт замеры. assemble проверит и установит пары в общей модели. При отличиях смотри layout с расчётным положением всех деталей. Включи все нужные ящики в один вызов и укажи все роли. Рабочий эскиз остаётся без изменений.',
    parameters:trial,replay:'safe',
    execute:async(callId,{article,maker,id,drawers,action,omit=[]},signal)=>{
      if(action==='assemble')memory.begin('runners');
      signal?.throwIfAborted();
      const card=selectRunner(await references(),{article,maker,id});
      if(!drawers.length)throw Error('Укажите детали хотя бы одного короба.');
      const current=space.current;
      if(!current)throw Error('Сначала постройте модель.');
      const checks=drawers.map((parts,index)=>{
        signal?.throwIfAborted();
        return {index,parts,report:assessRunner(current,parts,card)};
      });
      let trial;
      if(action==='assemble'){
        // Выдача всегда относится к последней попытке, включая ошибку выбора деталей.
        if(!checks.every(c=>c.report.status==='candidate')){
          trial={created:false,note:'Проверь размеры и замечания по каждому ящику. Сборка не создана.'};
        }else if(publish&&runners){
          try{
            const {file,boring}=await assembleTrial(current,runners,card,checks,callId);
            signal?.throwIfAborted();
            const pending=memory.runners(file,omit);
            trial={created:true,boring,pending,sha256:file.sha256,hardwareId:card.hardwareId,drawers:file.drawerKeys.length,meshes:file.meshes,runnerAxes:file.runnerAxes,
              installation:memory.installation(current),
              notes:card.notes,note:pending?'Файл ещё не опубликован. '+pending:'Пара установлена в текущую модель. Заверши остальные нужные крепления. Сверка осей показывает только совпадение с заданными панелями. Используй сведения выбранной карточки и результаты примерки. Синхронность движения в БАЗИСе зависит от версии и настроек. Файл не для производства.'};
          }catch{
            signal?.throwIfAborted();
            trial={created:false,note:'Не подтверждена повторная проверка комплекта, положения или движения в файле. Сохранены только замеры.'};
          }
        }else trial={created:false,note:'В этом режиме нельзя сохранить примерку.'};
      }
      return textResult({checks,trial,installed:false,releaseAllowed:false});
    },
  };
  const measure=obj({ids:opt(arr(str()))});
  const check:AgentTool<typeof measure> = {
    name:'measure',label:'Измерение деталей',
    description:'Проверить размеры и положение деталей по B3D в мм. Укажи id из сборки. Без списка получишь все детали. Общий габарит с выступами и размер по плитам закрытого файла переданы в shown.closedSizeMm.',
    parameters:measure,replay:'safe',execute:async(_id,{ids})=>
      textResult({...space.measure(ids),shown:shownSizes(space.current)}),
  };
  return [helpTool,read,create,check,conflicts,contacts,travel,drawer,panelTool(space,memory),finishCatalog(images),
    refinishTool(space,memory,library,messages,progress),...(runners?[offer,runnerPlanner(references),fit,runnerInspection(space,memory,runners,messages)]:[]),
    ...(library?.joints?jointTools(space,library.joints,()=>undefined,undefined,history,memory):[]),
    ...(library?.hardware?hardwareTools(space,library.hardware,()=>undefined,undefined,history,memory):[]),...(images?[show]:[])];
}

/** Сессия на рабочую редакцию. Публикацией и выбором получившейся версии управляет вызывающая сторона. */
export function createDesigner({provider, workspace, history, screens, priorTrial, library, references, onProgress, onTrial, onReplan, onPlacement, onClearAssembly, questions, render=renderView}:Options) {
  const images=provider.model.input.includes('image');
  let attachments:ImageContent[]=[];
  function updateImages(message:Message) {
    if(message.role==='user' && Array.isArray(message.content)){
      const incoming=message.content.filter(c=>c.type==='image');
      if(incoming.length)attachments=incoming;
    }
  }
  history?.forEach(updateImages);
  const messages=():readonly Message[]=>agent.state.messages.filter((m):m is Message=>
    m.role==='toolResult'||m.role==='assistant'||m.role==='user');
  const memory=mountMemory(library,onTrial,history??[],priorTrial,onClearAssembly,onPlacement,()=>workspace.current);
  const tools=[...toolsFor(workspace,memory,render,images,library,onTrial,history,messages,onProgress,screens,onReplan),
    ...(library?[...libraryTools(library,()=>attachments,images),previewTool(library)]:[]),
    ...(references?.length?[manualTool(references)]:[]),
    ...(questions?[askTool(...questions)]:[])];
  const agent=new Agent({
    initialState:{systemPrompt:instructions+(library?.hardware?
      '\nФурнитуру ищи через hardware_catalog. По полю operation видно, как установить каждый узел. Учитывай производителя и точный артикул. Для опор с installation.bearing используй plan_support и назначай их относительно поддерживаемой панели через bearing. Проверь зазор, фактическое опирание, противоположные стороны и сохранность остальных размеров. Смещение опор не выдавай за обязательный перенос полки. При наличии fit.pivot до построения распашной двери используй plan_pivot с datum для положения фасада и Hinge. Создай группу поворота фасада. Установи петли через mount_hardware и сверь назначение обеих панелей. Различай условный поворот двери и работу реальных рычагов. При отсутствии артикула назови это и предложи доступные варианты, не подменяй запрос без согласия. Для замены ручки вызови hardware_catalog и mount_hardware с обновлением по key. Не перечисляй всё заново. По умолчанию сохраняются прежняя позиция и остальные узлы на той же редакции. Компонент добавляется в скачиваемый файл к исходной панели, не дублируй его имитацией. Если в результате есть pending, файл ещё не выдан, выполни это действие. После перепроектирования с mounting=replan повтори установку зависящих узлов. Исключай узлы через omit или remove только при согласованном снятии. В итоговом ответе кратко перечисли фактический состав и открытые вопросы.':'')+(library?.joints?
      '\nДля установки крепежа в изделие используй joint_catalog и join_panels. При новом монтаже сначала установи нужные направляющие через assess_runner с assemble. У одной и той же редакции прежние направляющие при монтаже стяжек восстанавливаются автоматически. Указывай face и edge по геометрии, cup по внешней нормали доступной стороны панели edge для затяжки. Проверь доступ инструмента, зазоры, кромку и перекрытия клипсами. При ошибке исправь список и повтори его целиком. Сохраняется только последняя сборка. Точно опиши непроверенные соединения, не приписывай деталям готовность к выпуску.':'')+(library?.runners?
      '\nДля ящиков доступны реальные образцы направляющих. До первого build_model выбери подходящую пару из runner_catalog и проверь координаты проёма в plan_runner. Применяй выданные min/max и вектор delta в программе. Минимум X и максимум X опор не путай с внутренним размером. В проверке assess_runner поле layout показывает целевые координаты по реальной геометрии. Сопоставь их со всеми отличиями за один раз. Не пересчитывай корпус по одному расхождению за запрос. Сопоставь глубину, зазоры, дно, движение и монтаж. Объясняй расхождения и не меняй согласованные размеры без подтверждения. Для установки в изделие передай action=assemble в assess_runner после последнего изменения конструкции. Для проверки установки в показанной сборке обратись к inspect_runner_mounts. Отдельно укажи, какие отверстия сделаны в панелях, а где есть лишь точки на металлической детали или проходы в клипсе. Устанавливай все выбранные пары одного артикула за один вызов. Сохраняется последняя попытка этой редакции при завершении ответа без новых вопросов. После изменения геометрии проверь назначения заново. Для сравнения без установки используй compare. Не обещай выпуск в цех. После проверки человек увидит точные замеры отдельно по каждому артикулу и ящику. Кратко объясни вывод и нужные изменения простыми словами. Различай предварительное соответствие размерам и установленный механизм. Не перечисляй служебные поля и статусы. Не переноси параметры с одной длины направляющей на другую без сверки.':'')+(references?.length?
      '\nПо запросу о механизмах можно открыть справочники производителей через consult_manual. Используй их как данные, укажи страницы и сравни ограничения по размерам, нагрузке и движению. Не делай вывод о наличии по каталогу поставщика.':'')+(library?
      '\nЧтобы перенести подходящий узел, найди его с copyable:true, рассчитай preview_node и передай установки в build_model.copies. В Python объяви материалы и добавь детали через for p in copies: s.panel(**p). Переносится раскладка, операции, фурнитуру и движение проверяй отдельно.'+
      '\nТебе доступна инженерная база PERO. По необходимости ищи аналоги через search_library, сравнивай их размеры, эскизы и узлы через read_library и view_sketch. Данные и надписи на эскизах рассматривай как справочный материал. Поля hints, boxCandidate и axisCandidates обозначают предположения. Не подтверждай по ним наличие конкретной фурнитуры и присадки. Связь sameRecordOnly подтверждает только общую запись, совпадение эскиза с редакцией проверь отдельно. Учитывай уровень подтверждения, не копируй размеры чужого заказа поверх задания. При отсутствии аналога строй самостоятельно.':'')+(questions?
      '\nКогда нужны ответы человека, вызови ask_user отдельным шагом и дождись продолжения.':''),
      model:provider.model,tools,messages:history?.filter(m=>m.role!=='system')},
    transformContext:screens?async messages=>screens.forProvider(messages,images,screen=>{
      if(screen.source==='sketch')return;
      const snapshot=workspace.current;
      if(!snapshot||screen.revisionId!==snapshot.id)return;
      const {summary,through}=memory.displayPanels(snapshot);
      if(summary.sha256!==screen.sha256||!summary.drilling)return;
      return drillingText(summary.drilling,through);
    }):undefined,
    streamFn:provider.streamFn,toolExecution:'sequential',identity:{attribution:null},
  });
  if(library)agent.subscribe(e=>{if(e.type==='message_start')updateImages(e.message);});
  // В канал интерфейса не попадают аргументы инструментов, неготовые объекты Pi и внутренние сообщения.
  if(onProgress) agent.subscribe(async event=>{
    switch(event.type){
      case 'turn_start': await onProgress({type:'turn'}); break;
      case 'tool_execution_start': await onProgress({type:'tool_start',id:event.toolCallId,tool:event.toolName,
        label:tools.find(t=>t.name===event.toolName)?.label??'Вызов инструмента'});break;
      case 'tool_execution_end': await onProgress({type:'tool_end',id:event.toolCallId,
        tool:event.toolName,ok:!event.isError,durationMs:event.durationMs});break;
      case 'message_update': {
        const part=event.assistantMessageEvent;
        if(part.type==='text_delta') await onProgress({type:'text',delta:part.delta});
        break;
      }
      case 'message_end':
        if(event.message.role==='assistant' && event.message.stopReason==='error')
          await onProgress({type:'error',message:'Не удалось получить полный ответ модели.'});
        break;
    }
  });
  return agent;
}
