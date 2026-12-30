import {parentToSend} from './state';
import type {AssemblyRef,CaptureView,EventRow,LiveArtifact,Revision} from './types';
import type {ScreenContext} from '../../agent/screen-types.js';

export const assemblyUrl=(itemId:string,jobId:string)=>
  'studio-api/items/'+encodeURIComponent(itemId)+'/jobs/'+encodeURIComponent(jobId)+'/runners';

// В одной редакции бывает несколько монтажных копий. Для автоматического
// показа нужно подтверждение архивирования. Для прежних ответов дополнительно
// проверяем успешную операцию и запрашиваем файл только по явному выбору.
export function assemblyFor(events:EventRow[],versions:Revision[],revision?:string,jobId?:string):AssemblyRef|undefined{
  if(!revision||!versions.some(v=>v.id===revision))return;
  // Консультация может продолжить работу с более ранней сборкой той же редакции.
  // В ней нет нового вложения, поэтому открываем исходное только по его номеру.
  const history=events.slice().reverse();
  const link=jobId===undefined?history.find(e=>e.kind==='end'&&e.revisionId===revision&&
    ((e.hasAssembly===true&&e.status==='completed')||
      ((e.assemblyJobId||e.assemblyCleared)&&(e.status==='completed'||e.status==='questions')))):undefined;
  if(link?.assemblyCleared)return;
  const source=jobId??(link?.hasAssembly?link.jobId:link?.assemblyJobId);
  if(!source)return;
  const row=history.find(e=>e.kind==='end'&&e.status==='completed'&&e.revisionId===revision&&e.jobId===source);
  if(row&&link&&!link.hasAssembly&&row.seq>=link.seq)return;
  if(!row?.jobId||row.hasAssembly===false||row.assemblyCleared||row.assemblyJobId)return;
  if(events.some(e=>e!==row&&e.kind==='end'&&e.jobId===row.jobId))return;
  if(row.hasAssembly!==true&&!events.some(e=>e.kind==='progress'&&e.jobId===row.jobId&&e.seq<row.seq&&
    e.activity?.type==='tool_end'&&e.activity.ok===true&&
    ['mount_hardware','join_panels','assess_runner'].includes(e.activity.tool??'')))return;
  return {revisionId:revision,jobId:row.jobId};
}

// В старом журнале нет признака готового вложения. Нумерация по ответам
// не выдаёт успешный замер за сборку и различает выдачи в одну секунду.
export function assemblyLabel(events:EventRow[],target:AssemblyRef){
  const closed=events.filter(e=>e.kind==='end'&&e.status==='completed'&&e.revisionId===target.revisionId);
  const legacy=closed.some(e=>e.hasAssembly===undefined&&!e.assemblyJobId&&!e.assemblyCleared);
  const source=legacy?closed:closed.filter(e=>e.hasAssembly);
  const index=source.findIndex(e=>e.jobId===target.jobId);
  return index<0?'из истории':(legacy?'из ответа №':'№')+(index+1);
}

// Если B ждёт своей очереди, окончание A не должно переключить экран или
// превратить следующее сообщение к B в уточнение по A.
export function followedEnd(events:EventRow[],updates:EventRow[],messageId?:string){
  if(!messageId)return updates.filter(e=>e.kind==='end').at(-1);
  const started=events.find(e=>e.kind==='start'&&e.id===messageId);
  return started?.jobId?updates.find(e=>e.kind==='end'&&e.jobId===started.jobId):undefined;
}

export function sameAssembly(events:EventRow[],selected:AssemblyRef){
  const inputs=new Map<string,EventRow>(),published=new Set<string>();
  let current=false,previous=false;
  for(const event of events){
    if(event.kind==='input'&&event.id)inputs.set(event.id,event);
    if(event.kind==='start'){
      const input=event.id&&inputs.get(event.id);
      current=input&&input.baseRevisionId?input.baseRevisionId===selected.revisionId&&
        input.baseJobId===selected.jobId:previous;
    }
    if(event.kind!=='end')continue;
    if(event.status==='completed'&&event.revisionId)published.add(event.revisionId);
    // Вопросы могут относиться к промежуточному эскизу, которого ещё нет
    // в опубликованных редакциях. В этом случае сохраняется ветка начала хода.
    if(event.assemblyCleared)current=false;
    else if(event.status==='questions'&&!event.assemblyJobId){
      if(event.revisionId&&published.has(event.revisionId)&&event.revisionId!==selected.revisionId)current=false;
    }else if(event.status!=='unknown'){
      current=event.revisionId===selected.revisionId&&
        (event.hasAssembly?event.jobId:event.assemblyJobId)===selected.jobId;
    }
    if(event.status==='completed'||event.status==='questions')previous=current;
  }
  return current;
}

export function assemblyBase(versions:Revision[],revision:string|undefined,events:EventRow[],
  selected:AssemblyRef|undefined,continuing:boolean,automatic=false,manualSketch=false){
  if(!selected)return parentToSend(versions,revision,events,manualSketch);
  if(revision!==selected.revisionId||!assemblyFor(events,versions,revision,selected.jobId))
    throw Error('Выберите доступную сборку.');
  // Уточнения и ответы продолжают работу начатого хода без ответвления.
  const last=events.slice().reverse().find(e=>e.kind==='end');
  if((continuing||last?.status==='questions'||last?.status==='unknown'||automatic&&last?.status==='completed')&&
    sameAssembly(events,selected))return;
  return {baseRevisionId:selected.revisionId,baseJobId:selected.jobId};
}

export type AssemblyView=LiveArtifact&AssemblyRef;
export type AssemblyChoice={target:AssemblyRef;show:boolean;automatic:boolean};

// У эскиза может быть сохранён монтаж. Его источник тот же, что у кнопки
// «Сборка». Явный выбор сотрудника имеет приоритет над последним ответом.
export function editingTarget(candidate?:AssemblyChoice,alternative?:AssemblyRef):AssemblyChoice|undefined{
  return candidate??(alternative?{target:alternative,show:false,automatic:false}:undefined);
}

type ScreenSelection={revisionId?:string;current:LiveArtifact|null;showing?:AssemblyView;
  candidate?:AssemblyChoice;capture?:CaptureView};
export function screenFor(events:EventRow[],{revisionId,current,showing,candidate,capture}:ScreenSelection):ScreenContext|undefined{
  if(!revisionId)return;
  const target=candidate?.target;
  if(target&&target.revisionId!==revisionId)throw Error('Выберите сборку текущей редакции.');
  const artifact=candidate?.show?showing:current;
  if(!artifact||!artifact.sha256||!/^[a-f0-9]{64}$/.test(artifact.sha256)||
      candidate?.show&&!acceptPreview(showing,candidate.target))
    throw Error('Дождитесь загрузки выбранной модели и повторите отправку.');
  const turnSeq=events.slice().reverse().find(e=>e.kind==='start'||e.kind==='end')?.seq??0;
  // Если холст скрыт или не готов, всё равно передаём проверяемую ссылку
  // на показанный файл. Кадр другого объекта брать нельзя.
  const frame=capture?.(artifact);
  return {revisionId,sha256:artifact.sha256,turnSeq,source:candidate?.show?'assembly':'sketch',
    ...(candidate?.show&&{jobId:candidate.target.jobId}),...(target&&{targetJobId:target.jobId}),
    ...(frame&&{frame})};
}

export function acceptPreview(value:unknown,target:AssemblyRef):value is AssemblyView{
  if(!value||typeof value!=='object')return false;
  const data=value as AssemblyView;
  const point=(vector:number[])=>Array.isArray(vector)&&vector.length===3&&vector.every(Number.isFinite);
  return data.revisionId===target.revisionId&&data.jobId===target.jobId&&data.sourceFormat==='b3d'&&
    typeof data.sha256==='string'&&/^[a-f0-9]{64}$/.test(data.sha256)&&(!target.sha256||data.sha256===target.sha256)&&
    typeof data.title==='string'&&typeof data.glb==='string'&&!!data.glb&&
    Array.isArray(data.parts)&&data.parts.length>0&&data.parts.every(p=>p&&typeof p.sourceId==='string'&&typeof p.id==='string')&&
    Array.isArray(data.motions)&&Array.isArray(data.issues)&&point(data.bounds?.min)&&point(data.bounds?.max);
}
