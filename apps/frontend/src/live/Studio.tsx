import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Box, ChartColumn, House, LogOut, Moon, PanelLeft, PenTool, SquarePen, Sun, X } from 'lucide-react';
import { Home } from './Home';
import { Brand } from '../App';
import { Tool } from '../controls';
import { Chat } from './Chat';
import { Expenses } from './Expenses';
import { Sharing } from './Sharing';
import { SignIn } from './SignIn';
import { leaveStudio } from './invitation';
import { ItemsList } from './ItemsList';
import { Canvas } from './Canvas';
import {followMarker} from './state';
import {acceptCheckpoint,acceptPreview,checkpointUrl} from './assembly';
import {useStore} from '../app/data/store';
import {RequestError,errorText,itemsEndpoint,request} from '../app/data/client';
import {createWork,deriveWork,type WorkState} from '../app/data/work';
import type { AgentProfile, CaptureView, ItemSummary, LiveArtifact } from './types';
import './studio.css';
import './viewer.css';

const routes=['Главная','Просмотр','Создать'] as const;
type Page=typeof routes[number];
const icons=[House,Box,PenTool];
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
  const [tab,setTab]=useState<Exclude<Page,'Главная'>>('Создать');
  const [dark,setDark]=useState(readSetting('theme')==='dark');
  const [directory,setDirectory]=useState<Directory>();
  const {items=[],profiles=[],admin,team}=directory??{};
  const [profile,setProfile]=useState(readSetting('profile')??'');
  const [err,setErr]=useState('');
  const [filter,setFilter]=useState('');
  const [opened,setOpened]=useState<Selection>();
  const [readOnly,setReadOnly]=useState<boolean>();
  const [sharing,setSharing]=useState<ItemSummary>();
  const [expenses,setExpenses]=useState(false);
  const drawer=useRef<HTMLDialogElement>(null);
  const lookup=useRef<AbortController|null>(null);
  const signedIn=useRef<Principal|undefined>(undefined);
  const expire=useCallback((notice='Сеанс изменился. Войдите заново.')=>{
    const hadSession=!!signedIn.current;
    signedIn.current=undefined;
    lookup.current?.abort();
    drawer.current?.close();
    setDirectory(undefined);setOpened(undefined);setReadOnly(undefined);
    setSharing(undefined);setExpenses(false);setFilter('');setProfile('');
    setLeaveError('');
    // Ссылка из отчёта должна открыть нужную редакцию после первоначального входа.
    if(hadSession||!teamPage)history.replaceState(null,'',location.pathname);
    if(teamPage){setInvitation(notice);setTab('Создать');setErr('');}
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
      setProfile(prev=>data.profiles.some(p=>p.id===prev)?prev:data.profiles[0]?.id??'');
      const link=initialSelection(location.search);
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
    setLeaving(true);setLeaveError('');
    try{await leaveStudio();expire('');}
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
  const page:Page=!opened?'Главная':viewer?'Просмотр':tab;
  useEffect(()=>{
    if(directory&&!opened&&(location.search||location.hash))history.replaceState(null,'',location.pathname);
  },[directory,opened]);
  function choose(id:string,startRevision?:string){
    drawer.current?.close();
    if(id===opened?.id&&!expenses)return;
    setExpenses(false);
    const target=items.find(i=>i.id===id);
    setOpened(prev=>({id,startRevision,fresh:false,instance:(prev?.instance??0)+(expenses?1:0)}));
    setReadOnly(undefined);
    setTab(target?.access==='viewer'||!expenses&&page==='Просмотр'?'Просмотр':'Создать');
    history.replaceState(null,'','?item='+id+(startRevision?'&revision='+startRevision:''));
  }
  function create(mode:'Просмотр'|'Создать'='Создать'){
    drawer.current?.close();
    const id=crypto.randomUUID();
    setTab(mode);setReadOnly(undefined);
    setOpened({id,fresh:true,instance:0});
    history.replaceState(null,'',location.pathname);
  }
  function navigate(next:Page){
    if(next==='Главная'){
      drawer.current?.close();
      setOpened(undefined);setReadOnly(undefined);
      history.replaceState(null,'',location.pathname);
    }else if(!opened||next==='Создать'&&viewer)create(next);
    else setTab(next);
  }
  const browse=()=>{setFilter('');drawer.current?.showModal();void refresh();};
  const theme='app live'+(teamPage?' team':'')+(dark?' dark':'');
  if(teamPage&&invitation!==undefined)return <div className={theme}>
    <SignIn notice={invitation} onSuccess={()=>refresh(true)}/>
  </div>;
  if(!directory)return <div className={theme}>
    {err?<div className="live-error" role="alert">{err}<button onClick={()=>void refresh()}>Повторить</button></div>
      :<div className="loading">Открываем студию…</div>}
  </div>;
  const logo=<><Brand/>PERO <span>CAD</span></>;
  return <div className={theme}>
    <header className={'top'+(opened?'':' live-home-top')}>
      {opened?<button type="button" className="logo" aria-label="PERO CAD, на главную" onClick={()=>navigate('Главная')}>{logo}</button>
        :<div className="logo">{logo}</div>}
      {opened&&<nav aria-label="Разделы">{routes.map((r,i)=>{
        const Icon=icons[i];
        return <button key={r} aria-current={page===r?'page':undefined} onClick={()=>navigate(r)}><Icon size={16}/>{r}</button>;
      })}</nav>}
      <div className="system">
        {admin&&<Tool icon={ChartColumn} label="Расходы на ИИ" onClick={()=>setExpenses(true)}/>}
        <Tool icon={dark?Sun:Moon} label={dark?'Светлая тема':'Тёмная тема'} onClick={()=>setDark(!dark)}/>
        {teamPage&&team&&<Tool icon={LogOut} label="Выйти" onClick={()=>void signOut()} disabled={leaving}/>}
      </div>
    </header>
    {leaveError&&<div className="live-error" role="alert">{leaveError}<button onClick={()=>void signOut()}>Повторить выход</button></div>}
    {err&&<div className="live-error" role="alert">{err}<button onClick={()=>void refresh()}>Повторить</button></div>}
    {!opened&&<Home onView={()=>navigate('Просмотр')} onCreate={()=>create()}/>}
    {opened&&<div className="work-pane">
      <Work key={opened.id+'/'+opened.instance+'/'+initiallyReadOnly} id={opened.id} title={selected?.title}
        startRevision={opened.startRevision} startJob={opened.startJob} userId={directory.principal?.userId}
        fresh={opened.fresh&&!selected} initiallyReadOnly={initiallyReadOnly}
        onReadOnly={setReadOnly} onSessionLost={expire} onAccessLost={refresh} dark={dark} viewer={page==='Просмотр'}
        onBrowse={browse} onCreate={()=>create()} profiles={profiles} profile={profile}
        changeProfile={value=>{storeSetting('profile',value);setProfile(value);}}
        openChat={()=>navigate('Создать')}/>
    </div>}
    {opened&&<ItemsList dialogRef={drawer} items={items} filter={filter} onFilter={setFilter} currentId={opened.id}
      onChoose={choose} onClose={()=>drawer.current?.close()}
      onCreate={page!=='Просмотр'?()=>create():undefined}
      onShare={team?(i:ItemSummary)=>{drawer.current?.close();setSharing(i);}:undefined}/>}
    {team&&sharing&&<Sharing itemId={sharing.id} title={sharing.title} onClose={()=>setSharing(undefined)}/>}
    {admin&&expenses&&<Expenses onClose={()=>setExpenses(false)} onOpen={choose}/>}
  </div>;
}

type WorkProps={id:string;title?:string;dark:boolean;viewer:boolean;onBrowse:()=>void;onCreate:()=>void;
  initiallyReadOnly:boolean;onReadOnly:(v:boolean)=>void;fresh:boolean;startRevision?:string;startJob?:string;userId?:string;
  onSessionLost:()=>void;onAccessLost:()=>void;
  openChat:()=>void;profiles:AgentProfile[];profile:string;changeProfile:(v:string)=>void};
const whole=(s:WorkState)=>s;

function Work({id,title,dark,viewer:fromViewer,onBrowse,onCreate,openChat,profiles,profile,changeProfile,
  initiallyReadOnly,onReadOnly,fresh,startRevision,startJob,userId,onSessionLost,onAccessLost}:WorkProps){
  // Свойства и колбэки меняются каждую отрисовку: хранилище читает их свежие значения через ссылки.
  const latest=useRef({fromViewer,userId,profile,narrow:matchMedia('(max-width:760px)').matches});
  latest.current.fromViewer=fromViewer;latest.current.userId=userId;latest.current.profile=profile;
  const callbacks=useRef({onReadOnly,onSessionLost,onAccessLost});
  callbacks.current={onReadOnly,onSessionLost,onAccessLost};
  const capture=useRef<CaptureView|undefined>(undefined);
  const uploadInput=useRef<HTMLInputElement>(null);
  const [work]=useState(()=>createWork({id,startRevision,startJob,fresh,readOnly:initiallyReadOnly,
    userId:()=>latest.current.userId,narrow:()=>latest.current.narrow,viewer:()=>latest.current.fromViewer,
    capture:()=>capture.current,profile:()=>latest.current.profile,historyState:()=>history.state,
    onReadOnly:value=>callbacks.current.onReadOnly(value),onSessionLost:()=>callbacks.current.onSessionLost(),
    onAccessLost:()=>callbacks.current.onAccessLost()}));
  const s=useStore(work.state,whole);
  const d=useMemo(()=>deriveWork(s,{id,fromViewer}),[s,id,fromViewer]);
  const {viewer,recovery,workOnly,revision,working,editing,label,showing,pending,mountedUrl,
    inspection,inspected,file,canDownload,checkpoint,referenceUrls,otherAssembly}=d;
  const {events,revisions,active,pausedJobId:paused,sending,discarding,pins,hidden,width,view,imported,importError,importing,
    dragging,error,syncError,previewError,workError}=s;
  useEffect(()=>{work.start();return ()=>work.dispose();},[work]);
  useEffect(()=>{
    const mq=matchMedia('(max-width:760px)');
    const onResize=()=>{latest.current.narrow=mq.matches;work.set({narrow:mq.matches});};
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
    history.replaceState(marker,'','?'+params);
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
      work.set({previewError:{message:errorText(e),allowFile:e instanceof RequestError&&e.status===422}});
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
  return <>
    {(error||syncError)&&<div className="live-error" role="alert">
      {error||syncError}<button onClick={()=>{work.set(previous=>({error:'',loadKey:previous.loadKey+1}));work.refresh();}}>Обновить</button>
    </div>}
    {!working&&!viewer&&mountedUrl&&previewError&&<div className="live-error" role="alert">
      {previewError.message}
      <button type="button" onClick={()=>work.set(previous=>({previewAttempt:previous.previewAttempt+1}))}>Повторить загрузку</button>
      {previewError.allowFile&&canDownload&&<a href={mountedUrl+'/b3d'} download>Скачать B3D</a>}
    </div>}
    {checkpoint&&workError&&<div className="live-error" role="alert">
      {workError}<button type="button" onClick={()=>work.set(previous=>({workAttempt:previous.workAttempt+1}))}>Повторить загрузку</button>
    </div>}
    {file.mountPending&&<div className="live-parent" role="status">Монтаж не завершён. Можно продолжить в чате.</div>}
    <main className={'live-work'+(viewer||hidden?' hide-thread':'')}>
      {!s.readOnly&&!s.denied&&<aside className="live-panel" aria-label="Обсуждение" style={width?{width}:undefined}>
        <div className="desk-title">
          <Tool icon={PanelLeft} label="Изделия" onClick={onBrowse}/>
          <strong>{working?.title||d.current?.title||title||'Новое изделие'}</strong>
          <Tool icon={SquarePen} label="Новое изделие" onClick={onCreate}/>
          <Tool icon={X} label="Скрыть чат" onClick={()=>work.set({hidden:true})}/>
        </div>
        {working||recovery?null:editing&&label?<div className="live-parent" role="status">
          {pending?'Загружаем сборку ':'Правки к сборке '}
          {label} редакции {revisions.findIndex(r=>r.id===revision)+1}
          {otherAssembly&&(active?'. Выполним после текущего задания.':'. Вопросы агента относятся к другой сборке.')}
        </div>:d.pinned&&<div className="live-parent">Изменения создадут вариант от редакции {revisions.findIndex(r=>r.id===revision)+1}</div>}
        <Chat itemId={id} events={events} active={active} paused={!!paused} recovery={recovery}
          sending={sending||!!discarding} pins={pins} profiles={profiles}
          profile={profile} onProfile={changeProfile} onRemovePin={work.removePin}
          onSend={work.send} onStop={()=>void work.stopJob()} imageUrl={(msg,i)=>endpoint+'/'+id+'/images/'+encodeURIComponent(msg)+'/'+i}
          onPreview={viewer||recovery?undefined:work.chooseAssembly} assemblyJobId={working?undefined:showing?.jobId} otherAssembly={otherAssembly}
          inspection={inspected?{artifact:inspected,current:inspection,show:work.showPose}:undefined}
          onRevision={work.select} onView={work.view}
          version={revisions.findIndex(r=>r.id===revision)+1||undefined}
          partLabel={work.partLabel}/>
        <div className="live-resize" role="separator" aria-label="Ширина чата" aria-orientation="vertical"
          tabIndex={0} onPointerDown={e=>e.currentTarget.setPointerCapture(e.pointerId)}
          onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))work.set({width:Math.min(innerWidth*.54,Math.max(320,e.clientX))});}}
          onKeyDown={e=>{if(e.key==='ArrowRight'||e.key==='ArrowLeft')work.set({width:Math.min(innerWidth*.54,Math.max(320,
            (width??innerWidth*.305)+(e.key==='ArrowLeft'?-32:32)))});}}/>
      </aside>}
      <section className="live-visual" onDragOver={e=>{
        if(e.dataTransfer.types.includes('Files')){e.preventDefault();if(viewer)work.set({dragging:true});}
      }} onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node|null))work.set({dragging:false});}}
        onDrop={e=>{e.preventDefault();work.set({dragging:false});void work.upload(e.dataTransfer.files[0]);}}>
        {viewer&&<>
          <input type="file" hidden ref={uploadInput} aria-label="Файл B3D или SKP" accept=".b3d,.skp"
            onChange={e=>{void work.upload(e.target.files?.[0]);e.target.value='';}}/>
          {importError&&<div role="alert" className="upload-error">{importError}
            <button type="button" aria-label="Закрыть ошибку просмотра" onClick={()=>work.set({importError:''})}><X size={16}/></button>
          </div>}
          {(dragging||importing)&&<div className="upload-drop" role="status">
            <Box size={36}/>
            <strong>{importing?'Открываем файл…':'Перетащите модель сюда'}</strong>
            <span>БАЗИС B3D или SketchUp SKP</span>
            {importing&&<button onClick={work.cancelUpload}>Отменить</button>}
          </div>}
        </>}
        <Canvas itemId={viewer&&imported?imported.sha256:id} capture={viewer?undefined:capture}
          recoveryBlocked={recovery?.phase==='blocked'}
          inspection={inspection} onEndInspection={()=>work.set({pose:undefined})}
          artifact={viewer&&imported?imported:file.artifact} dark={dark}
          assembly={!workOnly&&!working&&d.requested&&label?{ref:d.requested,label,showing:!!showing,loading:pending}:undefined}
          working={working&&{stage:working.stage,jobId:working.jobId,checkpointSeq:working.checkpointSeq,paused:!!paused}}
          canPin={working||recovery?()=>false:showing?part=>!!d.current?.parts.some(p=>p.sourceId===part.sourceId&&p.id===part.id):undefined}
          loading={!working&&(workOnly?!!checkpoint&&!workError:pending||!d.requested&&!(viewer&&imported)&&!!revision&&!d.current&&!error)}
          active={active&&!(viewer&&imported)}
          revisions={viewer&&imported||recovery?[]:revisions} revisionId={viewer&&imported?imported.sha256:file.revisionId} onRevision={work.select}
          openFile={viewer?()=>uploadInput.current?.click():undefined} importing={importing}
          closingFile={viewer&&imported?()=>work.set({imported:undefined,importError:''}):undefined}
          onPin={pin=>{work.addPin(pin);showChat();}}
          downloadUrl={file.downloadUrl} requestedView={view} chatHidden={viewer||hidden}
          referenceUrls={referenceUrls} waitingForReply={events.at(-1)?.status==='questions'}
          viewer={viewer} onToggleChat={viewer?()=>{work.set({imported:undefined});onBrowse();}:hidden?showChat:()=>work.set({hidden:true})}/>
      </section>
    </main>
  </>;
}
