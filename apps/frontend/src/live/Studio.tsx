import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react';
import { PanelLeft, SquarePen, X } from 'lucide-react';
import {Shell} from '../app/shell/Shell';
import {ChatPane,phonePane} from '../app/work/ChatPane';
import {availableItems,pageHash,readPage,type Page} from '../app/shell/route';
import {IconButton,Split} from '../app/ui';
import {MentionScope} from '../app/work/Mention';
import { Chat } from './Chat';
import {Profile} from '../app/pages/Profile';
import {initialFilters} from '../app/data/expenses';
import { SignIn } from './SignIn';
import { leaveStudio } from './invitation';
import {Items} from '../app/pages/Items';
import { Canvas } from './Canvas';
import {followMarker} from './state';
import {acceptCheckpoint,acceptPreview,checkpointUrl} from './assembly';
import {useStore} from '../app/data/store';
import {RequestError,errorText,itemsEndpoint,request} from '../app/data/client';
import {createWork,deriveWork,type WorkState} from '../app/data/work';
import type { AgentProfile, CaptureView, FindingFocus, ItemSummary, LiveArtifact } from './types';
import './studio.css';
import {Viewer} from '../app/work/Viewer';

const endpoint=itemsEndpoint;
const idPattern=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function valid(id:string|null){return id && idPattern.test(id)?id:undefined;}
function readSetting(k:string){try{return localStorage.getItem('pero.live.'+k);}catch{return null;}}
function storeSetting(k:string,value:string){try{localStorage.setItem('pero.live.'+k,value);}catch{/* Локальные настройки необязательны. */}}
type Principal={userId:string;admin:boolean};
type Directory={items:ItemSummary[];profiles:AgentProfile[];team:boolean;admin:boolean;principal?:Principal};
type Selection={id:string;fresh:boolean;startRevision?:string;startJob?:string;instance:number};
export function initialSelection(search:string):Selection|undefined{
  const params=new URLSearchParams(search);
  const id=valid(params.get('item'));
  if(!id)return;
  const startRevision=valid(params.get('revision'));
  return {id,fresh:false,startRevision,startJob:startRevision?valid(params.get('assembly')):undefined,
    instance:0};
}

export function Studio({teamPage=false}:{teamPage?:boolean}){
  const [invitation,setInvitation]=useState<string>();
  const [leaving,setLeaving]=useState(false);
  const [leaveError,setLeaveError]=useState('');
  const [page,setPage]=useState(()=>readPage(globalThis.location?.hash??''));
  const [dark,setDark]=useState(readSetting('theme')==='dark');
  const [directory,setDirectory]=useState<Directory>();
  const {profiles=[],admin,team}=directory??{};
  const items=useMemo(()=>availableItems(directory?.items??[],!!admin),[directory,admin]);
  const profile=profiles[0]?.id??'';
  const [err,setErr]=useState('');
  const [filter,setFilter]=useState('');
  const [opened,setOpened]=useState<Selection>();
  const [readOnly,setReadOnly]=useState<boolean>();
  const cabinet=page.panel==='items'?undefined:page.panel;
  const [expenseFilters,setExpenseFilters]=useState(initialFilters);
  const selectVersion=useRef<((id:string)=>void)|null>(null);
  const lookup=useRef<AbortController|null>(null);
  const signedIn=useRef<Principal|undefined>(undefined);
  const expire=useCallback((notice='Сеанс изменился. Войдите заново.')=>{
    const hadSession=!!signedIn.current;
    signedIn.current=undefined;
    lookup.current?.abort();
    setDirectory(undefined);setOpened(undefined);setReadOnly(undefined);
    setFilter('');setExpenseFilters(initialFilters);
    setLeaveError('');
    // Ссылка из отчёта должна открыть нужную редакцию после первоначального входа.
    if(hadSession||!teamPage){history.replaceState(null,'',location.pathname);setPage({viewer:false});}
    if(teamPage){setInvitation(notice);setErr('');}
    else setErr(notice);
  },[teamPage]);
  const refresh=useCallback(async(afterLogin=false)=>{
    lookup.current?.abort();
    lookup.current=new AbortController();
    const {signal}=lookup.current;
    try{
      const data=await request<Directory>(endpoint,{signal});
      if(signal.aborted)return;
      const prevUser=signedIn.current;
      if(teamPage&&(!data.team||!data.principal)){expire('Войдите по личному приглашению сотрудника.');return;}
      if(prevUser && (data.principal?.userId!==prevUser.userId || data.principal.admin!==prevUser.admin)){
        expire();return;
      }
      signedIn.current=data.principal;
      setInvitation(undefined);
      setDirectory(data);
      const link=initialSelection(location.search)??{id:crypto.randomUUID(),fresh:true,instance:0};
      setOpened(prev=>{
        if(!prev)return link;
        if(prev.fresh&&data.items.some(i=>i.id===prev.id))return {...prev,fresh:false};
        return prev;
      });
      setErr('');
    }catch(error){
      if(signal.aborted)return;
      if(teamPage&&error instanceof RequestError&&[401,403].includes(error.status)){
        expire(afterLogin?'Не удалось подтвердить вход. Проверьте, что браузер разрешает cookie.':
          signedIn.current?'Сеанс завершён. Войдите заново.':'');
        return;
      }
      if(error instanceof RequestError&&[401,403,404].includes(error.status))expire();
      if(afterLogin)setInvitation(undefined);
      setErr(errorText(error));
    }
  },[expire,teamPage]);
  async function signOut(){
    if(leaving)return;
    setLeaving(true);expire('');
    try{await leaveStudio();}
    catch(e){setLeaveError(errorText(e));}
    finally{setLeaving(false);}
  }
  // Смена приглашения в другой вкладке касается и открытых диалогов, даже у пустого изделия.
  const principal=directory?.principal;
  useEffect(()=>{
    if(!principal)return;
    const controller=new AbortController();
    const {signal}=controller;
    let busy=false;
    const check=async()=>{
      if(busy)return;
      busy=true;
      try{
        const who=await request<Principal>('studio-api/session',{signal});
        if(!signal.aborted&&(who.userId!==principal.userId||who.admin!==principal.admin))expire();
      }catch(e){
        if(!signal.aborted&&e instanceof RequestError&&[401,403].includes(e.status))expire();
      }finally{busy=false;}
    };
    const timer=window.setInterval(check,3500);
    window.addEventListener('focus',check);
    return ()=>{controller.abort();window.clearInterval(timer);window.removeEventListener('focus',check);};
  },[principal,expire]);
  useEffect(()=>{void refresh();return ()=>lookup.current?.abort();},[refresh]);
  useEffect(()=>{storeSetting('theme',dark?'dark':'light');},[dark]);

  const selected=items.find(i=>i.id===opened?.id);
  const initiallyReadOnly=!!opened&&!opened.fresh&&(!selected||selected.access==='viewer');
  useEffect(()=>setReadOnly(undefined),[initiallyReadOnly]);
  const viewer=readOnly??initiallyReadOnly;
  const viewing=viewer||page.viewer;
  function navigate(next:Page){
    history.replaceState(history.state,'',location.pathname+location.search+pageHash(next));
    setPage(next);
  }
  useEffect(()=>{
    const changed=()=>setPage(readPage(location.hash));
    window.addEventListener('hashchange',changed);
    return ()=>window.removeEventListener('hashchange',changed);
  },[]);
  const denied=useCallback((status:number)=>{
    if(status===401)expire();
    else void refresh();
  },[expire,refresh]);
  function choose(id:string,startRevision?:string){
    navigate({viewer:false});
    if(id===opened?.id){
      if(startRevision&&initialSelection(location.search)?.startRevision!==startRevision)selectVersion.current?.(startRevision);
      return;
    }
    setOpened(prev=>({id,startRevision,fresh:false,instance:(prev?.instance??0)+1}));
    setReadOnly(undefined);
    history.replaceState(null,'','?item='+id+(startRevision?'&revision='+startRevision:''));
  }
  function create(){
    const id=crypto.randomUUID();
    setPage({viewer:false});setReadOnly(undefined);
    setOpened({id,fresh:true,instance:0});
    history.replaceState(null,'',location.pathname);
  }
  const browse=()=>{navigate({viewer:page.viewer,panel:'items'});void refresh();};
  const theme='app live'+(teamPage?' team':'')+(dark?' dark':'');
  if(leaving||leaveError)return <div className={theme}>
    {leaving?<div role="status">Завершаем сеанс…</div>:<div className="live-error" role="alert">{leaveError}
      <button onClick={()=>void signOut()}>Повторить выход</button></div>}
  </div>;
  if(teamPage&&invitation!==undefined)return <div className={theme}>
    <SignIn notice={invitation} onSuccess={()=>refresh(true)}/>
  </div>;
  if(!directory||!opened)return <div className={theme}>
    {err?<div className="live-error" role="alert">{err}<button onClick={()=>void refresh()}>Повторить</button></div>
      :<div className="loading">Открываем студию…</div>}
  </div>;
  return <div className={theme}>
    <Shell items={items} id={opened.id} viewer={viewing} fresh={!cabinet&&opened.fresh} dark={dark}
      account={principal?.userId.replace(/^employee:/u,'')} onCreate={create} onRefresh={()=>void refresh()}
      onView={()=>navigate({viewer:!page.viewer})} onItems={browse} onChoose={choose} onTheme={()=>setDark(v=>!v)}
      onLeave={teamPage&&team?()=>void signOut():undefined}
      onProfile={()=>navigate({viewer:page.viewer,panel:'profile'})}
      onExpenses={admin?()=>navigate({viewer:page.viewer,panel:'expenses'}):undefined}>
    {err&&<div className="live-error" role="alert">{err}<button onClick={()=>void refresh()}>Повторить</button></div>}
    {team&&!opened.fresh&&!selected?<div hidden={!!cabinet} className="live-error" role="alert">Изделие недоступно.
      <button onClick={browse}>Мои изделия</button><button onClick={create}>Новое изделие</button>
    </div>:<div className="work-pane" hidden={!!cabinet}>
      <Work key={opened.id+'/'+opened.instance+'/'+initiallyReadOnly} id={opened.id} title={selected?.title}
        startRevision={opened.startRevision} startJob={opened.startJob} userId={directory.principal?.userId}
        fresh={opened.fresh&&!selected} initiallyReadOnly={initiallyReadOnly}
        onReadOnly={setReadOnly} onSessionLost={expire} onRefresh={refresh} dark={dark} viewer={viewing}
        onBrowse={browse} onCreate={create} profiles={profiles} profile={profile} selectVersion={selectVersion}
        openChat={()=>navigate({viewer:false})}/>
    </div>}
    {cabinet&&<Profile section={cabinet} admin={!!admin} dark={dark} profiles={profiles}
      name={principal?.userId.replace(/^employee:/u,'')??'Локальная студия'}
      onClose={()=>navigate({viewer:page.viewer})} onChange={panel=>navigate({viewer:page.viewer,panel})}
      onOpen={choose} onDenied={denied} onTheme={()=>setDark(v=>!v)}
      filters={expenseFilters} onFilters={setExpenseFilters}
      onLeave={teamPage&&team?()=>void signOut():undefined}/>}
    </Shell>
    {page.panel==='items'&&<Items items={items} admin={admin} filter={filter} onFilter={setFilter} currentId={opened.id}
      onChoose={choose} onClose={()=>navigate({viewer:page.viewer})} onCreate={create} onDenied={denied}/>}
  </div>;
}

type WorkProps={id:string;title?:string;dark:boolean;viewer:boolean;onBrowse:()=>void;onCreate:()=>void;
  initiallyReadOnly:boolean;onReadOnly:(v:boolean)=>void;fresh:boolean;startRevision?:string;startJob?:string;userId?:string;
  onSessionLost:()=>void;onRefresh:()=>void;selectVersion:Ref<(id:string)=>void>;
  openChat:()=>void;profiles:AgentProfile[];profile:string};
const whole=(s:WorkState)=>s;

function Work({id,title,dark,viewer:fromViewer,onBrowse,onCreate,openChat,profiles,profile,selectVersion,
  initiallyReadOnly,onReadOnly,fresh,startRevision,startJob,userId,onSessionLost,onRefresh}:WorkProps){
  // Свойства и колбэки меняются каждую отрисовку: хранилище читает их свежие значения через ссылки.
  const latest=useRef({fromViewer,userId,profile,narrow:matchMedia('(max-width:780px)').matches});
  latest.current.fromViewer=fromViewer;latest.current.userId=userId;latest.current.profile=profile;
  const callbacks=useRef({onReadOnly,onSessionLost,onRefresh});
  callbacks.current={onReadOnly,onSessionLost,onRefresh};
  const capture=useRef<CaptureView|undefined>(undefined);
  const uploadInput=useRef<HTMLInputElement>(null);
  const area=useRef<HTMLElement>(null);
  const beforeChat=useRef<(()=>void)|null>(null);
  const desktopHidden=useRef(false);
  const [work]=useState(()=>createWork({id,startRevision,startJob,fresh,readOnly:initiallyReadOnly,
    userId:()=>latest.current.userId,narrow:()=>latest.current.narrow,viewer:()=>latest.current.fromViewer,
    capture:()=>capture.current,profile:()=>latest.current.profile,historyState:()=>history.state,
    onReadOnly:value=>callbacks.current.onReadOnly(value),onSessionLost:()=>callbacks.current.onSessionLost(),
    onAccessLost:()=>callbacks.current.onRefresh()}));
  const s=useStore(work.state,whole);
  useImperativeHandle(selectVersion,()=>work.select,[work]);
  const d=useMemo(()=>deriveWork(s,{id,fromViewer}),[s,id,fromViewer]);
  const {viewer,recovery,workOnly,revision,working,editing,label,showing,pending,mountedUrl,
    inspection,inspected,file,checkpoint,referenceUrls,otherAssembly}=d;
  const {events,revisions,active,pausedJobId:paused,sending,discarding,pins,hidden,view,imported,importing,
    error,syncError,previewError,workError}=s;
  const [shownModel,setShownModel]=useState(false);
  const [finding,setFinding]=useState<FindingFocus>();
  const reviewed=!viewer&&!working&&!recovery&&file.artifact?.geometryReview?file.artifact:undefined;
  const reviewedSeq=reviewed&&revisions.find(r=>r.id===file.revisionId)?.seq;
  useLayoutEffect(()=>{
    if(finding&&(finding.artifact!==reviewed||inspection))setFinding(undefined);
  },[reviewed,finding,inspection]);
  const focusFinding=useCallback((next?:FindingFocus)=>{
    if(next&&next.artifact!==reviewed)return;
    setFinding(next);
    if(next)work.set(current=>({pose:undefined,hidden:current.narrow||current.hidden}));
  },[reviewed,work]);
  const findings=useMemo(()=>reviewed&&reviewedSeq?{artifact:reviewed,seq:reviewedSeq,onInspect:focusFinding}:undefined,
    [reviewed,reviewedSeq,focusFinding]);
  const chatInspection=useMemo(()=>inspected?{artifact:inspected,current:inspection,show:work.showPose}:undefined,
    [inspected,inspection,work]);
  const imageUrl=useCallback((msg:string,i:number)=>endpoint+'/'+id+'/images/'+encodeURIComponent(msg)+'/'+i,[id]);
  const partLabel=useCallback((part:string,revision:string)=>work.partLabel(part,revision),[work,s.artifact]);
  const geometry=!!file.artifact&&!viewer;
  // Между загрузками версий сохраняем рабочую область единственной сцены.
  useLayoutEffect(()=>{if(geometry)setShownModel(true);},[geometry]);
  const scene=viewer||geometry||shownModel;
  const mobile=phonePane(innerWidth,scene,viewer);
  const start=fresh&&!s.submitted;
  useEffect(()=>{work.start();return ()=>work.dispose();},[work]);
  useEffect(()=>{if(s.submitted&&fresh)onRefresh();},[s.submitted,fresh,onRefresh]);
  useEffect(()=>{
    const mq=matchMedia('(max-width:780px)');
    const onResize=()=>{
      if(mq.matches)desktopHidden.current=work.state.get().hidden;
      latest.current.narrow=mq.matches;
      work.set({narrow:mq.matches,hidden:mq.matches?false:desktopHidden.current});
    };
    latest.current.narrow=mq.matches;
    mq.addEventListener('change',onResize);
    return ()=>mq.removeEventListener('change',onResize);
  },[work]);
  useEffect(()=>{
    if(!s.loaded&&!s.submitted)return;
    const params=new URLSearchParams({item:id});
    if(revision)params.set('revision',revision);
    const jobId=d.previewJob;
    if(jobId)params.set('assembly',jobId);
    const marker=followMarker({itemId:id,userId,revisionId:revision,jobId},events,!viewer&&active&&s.following);
    history.replaceState(marker,'','?'+params+location.hash);
  },[id,userId,revision,d.previewJob,s.loaded,s.submitted,events,viewer,active,s.following]);
  const step=useRef(checkpoint);
  useLayoutEffect(()=>{step.current=checkpoint;},[checkpoint]);
  useEffect(()=>{
    if(workOnly||!revision||!revisions.length||viewer&&!!imported)return;
    const controller=new AbortController();
    work.set({error:''});
    void request<LiveArtifact>(d.url,{signal:controller.signal,cache:'no-store'}).then(value=>{
      if(controller.signal.aborted)return;
      for(const part of value.parts)work.labels.set(revision+'|'+part.sourceId,part.name);
      work.set({artifact:{id:revision,value,viewer}});
    }).catch(e=>{
      if(controller.signal.aborted)return;
      if(e instanceof RequestError&&e.status===401){work.sessionLost();return;}
      if(e instanceof RequestError&&[403,404].includes(e.status))work.accessLost();
      work.set({artifact:undefined,error:errorText(e)});
    });
    return ()=>controller.abort();
  },[revision,d.url,id,s.loadKey,!!revisions.length,viewer,imported,workOnly,work]);
  useLayoutEffect(()=>{
    if(s.preview||s.previewError)work.set({preview:undefined,previewError:undefined});
    if(!mountedUrl||!d.previewJob||!revision||!s.loaded)return;
    const controller=new AbortController();
    const {signal}=controller;
    const target={jobId:d.previewJob,revisionId:revision,sha256:d.previewSHA};
    void request<unknown>(mountedUrl+'/preview',{signal,cache:'no-store'}).then(data=>{
      if(signal.aborted)return;
      if(!acceptPreview(data,target))throw Error('Сборка не соответствует выбранному ответу.');
      work.set({preview:data});
    }).catch(e=>{
      if(signal.aborted)return;
      if(e instanceof RequestError&&e.status===401){work.sessionLost();return;}
      if(e instanceof RequestError&&e.status===403)work.accessLost();
      work.set({previewError:{message:errorText(e)}});
    });
    return ()=>controller.abort();
  },[mountedUrl,d.previewJob,d.previewSHA,revision,s.loaded,s.previewAttempt,work]);

  // Пока следующий этап в пути, не снимаем с экрана уже открытый вид
  // этого хода. При смене задания, выборе истории или завершении он гасится.
  const workUrl=checkpoint&&checkpointUrl(id,checkpoint);
  useEffect(()=>{
    const none=!workUrl||!checkpoint;
    if(s.workError||none&&s.workImage)work.set(previous=>({workError:'',workImage:none?undefined:previous.workImage}));
    if(none)return;
    // При остановке доступ к этапу может смениться без изменения URL.
    // Сохраняем уже загруженный вид, иначе повторяем чтение в статусе паузы.
    if(acceptCheckpoint(s.workImage,checkpoint))return;
    const controller=new AbortController();
    const {signal}=controller;
    const currentStep=()=>!signal.aborted&&step.current?.checkpointSeq===checkpoint.checkpointSeq&&
      step.current.jobId===checkpoint.jobId;
    void request<unknown>(workUrl,{signal,cache:'no-store'}).then(data=>{
      if(!currentStep())return;
      if(!acceptCheckpoint(data,checkpoint))throw Error('Рабочая версия не соответствует текущему заданию.');
      work.set({workImage:data});
    }).catch(e=>{
      if(!currentStep())return;
      if(e instanceof RequestError&&e.status===401){work.sessionLost();return;}
      if(e instanceof RequestError&&e.status===403){work.accessLost();return;}
      if(e instanceof RequestError&&[404,409].includes(e.status)&&!workOnly)return;
      work.set({workError:'Не удалось показать следующий этап работы.'});
    });
    return ()=>controller.abort();
  },[workUrl,s.workAttempt,workOnly,paused,work]);
  useLayoutEffect(()=>{
    if(s.pose&&!inspection)work.set({pose:undefined});
  },[s.pose,inspection,work]);
  function showChat(){openChat();work.set({hidden:false});}
  function openMention(target:string){
    if(viewer||recovery||!revisions.some(r=>r.id===target))return;
    setFinding(undefined);
    if(target!==revision||working)work.select(target);
    work.set(current=>({pose:undefined,hidden:current.narrow||current.hidden}));
  }
  return <>
    {(error||syncError)&&<div className="live-error" role="alert">
      {error||syncError}<button onClick={()=>{work.set(previous=>({error:'',loadKey:previous.loadKey+1}));work.refresh();}}>Обновить</button>
    </div>}
    {!working&&!viewer&&mountedUrl&&previewError&&<div className="live-error" role="alert">
      {previewError.message}
      <button type="button" onClick={()=>work.set(previous=>({previewAttempt:previous.previewAttempt+1}))}>Повторить загрузку</button>
    </div>}
    {checkpoint&&workError&&<div className="live-error" role="alert">
      {workError}<button type="button" onClick={()=>work.set(previous=>({workAttempt:previous.workAttempt+1}))}>Повторить загрузку</button>
    </div>}
    {file.mountPending&&<div className="live-parent" role="status">Монтаж не завершён. Можно продолжить в чате.</div>}
    <MentionScope revisionId={viewer||working?undefined:revision} onOpen={openMention}
      artifact={viewer||working||recovery?null:file.artifact} source={showing?d.current:undefined}>
    <main ref={area} className={'live-work'+(!scene?' before-model':viewer||hidden?' hide-thread':'')}>
      {mobile&&<ChatPane model={hidden} onModel={()=>work.set({hidden:true})}
        onChat={()=>{beforeChat.current?.();showChat();}}/>}
      {!s.readOnly&&!s.denied&&<aside className="live-panel" id="work-chat" aria-label="Обсуждение"
        role={mobile?'tabpanel':undefined} aria-labelledby={mobile?'work-chat-tab':undefined}>
        {!start&&<div className="desk-title">
          <IconButton icon={<PanelLeft size={17}/>} label="Изделия" onClick={onBrowse}/>
          <strong>{working?.title||d.current?.title||title||'Новое изделие'}</strong>
          <IconButton icon={<SquarePen size={17}/>} label="Новое изделие" onClick={onCreate}/>
          {scene&&!s.narrow&&<IconButton icon={<X size={17}/>} label="Скрыть чат" onClick={()=>work.set({hidden:true})}/>}
        </div>}
        {working||recovery?null:editing&&label?<div className="live-parent" role="status">
          {pending?'Загружаем сборку ':'Правки к сборке '}
          {label} версии {revisions.findIndex(r=>r.id===revision)+1}
          {otherAssembly&&(active?'. Выполним после текущего задания.':'. Вопросы агента относятся к другой сборке.')}
        </div>:d.pinned&&<div className="live-parent">Изменения создадут новую версию на основе версии {revisions.findIndex(r=>r.id===revision)+1}. Последующие версии сохранятся.</div>}
        <Chat fresh={start} itemId={id} events={events} active={active} paused={!!paused} recovery={recovery}
          findings={findings}
          stage={working?.stage} onShowModel={geometry&&s.narrow?()=>work.set({hidden:true}):undefined}
          sending={sending||!!discarding} pins={pins} profiles={profiles}
          profile={profile} onRemovePin={work.removePin}
          onSend={work.send} onStop={work.stopJob} imageUrl={imageUrl}
          onPreview={viewer||recovery?undefined:work.chooseAssembly} assemblyJobId={working?undefined:showing?.jobId} otherAssembly={otherAssembly}
          inspection={chatInspection}
          onRevision={work.select} onView={work.view}
          revisions={revisions} version={revisions.findIndex(r=>r.id===revision)+1||undefined}
          partLabel={partLabel}/>
        {scene&&<Split area={area} controls="work-chat"/>}
      </aside>}
      {scene&&<Viewer enabled={viewer} work={work} input={uploadInput} tabPanel={mobile}>
        <Canvas itemId={viewer&&imported?imported.sha256:id} capture={viewer?undefined:capture} beforeChat={beforeChat}
          finding={finding} onFocus={reviewed?focusFinding:undefined}
          recoveryBlocked={recovery?.phase==='blocked'}
          inspection={inspection} onEndInspection={()=>work.set({pose:undefined})}
          artifact={viewer&&imported?imported:file.artifact} dark={dark}
          assembly={!workOnly&&!working&&d.requested&&label?{ref:d.requested,label,showing:!!showing,loading:pending}:undefined}
          working={working&&{stage:working.stage,jobId:working.jobId,checkpointSeq:working.checkpointSeq,paused:!!paused}}
          canPin={working||recovery?()=>false:showing?part=>!!d.current?.parts.some(p=>p.sourceId===part.sourceId&&p.id===part.id):undefined}
          loading={!working&&(workOnly?!!checkpoint&&!workError:pending||!d.requested&&!(viewer&&imported)&&!!revision&&!d.current&&!error)}
          active={active&&!(viewer&&imported)}
          revisions={viewer&&imported||recovery?[]:revisions} revisionId={viewer&&imported?imported.sha256:file.revisionId} onRevision={work.select}
          openFile={viewer?()=>uploadInput.current?.click():undefined} createItem={viewer?onCreate:undefined} importing={importing}
          closingFile={viewer&&imported?()=>work.set({imported:undefined,importError:''}):undefined}
          onPin={pin=>{work.addPin(pin);showChat();}}
          events={events} requestedView={view} chatHidden={viewer||hidden}
          referenceUrls={referenceUrls} waitingForReply={events.at(-1)?.status==='questions'}
          viewer={viewer} onToggleChat={viewer?()=>{work.set({imported:undefined});onBrowse();}:hidden?showChat:()=>work.set({hidden:true})}/>
      </Viewer>}
    </main>
    </MentionScope>
  </>;
}
