import {createStore,type Store} from './store.js';
import {RequestError,errorText,request,itemsEndpoint} from './client.js';
import {followMarker,mergeUpdates,prepareSend,recoverFollow} from '../../live/state.js';
import {recoveryFor,recoveryScreen,resumeRequest,type Recovery} from '../../live/recovery.js';
import {acceptCheckpoint,acceptPreview,activeCheckpoint,assemblyBase,assemblyFor,assemblyLabel,assemblyUrl,
  checkpointUrl,editingTarget,followedEnd,itemFile,mountPending,revisionUrl,revisionView,sameAssembly,screenFor,validModel,workingPreview,
  type AssemblyChoice,type AssemblyView,type Checkpoint,type RevisionView,type ScreenSelection,type WorkingView} from '../../live/assembly.js';
import {conversation} from '../../live/ChatThread.js';
import type {AssemblyRef,CaptureView,CanvasProps,EventRow,Input,Inspection,LiveArtifact,Pin,Revision} from '../../live/types.js';

/** Состояние одного изделия: журнал и ход работы, выбранная версия, экран, файлы и обмен с сервером. */
export type WorkState={
  // Журнал изделия и ход работы
  events:EventRow[];loaded:boolean;active:boolean;pausedJobId:string|undefined;revisions:Revision[];
  readOnly:boolean;denied:boolean;syncError:string;submitted:boolean;
  // Выбранная версия, сборка и отслеживаемый ход
  chosen:string|undefined;assembly:AssemblyChoice|undefined;manual:boolean;following:boolean|string;
  // Экран
  hidden:boolean;narrow:boolean;pins:Pin[];view:CanvasProps['requestedView']|undefined;pose:Inspection|undefined;
  // Файлы изделия
  artifact:RevisionView|undefined;error:string;loadKey:number;
  preview:AssemblyView|undefined;previewError:{message:string}|undefined;previewAttempt:number;
  workImage:WorkingView|undefined;workError:string;workAttempt:number;
  imported:LiveArtifact|undefined;importing:boolean;importError:string;dragging:boolean;
  // Обмен с сервером
  sending:boolean;discarding:string|undefined;
};

export type Detail={events:EventRow[];revisions:Revision[];active:boolean;pausedJobId?:string;access?:'owner'|'editor'|'viewer'|'admin'};

/** Значения компонента, которые хранилище читает при каждом решении. */
export type WorkInput={
  id:string;
  startRevision?:string;startJob?:string;
  /** Чистый лист: опрос начинается только после первого сообщения. */
  fresh:boolean;
  /** Изделие открыто по ссылке только на просмотр. */
  readOnly?:boolean;
  userId?():string|undefined;
  narrow():boolean;
  viewer():boolean;
  capture():CaptureView|undefined;
  profile():string;
  historyState():unknown;
  onReadOnly(value:boolean):void;onSessionLost():void;onAccessLost():void;
};

export type Derived={
  viewer:boolean;recovery:Recovery|undefined;workOnly:boolean;revision:string|undefined;
  current:ReturnType<typeof revisionView>;candidate:AssemblyChoice|undefined;editing:AssemblyChoice|undefined;
  requested:AssemblyRef|undefined;previewJob:string|undefined;previewSHA:string|undefined;showing:AssemblyView|undefined;
  pending:boolean;label:string|undefined;mountedUrl:string|undefined;url:string;
  checkpoint:Checkpoint|undefined;working:WorkingView|undefined;display:ScreenSelection;
  fromHistory:boolean;canDownload:boolean;file:ReturnType<typeof itemFile>;
  inspected:AssemblyView|undefined;inspection:Inspection|undefined;pinned:boolean;
  activeImageId:string|undefined;waiting:number|undefined;otherAssembly:boolean;
  referenceUrls:string[]|undefined;
};

export const initialWork=():WorkState=>({
  events:[],loaded:false,active:false,pausedJobId:undefined,revisions:[],readOnly:false,denied:false,syncError:'',submitted:false,
  chosen:undefined,assembly:undefined,manual:false,following:false,
  hidden:false,narrow:false,pins:[],view:undefined,pose:undefined,
  artifact:undefined,error:'',loadKey:0,preview:undefined,previewError:undefined,previewAttempt:0,
  workImage:undefined,workError:'',workAttempt:0,imported:undefined,importing:false,importError:'',dragging:false,
  sending:false,discarding:undefined,
});

/** Всё, что компонент показывает или чем управляет, вычисляется из состояния чистой функцией. */
export function deriveWork(s:WorkState,{id,fromViewer}:{id:string;fromViewer:boolean}):Derived{
  const viewer=fromViewer||s.readOnly||s.denied;
  const recovery=viewer?undefined:recoveryFor(s.events,s.pausedJobId,s.active);
  const workOnly=!!recovery?.checkpoint||recovery?.phase==='blocked';
  const revision=s.chosen??s.revisions.at(-1)?.id;
  const current=revisionView(revision,viewer,s.artifact);
  const unfinished=!viewer&&mountPending(s.events,revision);
  const candidate=!viewer&&s.assembly&&s.assembly.target.revisionId===revision&&(!unfinished||!s.assembly.automatic)?s.assembly:undefined;
  const editing=viewer?undefined:editingTarget(candidate,assemblyFor(s.events,s.revisions,revision));
  const requested=editing?.target;
  const previewJob=requested?.jobId;
  const previewSHA=requested?.sha256;
  const showing=requested&&acceptPreview(s.preview,requested)?s.preview:undefined;
  const pending=!!requested&&!showing&&!s.previewError;
  const label=requested&&assemblyLabel(s.events,requested);
  const mountedUrl=previewJob&&!workOnly?assemblyUrl(id,previewJob):undefined;
  const url=revision?revisionUrl(id,revision,viewer):'';
  const checkpoint=recovery?recovery.checkpoint:activeCheckpoint(s.events,s.active&&!viewer,s.following);
  const working=recovery&&recovery.phase!=='active'
    ?(checkpoint&&acceptCheckpoint(s.workImage,checkpoint)?s.workImage:undefined)
    :workingPreview(checkpoint,s.workImage)??(recovery?.held&&acceptCheckpoint(s.workImage,recovery.held)?s.workImage:undefined);
  const display:ScreenSelection={revisionId:revision,current:workOnly?null:current,showing:workOnly?undefined:showing,
    candidate:editing,working,mountPending:!workOnly&&unfinished};
  const fromHistory=!recovery&&s.active&&s.manual&&!s.following;
  // Текущий журнал не содержит независимого допуска к выдаче байтов этой сборки.
  // Готовность монтажа и выбор в истории не дают такого разрешения.
  const canDownload=false;
  const file=itemFile(id,display,canDownload);
  // Отчёт может догрузиться после выбора другой редакции. Только явный выбор
  // пары в отчёте действующей сборки устанавливает положение её механизмов.
  const inspected=!viewer&&!recovery&&!working&&showing===file.artifact?showing:undefined;
  const inspection=s.pose?.artifact===inspected?s.pose:undefined;
  const pinned=!!revision&&s.revisions.at(-1)?.id!==revision;
  const {activeImageId,waiting}=conversation(s.events);
  const otherAssembly=fromHistory||!recovery&&!working&&(s.active||waiting!==undefined)&&(editing?!sameAssembly(s.events,editing.target):
    !!revision&&s.manual&&s.revisions.some(v=>v.id===revision)&&
    !!assemblyBase(s.revisions,revision,s.events,undefined,true,false,true));
  const lastPhoto=activeImageId?s.events.find(e=>e.kind==='input'&&e.id===activeImageId):undefined;
  const referenceUrls=lastPhoto?.input?.images?.map(img=>itemsEndpoint+'/'+id+'/images/'+encodeURIComponent(lastPhoto.id!)+'/'+img.index);
  return {viewer,recovery,workOnly,revision,current,candidate,editing,requested,previewJob,previewSHA,showing,pending,label,mountedUrl,url,
    checkpoint,working,display,fromHistory,canDownload,file,inspected,inspection,pinned,activeImageId,waiting,otherAssembly,referenceUrls};
}

export type WorkStore={
  state:Store<WorkState>;
  /** Названия деталей по версиям заполняются при чтении файла версии. */
  labels:Map<string,string>;
  /** Запускает опрос журнала (для чистого листа — после первого сообщения). */
  start():void;
  /** Останавливает опрос, отменяет таймер и загрузку файла просмотра. */
  dispose():void;
  /** Перечитывает изделие немедленно. */
  refresh():void;
  /** Производные величины для текущего состояния. */
  derive():Derived;
  set(patch:Partial<WorkState>|((previous:WorkState)=>Partial<WorkState>)):void;
  followTo(value:boolean|string):void;
  select(revision:string,target?:AssemblyRef):void;
  chooseAssembly(target:AssemblyRef):void;
  send(input:Input,mode:'now'|'queue'):Promise<void>;
  stopJob():Promise<void>;
  showPose(value:Inspection):void;
  addPin(pin:Pin):void;
  removePin(pin:Pin):void;
  view(mode:NonNullable<CanvasProps['requestedView']>['mode']):void;
  upload(file:File|undefined):Promise<void>;
  cancelUpload():void;
  partLabel(part:string,revision:string):string;
  sessionLost():void;
  accessLost():void;
};

const samePin=(a:Pin,b:Pin)=>a.revisionId===b.revisionId&&a.partId===b.partId;

/** Хранилище изделия: опрос журнала, решения о версии и сборке, отправка и остановка — вне React. */
export function createWork(input:WorkInput):WorkStore{
  const {id,startRevision,startJob}=input;
  const base=itemsEndpoint+'/'+id;
  const state=createStore<WorkState>({...initialWork(),chosen:startRevision,manual:!!startRevision,narrow:input.narrow(),readOnly:!!input.readOnly});
  const labels=new Map<string,string>();
  const selection={current:0};
  let retry:ReturnType<typeof prepareSend>|undefined;
  let accessLost=false;
  let transfer:AbortController|null=null;
  // Перезапуск опроса не отменяет отправку. Закрытие изделия или потеря прав отменяют её результат.
  let generation=0;
  let disposed=false;
  let controller:AbortController|undefined;
  let timer:ReturnType<typeof setTimeout>|undefined;

  const viewer=()=>input.viewer()||state.get().readOnly||state.get().denied;
  const derive=()=>deriveWork(state.get(),{id,fromViewer:input.viewer()});
  const set=(patch:Partial<WorkState>|((previous:WorkState)=>Partial<WorkState>))=>
    state.set(previous=>({...previous,...(typeof patch==='function'?patch(previous):patch)}));

  function forgetChat(next:WorkState){
    generation++;
    retry=undefined;
    labels.clear();
    next.sending=false;next.discarding=undefined;next.pose=undefined;next.workError='';
    next.events=[];next.pins=[];next.active=false;next.pausedJobId=undefined;next.following=false;
    next.assembly=undefined;next.preview=undefined;next.previewError=undefined;next.workImage=undefined;
  }
  // Опрос меняет состояние одним переходом: подписчики видят согласованную картину и перерисовываются один раз.
  function commit(next:WorkState){
    const previous=state.get();
    for(const key of Object.keys(next) as (keyof WorkState)[])if(next[key]!==previous[key]){state.set(next);return;}
  }
  function accept(data:Detail,after:number){
    const previous=state.get();
    const next={...previous};
    const limited=data.access==='viewer';
    if(limited&&!previous.readOnly){
      forgetChat(next);
      next.artifact=undefined;next.error='';
    }
    next.readOnly=limited;
    input.onReadOnly(limited);
    accessLost=false;
    next.denied=false;
    const merged=limited?next.events:mergeUpdates(previous.events,data.events);
    next.syncError='';
    next.events=merged;
    next.loaded=true;
    next.active=!limited&&data.active;
    next.pausedJobId=limited?undefined:data.pausedJobId;
    if(previous.discarding!==data.pausedJobId)next.discarding=undefined;
    if(previous.revisions.length!==data.revisions.length)next.revisions=data.revisions;
    const resume=!limited&&data.events.length?recoveryFor(merged,data.pausedJobId,data.active):undefined;
    if(resume){
      // При отказе от продолжения возвращаем ту же выдачу исходной ветки,
      // даже если у этой редакции уже есть более поздние варианты.
      const source=resume.origin;
      if(source&&data.revisions.some(r=>r.id===source.revisionId)){
        const target=assemblyFor(merged,data.revisions,source.revisionId,source.jobId);
        next.chosen=source.revisionId;
        next.assembly=target?{target,automatic:false}:undefined;
        next.manual=true;
      }
      next.following=resume.messageId??false;
      if(data.events.some(e=>e.kind==='end'&&e.jobId===data.pausedJobId)){
        next.hidden=false;next.pins=[];retry=undefined;
      }
    }else if(!after&&!limited&&selection.current===0){
      const rev=startRevision??data.revisions.at(-1)?.id;
      const initial=startJob&&rev?{revisionId:rev,jobId:startJob}:assemblyFor(merged,data.revisions,rev);
      const history=input.historyState();
      const resumed=recoverFollow(history,{itemId:id,userId:input.userId?.(),revisionId:startRevision,jobId:startJob},merged);
      if(initial)next.assembly={target:initial,automatic:!!resumed||!startRevision};
      if(resumed){next.following=resumed;next.manual=false;}
      else if(data.active&&!startRevision&&!(history as {studioFollow?:unknown}|null)?.studioFollow)next.following=true;
    }
    if(data.events.length&&next.following&&(!data.active||after>0||typeof next.following==='string')){
      const queued=typeof next.following==='string'?next.following:undefined;
      const end=followedEnd(merged,data.events,queued);
      if(end?.revisionId&&(end.status==='completed'||end.status==='questions'&&end.assemblyCleared)){
        next.chosen=end.revisionId;
        next.manual=false;
        const source=end.hasAssembly?end.jobId:end.assemblyJobId;
        const target=source&&!limited?assemblyFor(merged,data.revisions,end.revisionId,source):undefined;
        if(end.assemblyCleared||end.mountPending)next.assembly=undefined;
        else if(target)next.assembly={target,automatic:true};
        else if(previous.assembly?.target.revisionId!==end.revisionId)next.assembly=undefined;
      }
      if((end&&queued)||!data.active)next.following=false;
    }else if(!after&&!data.events.length)next.hidden=false;
    commit(next);
  }
  function fail(error:unknown){
    const next={...state.get()};
    if(error instanceof RequestError&&[401,403,404].includes(error.status)){
      forgetChat(next);
      next.artifact=undefined;next.revisions=[];next.chosen=undefined;next.error='';
      next.denied=true;
      input.onReadOnly(true);
      if(error.status===401)input.onSessionLost();
      else if(!accessLost){accessLost=true;input.onAccessLost();}
    }
    next.syncError=errorText(error);
    commit(next);
  }
  async function read(signal:AbortSignal){
    let delay=2700;
    try{
      const after=state.get().events.at(-1)?.seq??0;
      const data=await request<Detail>(base+'?after='+after,{signal});
      if(signal.aborted)return;
      accept(data,after);
      if(data.active)delay=650;
    }catch(e){
      if(signal.aborted)return;
      fail(e);
    }finally{if(!signal.aborted)timer=setTimeout(()=>void read(signal),delay);}
  }
  function haltPolling(){
    controller?.abort();
    controller=undefined;
    clearTimeout(timer);
  }
  function restart(){
    if(disposed)return;
    haltPolling();
    start();
  }
  function start(){
    // Чистый лист: изделие ещё не создано, опрос начинается после первого сообщения.
    disposed=false;
    if(controller||input.fresh&&!state.get().submitted)return;
    controller=new AbortController();
    void read(controller.signal);
  }

  async function send(text:Input,mode:'now'|'queue'){
    if(disposed||state.get().denied||state.get().readOnly)throw Error('Нет доступа к изменению изделия.');
    if(state.get().sending||state.get().discarding)throw new Error('Сообщение уже отправляется.');
    const operation=generation;
    const initialSelection=selection.current;
    set({sending:true,error:''});
    try{
      const s=state.get();
      const d=derive();
      if(d.recovery?.phase==='waiting'||d.recovery?.phase==='blocked')throw Error('Состояние задания изменилось. Обновите изделие.');
      const continuing=s.active&&(mode==='now'||!!s.following);
      const profile=input.profile();
      const envelope=d.recovery&&s.pausedJobId
        ?resumeRequest(s.events,s.pausedJobId,text,profile,{working:d.working,capture:input.capture(),previous:retry})
        :d.recovery?prepareSend({input:text,mode,profile},()=>undefined,retry,
          ()=>recoveryScreen(d.recovery,d.working,input.capture()))
        :prepareSend({input:text,mode,profile,resumeJobId:s.pausedJobId},
          ()=>assemblyBase(s.revisions,d.revision,s.events,d.editing?.target,continuing,d.editing?.automatic,s.manual,d.fromHistory),
          retry,()=>{
            if(!input.fresh&&!s.loaded)throw Error('Дождитесь загрузки изделия.');
            return screenFor(s.events,{...d.display,capture:input.capture()});
          });
      retry=envelope;
      try{
        await request(base+'/messages',{method:'POST',body:envelope.body});
      }catch(error){
        if(operation!==generation)return;
        if(error instanceof RequestError&&error.status>=400&&error.status<500)throw error;
        // Если ответ потерялся, сверяем уже отправленный номер. Повторного POST нет.
        const after=state.get().events.at(-1)?.seq??0;
        const detail=await request<Detail>(base+'?after='+after).catch(e=>{
          if(e instanceof RequestError&&(e.status===401||e.status===403))throw e;
          return undefined;
        });
        if(operation!==generation)return;
        const received=(event:EventRow)=>event.kind==='input'&&event.id===envelope.id;
        if(!state.get().events.some(received)&&!detail?.events.some(received))throw error;
      }
      if(operation!==generation)return;
      retry=undefined;
      set(s1=>({submitted:true,pins:[],active:true,following:
        initialSelection===selection.current?(d.working&&mode==='now'&&s1.following?s1.following:envelope.id):s1.following}));
      restart();
    }catch(e){
      if(operation!==generation)return;
      if(e instanceof RequestError&&[401,403,404].includes(e.status)){fail(e);throw e;}
      if(e instanceof RequestError&&e.status===409){retry=undefined;restart();}
      set({error:errorText(e,'send')});
      throw e;
    }finally{if(operation===generation)set({sending:false});}
  }
  async function stopJob(){
    const s=state.get();
    if(disposed||s.denied||s.readOnly||s.sending||s.discarding||derive().recovery?.phase==='waiting')return;
    const operation=generation;
    if(s.pausedJobId)set({discarding:s.pausedJobId});
    try{
      await request(base+'/stop',{method:'POST',body:s.pausedJobId?JSON.stringify({discardJobId:s.pausedJobId}):undefined});
      if(operation!==generation)return;
      if(s.pausedJobId){retry=undefined;set({following:false});}
      restart();
    }catch(e){
      if(operation!==generation)return;
      if(e instanceof RequestError&&[401,403,404].includes(e.status)){fail(e);return;}
      set({discarding:undefined,error:errorText(e,'stop')});restart();
    }
  }
  function select(revision:string,target?:AssemblyRef){
    if(derive().recovery)return;
    const s=state.get();
    selection.current++;
    const next:WorkState={...s,pose:undefined,following:false,manual:true,workImage:undefined,chosen:revision};
    if(s.previewError)next.previewAttempt=s.previewAttempt+1;
    retry=undefined;
    const chosenFile=target??assemblyFor(s.events,s.revisions,revision);
    next.assembly=chosenFile?{target:chosenFile,automatic:false}:undefined;
    next.hidden=s.narrow||s.hidden;
    if(revision!==deriveWork(s,{id,fromViewer:false}).revision)next.pins=[];
    state.set(next);
  }
  function chooseAssembly(target:AssemblyRef){
    const s=state.get();
    if(viewer()||!assemblyFor(s.events,s.revisions,target.revisionId,target.jobId))return;
    select(target.revisionId,target);
  }
  async function upload(file:File|undefined){
    if(!file||!viewer()||transfer)return;
    const format=file.name.split('.').at(-1)?.toLowerCase();
    if(!file.name.includes('.')||(format!=='b3d'&&format!=='skp')){
      set({importError:'Поддерживаются файлы БАЗИСа (.b3d) и SketchUp (.skp).'});return;
    }
    if(!file.size||file.size>250*1024*1024){set({importError:'Выберите непустой файл размером до 250 МиБ.'});return;}
    const operation=new AbortController();
    transfer=operation;
    set({importError:'',importing:true});
    try{
      const response=await fetch('studio-api/view/'+format,{method:'POST',headers:{
        'content-type':'application/octet-stream','x-pero-request':'1'},body:file,signal:operation.signal});
      if(!response.ok)throw new RequestError(response.status,'Файл не открылся.');
      const data:unknown=await response.json();
      if(!validModel(data)||data.sourceFormat!==format)throw new RequestError(422,'Нет доступной модели.');
      if(!operation.signal.aborted)set({imported:{...data,title:file.name.slice(0,-4)||data.title,
        motions:format==='skp'?[]:data.motions}});
    }catch(error){
      if(operation.signal.aborted)return;
      if(error instanceof RequestError&&error.status===401){input.onSessionLost();return;}
      const status=error instanceof RequestError?error.status:0;
      set({importError:status===413?'Размер файла превышает 250 МиБ.':
        status===422?'Проверьте содержимое файла '+format.toUpperCase()+' и поддержку его версии.':
        status===503?'Хранилище студии временно недоступно. Повторите попытку позже.':
        status?errorText(error):'Не удалось получить модель. Проверьте подключение и повторите попытку.'});
    }finally{
      if(transfer===operation){set({importing:false});transfer=null;}
    }
  }
  return{
    state,labels,start,refresh:restart,derive,set,
    dispose(){
      disposed=true;generation++;
      haltPolling();transfer?.abort();
      if(state.get().sending||state.get().discarding)set({sending:false,discarding:undefined});
    },
    followTo(value){set({following:value});},
    select,chooseAssembly,send,stopJob,
    showPose(value:Inspection){
      if(value.artifact!==derive().inspected)return;
      set(value===state.get().pose?{}:{pose:value,...(state.get().narrow?{hidden:true}:{})});
    },
    addPin(pin){state.set(s=>s.pins.some(v=>samePin(v,pin))?s:{...s,pins:s.pins.concat(pin)});},
    removePin(pin){state.set(s=>({...s,pins:s.pins.filter(v=>!samePin(v,pin))}));},
    view(mode){set(s=>({view:{mode,seq:(s.view?.seq??0)+1},hidden:s.narrow?true:s.hidden}));},
    upload,cancelUpload(){
      if(!transfer)return;
      transfer.abort();transfer=null;
      set({importing:false,dragging:false});
    },
    partLabel:(part,revision)=>labels.get(revision+'|'+part)??'Выбранная деталь',
    sessionLost(){input.onSessionLost();},
    accessLost(){if(!accessLost){accessLost=true;input.onAccessLost();}},
  };
}
