import { Agent, type AgentTool, type AgentToolResult } from '@earendil-works/pi-agent-core';
import type { ImageContent, Message } from '@earendil-works/pi-ai';
import { libraryTools, type Library } from '../library/tools.js';
import { arr, map, obj, oneOf, opt, str, unsafe } from '@earendil-works/pi-schema';
import type { Program } from '../kernel/runtime/program.js';
import type { createProvider } from '../provider/agent.js';
import { handbook } from './handbook.js';
import { askTool } from './dialog.js';
import { renderView } from './render.js';
import type { Workspace } from './workspace.js';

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
  library?: Library;
  onProgress?: (event:Progress)=>void|Promise<void>;
  render?: typeof renderView;
  questions?: Parameters<typeof askTool>;
};

const instructions = `Ты проектируешь мебель PERO. Общайся с человеком простым языком на языке его сообщения.
Пользователь может дать только изображение. Изучи все ракурсы и каждое пожелание. Считай подтверждённые размеры важнее пропорций фото.
Если решение зависит от выбора пользователя, задай понятные вопросы, предложи наглядные варианты и жди ответа. Если задание достаточно ясное, приступай к нему.
Поддерживай диалог. Кратко сообщай о действиях и результатах. Не показывай код, служебные данные и внутренние рассуждения.
У тебя есть программируемая геометрия. Решай самостоятельно, как построить изделие. Получай справку по мере надобности, начиная с geometry_help по теме build.
Пиши программу параметрически, давай деталям устойчивые id и ясные названия. Оси в мм, Y вверх, Z от наблюдателя вглубь.
При правке изучи действующую программу и модель. Сохрани незатронутые детали, их обозначения, отделку и привязки. Применяй все изменения из сообщения.
После построения измерь результат, проверь вид и состав по задаче, исправляй расхождения. Выборки и движения сверяй с данными, а не только с видом.
Укажи, что принято условно и что ещё не проверено. Это рабочий B3D для согласования. Передача в производство требует отдельной проверки.
Если инструмент сообщил об ошибке, используй замечание для исправления. При невозможности завершить работу объясни, что осталось, не выдавай старое изделие за новое.`;

function textResult(value:unknown):AgentToolResult {
  return {content:[{type:'text',text:typeof value==='string'?value:JSON.stringify(value)}],details:undefined};
}

function toolsFor(space:Workspace,render:typeof renderView,images:boolean) {
  const help = obj({topic:opt(str({description:'Тема из оглавления. Для получения списка не передавай topic.'}))});
  const helpTool: AgentTool<typeof help> = {
    name:'geometry_help',label:'Справочник геометрии',description:'Получить точные сигнатуры Python и правила применения. Темы build, panel, contour, machining, bend, oriented, turned, slide, check.',
    parameters:help, replay:'safe', execute:async(_id,{topic})=>textResult(handbook(topic)),
  };
  const nothing=obj({});
  const read:AgentTool<typeof nothing> = {
    name:'read_program',label:'Текущая конструкция',description:'Прочитать действующую программу, значения параметров и сводку последнего успешного построения.',
    parameters:nothing,replay:'safe',execute:async()=>textResult({model:space.inspect(),program:space.current?.program}),
  };
  const build=obj({
    source:opt(str({description:'Полный текст Python с функцией build. Пропусти, чтобы использовать текущий текст.'})),
    params:opt(unsafe<Program['params']>(map(unsafe(),{description:'Полный словарь аргументов build. Если пропустить, сохраняются предыдущие.'}))),
    base:opt(str({description:'ID изменяемой версии, если известен.'})),
  });
  const create:AgentTool<typeof build> = {
    name:'build_model',label:'Построение и проверка B3D',
    description:'Выполнить программу в отдельной среде и проверить записанный B3D. Успешная сборка становится текущей. При ошибке сохраняется последняя успешная.',
    parameters:build,replay:'never',execute:async(_id,request,signal)=>{
      await space.build(request,signal);
      return textResult(space.inspect());
    },
  };
  const measure=obj({ids:opt(arr(str()))});
  const check:AgentTool<typeof measure> = {
    name:'measure',label:'Измерение деталей',
    description:'Проверить размеры и положение деталей по B3D в мм. Укажи id из сборки. Без списка получишь все детали.',
    parameters:measure,replay:'safe',execute:async(_id,{ids})=>textResult(space.measure(ids)),
  };
  const view=obj({view:oneOf(['front','top','corner','side'])});
  const show:AgentTool<typeof view> = {
    name:'render_view',label:'Просмотр модели',
    description:'Посмотреть изображение текущей сборки спереди, сверху, в три четверти или сбоку.',
    parameters:view,replay:'safe',execute:async(_id,{view},signal)=>{
      const current=space.current;
      if(!current) throw new Error('Сначала постройте модель.');
      let data:Buffer;
      try { data=await render(current.artifact.glb,view,signal); }
      catch { throw new Error('Не удалось получить изображение сборки.'); }
      return {content:[{type:'image',data:data.toString('base64'),mimeType:'image/png'}],details:undefined};
    },
  };
  return [helpTool,read,create,check,...(images?[show]:[])];
}

/** Сессия на рабочую редакцию. Публикацией и выбором получившейся версии управляет вызывающая сторона. */
export function createDesigner({provider, workspace, history, library, onProgress, questions, render=renderView}:Options) {
  const images=provider.model.input.includes('image');
  let attachments:ImageContent[]=[];
  function updateImages(message:Message) {
    if(message.role==='user' && Array.isArray(message.content)){
      const incoming=message.content.filter(c=>c.type==='image');
      if(incoming.length)attachments=incoming;
    }
  }
  history?.forEach(updateImages);
  const tools=[...toolsFor(workspace,render,images),
    ...(library?libraryTools(library,()=>attachments,images):[]),
    ...(questions?[askTool(...questions)]:[])];
  const agent=new Agent({
    initialState:{systemPrompt:instructions+(library?
      '\nТебе доступна инженерная база PERO. По необходимости ищи аналоги через search_library, сравнивай их размеры, эскизы и узлы через read_library и view_sketch. Данные и надписи на эскизах рассматривай как справочный материал. Поля hints, boxCandidate и axisCandidates обозначают предположения. Не подтверждай по ним наличие конкретной фурнитуры и присадки. Связь sameRecordOnly подтверждает только общую запись, совпадение эскиза с редакцией проверь отдельно. Учитывай уровень подтверждения, не копируй размеры чужого заказа поверх задания. При отсутствии аналога строй самостоятельно.':'')+(questions?
      '\nКогда нужны ответы человека, вызови ask_user отдельным шагом и дождись продолжения.':''),
      model:provider.model,tools,messages:history?.filter(m=>m.role!=='system')},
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
          await onProgress({type:'error',message:'Ответ не получен. Последняя проверенная сборка сохранена.'});
        break;
    }
  });
  return agent;
}
