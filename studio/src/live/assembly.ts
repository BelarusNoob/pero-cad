import {parentToSend} from './state';
import type {AssemblyRef,EventRow,LiveArtifact,Revision} from './types';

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
  const history=events.slice().reverse();
  const turn=history.find(e=>e.kind==='start'||e.kind==='end');
  const matches=(e?:EventRow)=>e?.revisionId===selected.revisionId&&!e.assemblyCleared&&
    (e.hasAssembly?e.jobId:e.assemblyJobId)===selected.jobId;
  if(!turn||turn.assemblyCleared)return false;
  if(turn.kind==='end'&&(turn.status!=='questions'||turn.assemblyJobId))return matches(turn);
  if(turn.revisionId&&turn.revisionId!==selected.revisionId)return false;
  const start=turn.kind==='start'?turn:history.find(e=>e.kind==='start'&&e.jobId===turn.jobId);
  const input=start?.id?history.find(e=>e.kind==='input'&&e.id===start.id):undefined;
  if(input?.baseRevisionId)return input.baseRevisionId===selected.revisionId&&input.baseJobId===selected.jobId;
  // Если ход начат без отдельной базы, он продолжает последний результат.
  return matches(history.find(e=>e.seq<(start??turn).seq&&e.kind==='end'&&
    (e.status==='completed'||e.status==='questions')));
}

export function assemblyBase(versions:Revision[],revision:string|undefined,events:EventRow[],
  selected:AssemblyRef|undefined,continuing:boolean,automatic=false){
  if(!selected)return parentToSend(versions,revision,events);
  if(revision!==selected.revisionId||!assemblyFor(events,versions,revision,selected.jobId))
    throw Error('Выберите доступную сборку.');
  // Уточнения и ответы продолжают работу начатого хода без ответвления.
  const last=events.slice().reverse().find(e=>e.kind==='end');
  if((continuing||last?.status==='questions'||automatic&&last?.status==='completed')&&
    sameAssembly(events,selected))return;
  return {baseRevisionId:selected.revisionId,baseJobId:selected.jobId};
}

export type AssemblyView=LiveArtifact&AssemblyRef;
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
