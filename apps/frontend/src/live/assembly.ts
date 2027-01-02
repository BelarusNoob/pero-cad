import {parentToSend} from './state';
import type {AssemblyRef,CaptureView,EventRow,LiveArtifact,Revision} from './types';
import type {ScreenContext,WorkStage} from '../../../../studio/agent/screen-types.js';

export const assemblyUrl=(itemId:string,jobId:string)=>
  'studio-api/items/'+encodeURIComponent(itemId)+'/jobs/'+encodeURIComponent(jobId)+'/runners';

function confirmed(events:EventRow[],revision:string,source:string,before=Infinity):AssemblyRef|undefined{
  const row=events.find(e=>e.kind==='end'&&e.status==='completed'&&e.revisionId===revision&&e.jobId===source);
  if(!row?.jobId||row.seq>=before||row.hasAssembly===false||row.assemblyCleared||row.assemblyJobId||row.mountPending)return;
  if(events.some(e=>e!==row&&e.kind==='end'&&e.jobId===row.jobId))return;
  if(row.hasAssembly!==true&&!events.some(e=>e.kind==='progress'&&e.jobId===row.jobId&&e.seq<row.seq&&
    e.activity?.type==='tool_end'&&e.activity.ok===true&&
    ['mount_hardware','join_panels','assess_runner'].includes(e.activity.tool??'')))return;
  return {revisionId:revision,jobId:row.jobId};
}

// Консультация сама по себе не заканчивает перепроектирование. Перенос
// подтверждает монтаж лишь при наличии исходной выдачи этой же редакции.
export function mountPending(events:EventRow[],revision?:string):boolean{
  if(!revision)return false;
  for(let i=events.length-1;i>=0;i--){
    const e=events[i];
    if(e.kind!=='end'||e.revisionId!==revision||!(e.status==='completed'||e.status==='questions'))continue;
    if(e.assemblyCleared||e.status==='completed'&&e.hasAssembly&&e.jobId)return false;
    if(e.mountPending)return true;
    if(e.assemblyJobId&&confirmed(events,revision,e.assemblyJobId,e.seq))return false;
  }
  return false;
}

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
      ((e.assemblyJobId||e.assemblyCleared||e.mountPending)&&(e.status==='completed'||e.status==='questions')))):undefined;
  if(link?.assemblyCleared||link?.mountPending)return;
  const source=jobId??(link?.hasAssembly?link.jobId:link?.assemblyJobId);
  if(!source)return;
  return confirmed(events,revision,source,link?.assemblyJobId?link.seq:undefined);
}

// В старом журнале нет признака готового вложения. Нумерация по ответам
// не выдаёт успешный замер за сборку и различает выдачи в одну секунду.
export function assemblyLabel(events:EventRow[],target:AssemblyRef){
  const closed=events.filter(e=>e.kind==='end'&&e.status==='completed'&&e.revisionId===target.revisionId);
  const legacy=closed.some(e=>e.hasAssembly===undefined&&!e.assemblyJobId&&!e.assemblyCleared&&!e.mountPending);
  const source=legacy?closed:closed.filter(e=>e.hasAssembly);
  const index=source.findIndex(e=>e.jobId===target.jobId);
  return index<0?'из истории':(legacy?'из ответа №':'№')+(index+1);
}

// Если B ждёт своей очереди, окончание A не должно переключить экран или
// превратить следующее сообщение к B в уточнение по A.
export function followedEnd(events:EventRow[],updates:EventRow[],messageId?:string){
  if(!messageId)return updates.filter(e=>e.kind==='end').at(-1);
  const joined=events.find(e=>e.kind==='input'&&e.id===messageId)?.join;
  const jobId=joined??events.find(e=>e.kind==='start'&&e.id===messageId)?.jobId;
  return jobId?updates.find(e=>e.kind==='end'&&e.jobId===jobId):undefined;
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
    if(event.assemblyCleared||event.status==='completed'&&event.mountPending)current=false;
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
  selected:AssemblyRef|undefined,continuing:boolean,automatic=false,manualSketch=false,fromHistory=false){
  if(!selected){
    const base=parentToSend(versions,revision,events,manualSketch);
    return fromHistory?revision:base;
  }
  if(revision!==selected.revisionId||!assemblyFor(events,versions,revision,selected.jobId))
    throw Error('Выберите доступную сборку.');
  // Уточнения и ответы продолжают работу начатого хода без ответвления.
  const last=events.slice().reverse().find(e=>e.kind==='end');
  if(!fromHistory&&(continuing||last?.status==='questions'||last?.status==='unknown'||automatic&&last?.status==='completed')&&
    sameAssembly(events,selected))return;
  return {baseRevisionId:selected.revisionId,baseJobId:selected.jobId};
}

export type AssemblyView=LiveArtifact&AssemblyRef;
export type AssemblyChoice={target:AssemblyRef;automatic:boolean};
export type Checkpoint={revisionId:string;jobId:string;checkpointSeq:number;stage:WorkStage};
export type WorkingView=LiveArtifact&Checkpoint;

// История может содержать несколько результатов одной редакции. Явная
// ссылка сохраняет именно выбранную выдачу, даже при новых событиях.
export function editingTarget(candidate?:AssemblyChoice,alternative?:AssemblyRef):AssemblyChoice|undefined{
  return candidate??(alternative?{target:alternative,automatic:false}:undefined);
}

export const checkpointUrl=(itemId:string,ref:Checkpoint)=>
  'studio-api/items/'+encodeURIComponent(itemId)+'/jobs/'+encodeURIComponent(ref.jobId)+'/checkpoints/'+ref.checkpointSeq;

// Запрос в очереди следует за своим start, а не за уже выполняющимся соседом.
// Старые checkpoint без известных этапов не имеют доступного изображения.
export function activeCheckpoint(events:EventRow[],active:boolean,follow:boolean|string):Checkpoint|undefined{
  if(!active||!follow)return;
  let latest:Checkpoint|undefined;
  for(let i=events.length-1;i>=0;i--){
    const event=events[i];
    if(event.kind==='end'||event.kind==='stop')return;
    if(event.kind==='start'){
      if(!event.jobId)return;
      if(typeof follow==='string'&&event.id!==follow&&
         !events.some(e=>e.kind==='input'&&e.id===follow&&e.join===event.jobId))return;
      return latest?.jobId===event.jobId?latest:undefined;
    }
    if(!latest&&event.kind==='checkpoint'&&event.jobId&&event.revisionId&&event.stage){
      latest={jobId:event.jobId,revisionId:event.revisionId,stage:event.stage,checkpointSeq:event.seq};
    }
  }
}

export function validModel(value:unknown):value is LiveArtifact{
  if(!value||typeof value!=='object')return false;
  const data=value as LiveArtifact;
  const point=(vector:number[])=>Array.isArray(vector)&&vector.length===3&&vector.every(Number.isFinite);
  return typeof data.sha256==='string'&&/^[a-f0-9]{64}$/.test(data.sha256)&&
    typeof data.title==='string'&&typeof data.glb==='string'&&!!data.glb&&
    Array.isArray(data.parts)&&data.parts.length>0&&data.parts.every(p=>p&&typeof p.sourceId==='string'&&typeof p.id==='string')&&
    Array.isArray(data.motions)&&Array.isArray(data.issues)&&point(data.bounds?.min)&&point(data.bounds?.max);
}

export function acceptPreview(value:unknown,target:AssemblyRef):value is AssemblyView{
  const data=value as AssemblyView;
  return validModel(value)&&data.revisionId===target.revisionId&&data.jobId===target.jobId&&
    data.sourceFormat==='b3d'&&(!target.sha256||data.sha256===target.sha256);
}

export function acceptCheckpoint(value:unknown,ref:Checkpoint):value is WorkingView{
  const data=value as WorkingView;
  return validModel(value)&&data.sourceFormat!=='skp'&&data.revisionId===ref.revisionId&&
    data.jobId===ref.jobId&&data.checkpointSeq===ref.checkpointSeq&&data.stage===ref.stage;
}

// Во время загрузки следующего этапа на экране остаётся последний проверенный
// кадр этого же хода. Поздний ответ приниматься вместо запрошенного не должен.
export function workingPreview(target?:Checkpoint,loaded?:WorkingView){
  if(!target||!loaded||target.jobId!==loaded.jobId||loaded.checkpointSeq>target.checkpointSeq)return;
  if(loaded.checkpointSeq<target.checkpointSeq||acceptCheckpoint(loaded,target))return loaded;
}

export type ScreenSelection={revisionId?:string;current:LiveArtifact|null;showing?:AssemblyView;
  candidate?:AssemblyChoice;capture?:CaptureView;working?:WorkingView;mountPending?:boolean};

export function revisionUrl(itemId:string,revisionId:string,viewer:boolean){
  return 'studio-api/items/'+encodeURIComponent(itemId)+'/revisions/'+encodeURIComponent(revisionId)+(viewer?'/display':'');
}
export type RevisionView={id:string;viewer:boolean;value:LiveArtifact};
export function revisionView(revisionId:string|undefined,viewer:boolean,artifact?:RevisionView){
  return revisionId&&artifact?.id===revisionId&&artifact.viewer===viewer?artifact.value:null;
}

export function itemFile(itemId:string,{revisionId,current,showing,candidate,working,mountPending}:ScreenSelection,canDownload:boolean){
  if(working)return {artifact:working,revisionId:working.revisionId};
  const target=candidate?.target;
  if(mountPending&&!target&&revisionId&&current)return {artifact:current,revisionId,mountPending:true as const};
  const artifact=target?target.revisionId===revisionId&&acceptPreview(showing,target)?showing:null:current;
  const url=target?assemblyUrl(itemId,target.jobId):revisionId&&revisionUrl(itemId,revisionId,false);
  return {artifact,revisionId,downloadUrl:artifact&&revisionId&&canDownload?url+'/b3d':undefined};
}

export function screenFor(events:EventRow[],{revisionId,current,showing,candidate,capture,working}:ScreenSelection):ScreenContext|undefined{
  const turnSeq=events.slice().reverse().find(e=>e.kind==='start'||e.kind==='end')?.seq??0;
  if(working){
    if(!workingPreview(activeCheckpoint(events,true,true),working))throw Error('Рабочая модель изменилась. Обновите вид.');
    return {source:'working',jobId:working.jobId,checkpointSeq:working.checkpointSeq,revisionId:working.revisionId,
      sha256:working.sha256,turnSeq,frame:capture?.(working)};
  }
  if(!revisionId)return;
  const target=candidate?.target;
  if(target&&target.revisionId!==revisionId)throw Error('Выберите сборку текущей редакции.');
  const artifact=target?showing:current;
  if(!artifact||!artifact.sha256||!/^[a-f0-9]{64}$/.test(artifact.sha256)||target&&!acceptPreview(showing,target))
    throw Error('Дождитесь загрузки выбранной модели и повторите отправку.');
  const frame=capture?.(artifact);
  return {revisionId,sha256:artifact.sha256,turnSeq,source:target?'assembly':'sketch',
    ...(target&&{jobId:target.jobId,targetJobId:target.jobId}),...(frame&&{frame})};
}
