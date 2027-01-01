import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Box, ChartColumn, House, LogOut, Moon, PanelLeft, PenTool, Search, SquarePen, Sun, UsersRound, X } from 'lucide-react';
import { Brand } from '../App';
import { Tool } from '../controls';
import { Chat } from './Chat';
import { Expenses } from './Expenses';
import { Sharing } from './Sharing';
import { SignIn } from './SignIn';
import { leaveStudio } from './invitation';
import { conversation } from './ChatThread';
import { Canvas } from './Canvas';
import {followMarker,mergeUpdates,prepareSend,recoverFollow} from './state';
import {recoveryFor,recoveryScreen,resumeRequest} from './recovery';
import {acceptCheckpoint,acceptPreview,activeCheckpoint,assemblyBase,assemblyFor,assemblyLabel,assemblyUrl,
  checkpointUrl,editingTarget,followedEnd,itemFile,mountPending,revisionUrl,revisionView,sameAssembly,screenFor,workingPreview,
  type AssemblyChoice,type AssemblyView,type RevisionView,type WorkingView} from './assembly';
import type {CaptureView,Inspection} from './types';
import type { AgentProfile, AssemblyRef, CanvasProps, EventRow, Input, ItemSummary, LiveArtifact, Pin, Revision } from './types';
import './studio.css';
import './viewer.css';

const routes=['Главная','Просмотр','Создание'] as const;
type Page=typeof routes[number];
const icons=[House,Box,PenTool];
const endpoint='studio-api/items';
class RequestError extends Error {
  constructor(readonly status:number,message:string){super(message);}
}
const idPattern=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function valid(id:string|null){return id && idPattern.test(id)?id:undefined;}
function errorText(e:unknown){return e instanceof Error ? e.message : 'Не удалось получить ответ от студии.';}
async function request<T>(url:string,options:RequestInit={}):Promise<T>{
  let result:Response;
  try {result=await fetch(url,{...options,headers:{'X-Pero-Request':'1',...(options.body?{'content-type':'application/json'}:{})}});}
  catch{throw new Error('Нет связи со студией. Проверьте подключение.');}
  const parsed=await result.json().catch(()=>null);
  if(!result.ok || !parsed)throw new RequestError(result.status,parsed?.error||'Студия не ответила. Попробуйте ещё раз.');
  return parsed;
}
type Detail={events:EventRow[];revisions:Revision[];active:boolean;pausedJobId?:string;access?:ItemSummary['access']};
const equal=(a:Pin,b:Pin)=>a.revisionId===b.revisionId&&a.partId===b.partId;
function readSetting(k:string){try{return localStorage.getItem('pero.live.'+k);}catch{return null;}}
function storeSetting(k:string,value:string){try{localStorage.setItem('pero.live.'+k,value);}catch{/* Локальные настройки необязательны. */}}

type Principal={userId:string;admin:boolean};
type Directory={items:ItemSummary[];profiles:AgentProfile[];team:boolean;admin:boolean;principal?:Principal};
type Selection={id:string;fresh:boolean;startRevision?:string;startJob?:string;instance:number};
function initialSelection(items:ItemSummary[]):Selection{
  const params=new URLSearchParams(location.search);
  const target=valid(params.get('item'));
  const last=valid(readSetting('last'));
  const id=target??items.find(i=>i.id===last)?.id??items[0]?.id;
  const startRevision=target?valid(params.get('revision')):undefined;
  return {id:id??crypto.randomUUID(),fresh:!id,startRevision,startJob:startRevision?valid(params.get('assembly')):undefined,
    instance:0};
}

function Preview({item}:{item:ItemSummary}){
  const [unavailable,setUnavailable]=useState(false);
  return <span className="live-preview">
    {item.revisionId&&!unavailable
      ? <img loading="lazy" alt="" src={endpoint+'/'+item.id+'/revisions/'+item.revisionId+'/thumbnail'} onError={()=>setUnavailable(true)}/>
      : <Box size={18}/>}
  </span>;
}

export function Studio({teamPage=false}:{teamPage?:boolean}){
  const [invitation,setInvitation]=useState<string>();
  const [leaving,setLeaving]=useState(false);
  const [leaveError,setLeaveError]=useState('');
  const [tab,setTab]=useState<Page>('Создание');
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
    storeSetting('last','');
    // Ссылка из отчёта должна открыть нужную редакцию после первоначального входа.
    if(hadSession||!teamPage)history.replaceState(null,'',location.pathname);
    if(teamPage){setInvitation(notice);setTab('Создание');setErr('');}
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
      setOpened(prev=>{
        if(!prev)return initialSelection(data.items);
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
  const page=viewer&&tab==='Создание'?'Просмотр':tab;
  function choose(id:string,startRevision?:string){
    drawer.current?.close();
    if(id===opened?.id&&!expenses)return;
    setExpenses(false);
    const target=items.find(i=>i.id===id);
    setOpened(prev=>({id,startRevision,fresh:false,instance:(prev?.instance??0)+(expenses?1:0)}));
    setReadOnly(undefined);
    setTab(target?.access==='viewer'?'Просмотр':expenses?'Создание':page);
    storeSetting('last',id);
    history.replaceState(null,'','?item='+id+(startRevision?'&revision='+startRevision:''));
  }
  function create(){
    drawer.current?.close();
    const id=crypto.randomUUID();
    setTab('Создание');setReadOnly(undefined);
    setOpened({id,fresh:true,instance:0});
    history.replaceState(null,'',location.pathname);
  }
  function navigate(next:Page){
    if(next==='Создание'&&viewer)create();
    else setTab(next);
  }
  const browse=()=>{setFilter('');drawer.current?.showModal();void refresh();};
  const shown=items.filter(i=>i.title.toLowerCase().includes(filter.trim().toLowerCase()));
  const theme='app live'+(teamPage?' team':'')+(dark?' dark':'');
  if(teamPage&&invitation!==undefined)return <div className={theme}>
    <SignIn notice={invitation} onSuccess={()=>refresh(true)}/>
  </div>;
  if(teamPage&&!directory)return <div className={theme}>
    {err?<div className="live-error" role="alert">{err}<button onClick={()=>void refresh()}>Повторить</button></div>
      :<div className="loading">Открываем студию…</div>}
  </div>;
  const logo=<><Brand/>PERO <span>CAD</span></>;
  return <div className={theme}>
    <header className="top">
      {teamPage?<a className="logo" href="/" title="К основному интерфейсу" aria-label="К основному интерфейсу PERO CAD">{logo}</a>
        :<div className="logo">{logo}</div>}
      <nav aria-label="Разделы">{routes.map((r,i)=>{
        const Icon=icons[i];
        return <button key={r} aria-current={page===r?'page':undefined} onClick={()=>navigate(r)}><Icon size={16}/>{r}</button>;
      })}</nav>
      <div className="system">
        {directory&&!team&&<span className="prototype">Локальная студия</span>}
        {admin&&<Tool icon={ChartColumn} label="Расходы на ИИ" onClick={()=>setExpenses(true)}/>}
        <Tool icon={dark?Sun:Moon} label={dark?'Светлая тема':'Тёмная тема'} onClick={()=>setDark(!dark)}/>
        {teamPage&&team&&<Tool icon={LogOut} label="Выйти" onClick={()=>void signOut()} disabled={leaving}/>}
      </div>
    </header>
    {leaveError&&<div className="live-error" role="alert">{leaveError}<button onClick={()=>void signOut()}>Повторить выход</button></div>}
    {err&&<div className="live-error" role="alert">{err}<button onClick={()=>void refresh()}>Повторить</button></div>}
    {page==='Главная'&&<main className="home"><div>
      <h1>Мебель PERO</h1>
      <div className="home-links">{routes.slice(1).map((r,i)=>{
        const Icon=icons[i+1];
        return <button key={r} onClick={()=>navigate(r)}><Icon/><ArrowUpRight/><strong>{r}</strong>
          <span>{i?'Покажите эскиз или расскажите, какую мебель вы хотите.':'Откройте сохранённое изделие, проверьте размеры и движение.'}</span></button>;
      })}</div>
    </div></main>}
    {!directory&&!err&&<div className="loading">Открываем студию…</div>}
    {directory&&opened&&<div className="work-pane" hidden={page==='Главная'}>
      <Work key={opened.id+'/'+opened.instance+'/'+initiallyReadOnly} id={opened.id} title={selected?.title}
        startRevision={opened.startRevision} startJob={opened.startJob} userId={directory.principal?.userId}
        fresh={opened.fresh&&!selected} initiallyReadOnly={initiallyReadOnly}
        onReadOnly={setReadOnly} onSessionLost={expire} onAccessLost={refresh} dark={dark} viewer={page==='Просмотр'}
        onBrowse={browse} onCreate={create} profiles={profiles} profile={profile}
        changeProfile={value=>{storeSetting('profile',value);setProfile(value);}}
        openChat={()=>navigate('Создание')}/>
    </div>}
    <dialog className="live-list" ref={drawer} aria-labelledby="live-list-heading" onClick={e=>{if(e.target===drawer.current)drawer.current?.close();}}>
      <div>
        <header><h2 id="live-list-heading">Изделия</h2><Tool icon={X} label="Закрыть список" onClick={()=>drawer.current?.close()}/></header>
        <label><Search size={16}/><input autoFocus value={filter} onChange={e=>setFilter(e.target.value)}
          placeholder="Поиск по изделиям" aria-label="Поиск по изделиям"/></label>
        {page!=='Просмотр'&&<button className="live-create" onClick={create}><SquarePen size={16}/>Новое изделие</button>}
        <section>
          {shown.map(i=><div key={i.id} className="live-item">
            <button className="live-select" onClick={()=>choose(i.id)} aria-current={i.id===opened?.id?'true':undefined}>
              <Preview key={i.revisionId} item={i}/>
              <span className="live-caption">
                <strong title={i.title}>{i.title}</strong>
                <small>{new Date(i.updatedAt).toLocaleDateString('ru-RU')}
                  {i.access==='viewer'&&<span>Только просмотр</span>}
                  {i.access==='editor'&&<span>Можно изменять</span>}
                </small>
              </span>
            </button>
            {team&&(i.access==='owner'||i.access==='admin')&&
              <button className="live-share" aria-label={'Доступ к изделию «'+i.title+'»'}
                onClick={()=>{drawer.current?.close();setSharing(i);}}><UsersRound size={16}/><span>Доступ</span></button>}
          </div>)}
          {!shown.length&&<p>{items.length?'Ничего не найдено':'Здесь появятся созданные изделия.'}</p>}
        </section>
      </div>
    </dialog>
    {team&&sharing&&<Sharing itemId={sharing.id} title={sharing.title} onClose={()=>setSharing(undefined)}/>}
    {admin&&expenses&&<Expenses onClose={()=>setExpenses(false)} onOpen={choose}/>}
  </div>;
}

type WorkProps={id:string;title?:string;dark:boolean;viewer:boolean;onBrowse:()=>void;onCreate:()=>void;
  initiallyReadOnly:boolean;onReadOnly:(v:boolean)=>void;fresh:boolean;startRevision?:string;startJob?:string;userId?:string;
  onSessionLost:()=>void;onAccessLost:()=>void;
  openChat:()=>void;profiles:AgentProfile[];profile:string;changeProfile:(v:string)=>void};
function Work({id,title,dark,viewer:fromViewer,onBrowse,onCreate,openChat,profiles,profile,changeProfile,
  initiallyReadOnly,onReadOnly,fresh,startRevision,startJob,userId,onSessionLost,onAccessLost}:WorkProps){
  const accessLost=useRef(false);
  const [submitted,setSubmitted]=useState(false);
  const [readOnly,setReadOnly]=useState(initiallyReadOnly);
  const [denied,setDenied]=useState(false);
  const viewer=fromViewer||readOnly||denied;
  const empty=fresh&&!submitted;
  const base=endpoint+'/'+id;
  const [events,setEvents]=useState<EventRow[]>([]);
  const uploadInput=useRef<HTMLInputElement>(null);
  const [imported,setImported]=useState<LiveArtifact>();
  const [importing,setImporting]=useState(false);
  const [importError,setImportError]=useState('');
  const [dragging,setDragging]=useState(false);
  const transfer=useRef<AbortController|null>(null);
  useEffect(()=>()=>{transfer.current?.abort();},[]);
  const upload=async(file:File|undefined)=>{
    if(!file || !viewer || transfer.current)return;
    const format=file.name.split('.').at(-1)?.toLowerCase();
    if(!file.name.includes('.') || (format!=='b3d' && format!=='skp')){
      setImportError('Поддерживаются файлы БАЗИСа (.b3d) и SketchUp (.skp).');return;
    }
    if(!file.size || file.size>250*1024*1024){setImportError('Выберите непустой файл размером до 250 МБ.');return;}
    setImportError('');
    const operation=new AbortController();
    transfer.current=operation;
    setImporting(true);
    try{
      const response=await fetch('studio-api/view/'+format,{method:'POST',headers:{
        'content-type':'application/octet-stream','x-pero-request':'1'},body:file,signal:operation.signal});
      const data=await response.json();
      if(!response.ok)throw new Error(data.error||'Файл не открылся.');
      if(!operation.signal.aborted)setImported({...data,title:file.name.slice(0,-4)||data.title});
    }catch(error){
      if(!operation.signal.aborted)setImportError(errorText(error));
    }finally{
      if(transfer.current===operation){setImporting(false);transfer.current=null;}
    }
  };
  const [active,setActive]=useState(false);
  const [paused,setPaused]=useState<string>();
  const recovery=useMemo(()=>viewer?undefined:recoveryFor(events,paused,active),[events,paused,active,viewer]);
  const workOnly=!!recovery?.checkpoint||recovery?.phase==='blocked';
  const [sending,setSending]=useState(false);
  const [discarding,setDiscarding]=useState<string>();
  const [hidden,setHidden]=useState(false);
  const [width,setWidth]=useState<number|undefined>();
  const [pins,setPins]=useState<Pin[]>([]);
  const [view,setView]=useState<CanvasProps['requestedView']>();
  const [revisions,setRevisions]=useState<Revision[]>([]);
  const [chosen,setChosen]=useState(startRevision);
  const [assembly,setAssembly]=useState<AssemblyChoice>();
  const [manual,setManual]=useState(!!startRevision);
  const [loaded,setLoaded]=useState(false);
  const capture=useRef<CaptureView|undefined>(undefined);
  const [preview,setPreview]=useState<AssemblyView>();
  const [pose,setPose]=useState<Inspection>();
  const [previewError,setPreviewError]=useState<{message:string;allowFile:boolean}>();
  const [previewAttempt,retryPreview]=useState(0);
  const [workImage,setWorkImage]=useState<WorkingView>();
  const [workError,setWorkError]=useState('');
  const [workAttempt,retryWork]=useState(0);
  const selection=useRef(0);
  const [artifact,setArtifact]=useState<RevisionView>();
  const [error,setError]=useState('');
  const [syncError,setSyncError]=useState('');
  const [tick,refresh]=useState(0);
  const [loadKey,reload]=useState(0);
  const cursor=useRef<EventRow[]>([]);
  const follow=useRef<boolean|string>(false);
  const [following,setFollowing]=useState<boolean|string>(false);
  const followTo=useCallback((value:boolean|string)=>{follow.current=value;setFollowing(value);},[]);
  const labels=useRef(new Map<string,string>());
  const retry=useRef<ReturnType<typeof prepareSend>|undefined>(undefined);
  const [narrow,setNarrow]=useState(matchMedia('(max-width:760px)').matches);
  useEffect(()=>{
    const mq=matchMedia('(max-width:760px)');
    const onResize=()=>setNarrow(mq.matches);
    mq.addEventListener('change',onResize);
    return ()=>mq.removeEventListener('change',onResize);
  },[]);
  useEffect(()=>{
    if(empty)return;
    const forgetChat=()=>{
      cursor.current=[];
      followTo(false);
      retry.current=undefined;
      setEvents([]);setPins([]);setActive(false);setPaused(undefined);
      setAssembly(undefined);setPreview(undefined);setPreviewError(undefined);setWorkImage(undefined);
    };
    let cancelled=false;
    const controller=new AbortController();
    let timer:number;
    async function read(){
      let delay=2700;
      try{
        const after=cursor.current.at(-1)?.seq??0;
        const data=await request<Detail>(base+'?after='+after,{signal:controller.signal});
        if(cancelled)return;
        const limited=data.access==='viewer';
        if(limited && cursor.current.length)forgetChat();
        setReadOnly(limited);
        onReadOnly(limited);
        accessLost.current=false;
        setDenied(false);
        const merged=mergeUpdates(cursor.current,data.events);
        setSyncError('');
        cursor.current=merged;
        setEvents(merged);
        setLoaded(true);
        setActive(data.active);
        setPaused(data.pausedJobId);
        setDiscarding(previous=>previous===data.pausedJobId?previous:undefined);
        setRevisions(prev=>prev.length===data.revisions.length?prev:data.revisions);
        const resume=!limited&&data.events.length?recoveryFor(merged,data.pausedJobId,data.active):undefined;
        if(resume){
          // При отказе от продолжения возвращаем ту же выдачу исходной ветки,
          // даже если у этой редакции уже есть более поздние варианты.
          const source=resume.origin;
          if(source&&data.revisions.some(r=>r.id===source.revisionId)){
            const target=assemblyFor(merged,data.revisions,source.revisionId,source.jobId);
            setChosen(source.revisionId);
            setAssembly(target?{target,automatic:false}:undefined);
            setManual(true);
          }
          followTo(resume.messageId??false);
          if(data.events.some(e=>e.kind==='end'&&e.jobId===data.pausedJobId)){
            setHidden(false);setPins([]);retry.current=undefined;
          }
        }else if(!after&&!limited&&selection.current===0){
          const rev=startRevision??data.revisions.at(-1)?.id;
          const initial=startJob&&rev?{revisionId:rev,jobId:startJob}:assemblyFor(merged,data.revisions,rev);
          const resumed=recoverFollow(history.state,{itemId:id,userId,revisionId:startRevision,jobId:startJob},merged);
          if(initial)setAssembly({target:initial,automatic:!!resumed||!startRevision});
          if(resumed){followTo(resumed);setManual(false);}
          else if(data.active&&!startRevision&&!history.state?.studioFollow)followTo(true);
        }
        if(data.active)delay=650;
        if(data.events.length && follow.current && (!data.active || after>0 || typeof follow.current==='string')){
          const queued=typeof follow.current==='string'?follow.current:undefined;
          const end=followedEnd(merged,data.events,queued);
          if(end?.revisionId && (end.status==='completed'||end.status==='questions'&&end.assemblyCleared)){
            setChosen(end.revisionId);
            setManual(false);
            const source=end.hasAssembly?end.jobId:end.assemblyJobId;
            const next=source&&!limited?assemblyFor(merged,data.revisions,end.revisionId,source):undefined;
            setAssembly(prior=>{
              if(end.assemblyCleared||end.mountPending)return;
              if(next)return {target:next,automatic:true};
              return prior?.target.revisionId===end.revisionId?prior:undefined;
            });
            if(narrow&&end.status==='completed')setHidden(true);
          }
          if((end&&queued)||!data.active)followTo(false);
        }else if(!after && !data.events.length)setHidden(false);
      }catch(e){
        if(cancelled)return;
        if(e instanceof RequestError && [401,403,404].includes(e.status)){
          forgetChat();
          labels.current.clear();
          setArtifact(undefined);setRevisions([]);setChosen(undefined);setError('');
          setDenied(true);onReadOnly(true);
          if(e.status===401)onSessionLost();
          else if(!accessLost.current){accessLost.current=true;onAccessLost();}
        }
        setSyncError(errorText(e));
      }finally{if(!cancelled)timer=window.setTimeout(read,delay);}
    }
    void read();
    return ()=>{cancelled=true; controller.abort();window.clearTimeout(timer);};
  },[base,id,userId,tick,narrow,empty,startJob,startRevision,onReadOnly,onSessionLost,onAccessLost,followTo]);
  const revision=chosen??revisions.at(-1)?.id;
  const current=revisionView(revision,viewer,artifact);
  const unfinished=useMemo(()=>!viewer&&mountPending(events,revision),[viewer,events,revision]);
  const candidate=!viewer&&assembly&&assembly.target.revisionId===revision&&(!unfinished||!assembly.automatic)?assembly:undefined;
  const editing=useMemo(()=>viewer?undefined:
    editingTarget(candidate,assemblyFor(events,revisions,revision)),[viewer,revision,candidate,events,revisions]);
  const requested=editing?.target;
  const previewJob=requested?.jobId;
  const previewSHA=requested?.sha256;
  const showing=requested&&acceptPreview(preview,requested)?preview:undefined;
  const pending=!!requested&&!showing&&!previewError;
  const label=requested&&assemblyLabel(events,requested);
  const mountedUrl=previewJob&&!workOnly?assemblyUrl(id,previewJob):undefined;
  const url=revision?revisionUrl(id,revision,viewer):'';
  const checkpoint=useMemo(()=>recovery?recovery.checkpoint:activeCheckpoint(events,active&&!viewer,following),
    [recovery,events,active,viewer,following]);
  const step=useRef(checkpoint);
  useLayoutEffect(()=>{step.current=checkpoint;},[checkpoint]);
  const working=recovery&&recovery.phase!=='active'?
    checkpoint&&acceptCheckpoint(workImage,checkpoint)?workImage:undefined:
    workingPreview(checkpoint,workImage)??(recovery?.held&&acceptCheckpoint(workImage,recovery.held)?workImage:undefined);
  const display={revisionId:revision,current:workOnly?null:current,showing:workOnly?undefined:showing,
    candidate:editing,working,mountPending:!workOnly&&unfinished};
  const fromHistory=!recovery&&active&&manual&&!following;
  const canDownload=!viewer&&!recovery&&(!active||fromHistory);
  const file=itemFile(id,display,canDownload);
  // Отчёт может догрузиться после выбора другой редакции. Только явный выбор
  // пары в отчёте действующей сборки устанавливает положение её механизмов.
  const inspected=!viewer&&!recovery&&!working&&showing===file.artifact?showing:undefined;
  const inspection=pose?.artifact===inspected?pose:undefined;
  useLayoutEffect(()=>{
    if(pose&&!inspection)setPose(undefined);
  },[pose,inspection]);
  function showPose(value:Inspection){
    if(value.artifact!==inspected)return;
    setPose(value);
    if(narrow)setHidden(true);
  }
  useEffect(()=>{
    if(workOnly||!revision||!revisions.length||viewer&&imported)return;
    const controller=new AbortController();
    setError('');
    void request<LiveArtifact>(url,{signal:controller.signal,cache:'no-store'}).then(value=>{
      if(controller.signal.aborted)return;
      for(const part of value.parts)labels.current.set(revision+'|'+part.sourceId,part.name);
      setArtifact({id:revision,value,viewer});
    }).catch(e=>{
      if(controller.signal.aborted)return;
      setArtifact(undefined);
      if(e instanceof RequestError&&e.status===401){onSessionLost();return;}
      if(e instanceof RequestError&&[403,404].includes(e.status)&&!accessLost.current){
        accessLost.current=true;
        onAccessLost();
      }
      setError(errorText(e));
    });
    return ()=>controller.abort();
  },[revision,url,id,loadKey,!!revisions.length,viewer,imported,workOnly,onSessionLost,onAccessLost]);
  useEffect(()=>{
    if(!loaded&&!submitted)return;
    const params=new URLSearchParams({item:id});
    if(revision)params.set('revision',revision);
    if(previewJob)params.set('assembly',previewJob);
    const marker=followMarker({itemId:id,userId,revisionId:revision,jobId:previewJob},events,
      !viewer&&active&&following);
    history.replaceState(marker,'','?'+params);
  },[id,userId,revision,previewJob,loaded,submitted,events,viewer,active,following]);
  useLayoutEffect(()=>{
    setPreview(undefined);
    setPreviewError(undefined);
    if(!mountedUrl||!previewJob||!revision||!loaded)return;
    const controller=new AbortController();
    const {signal}=controller;
    const target={jobId:previewJob,revisionId:revision,sha256:previewSHA};
    void request<unknown>(mountedUrl+'/preview',{signal,cache:'no-store'}).then(data=>{
      if(signal.aborted)return;
      if(!acceptPreview(data,target))throw Error('Сборка не соответствует выбранному ответу.');
      setPreview(data);
    }).catch(e=>{
      if(signal.aborted)return;
      if(e instanceof RequestError&&e.status===401){onSessionLost();return;}
      if(e instanceof RequestError&&e.status===403)onAccessLost();
      setPreviewError({message:errorText(e),allowFile:e instanceof RequestError&&e.status===422});
    });
    return ()=>controller.abort();
  },[mountedUrl,previewJob,previewSHA,revision,onSessionLost,onAccessLost,loaded,previewAttempt]);

  // Пока следующий этап в пути, не снимаем с экрана уже открытый вид
  // этого хода. При смене задания, выборе истории или завершении он гасится.
  const workUrl=checkpoint&&checkpointUrl(id,checkpoint);
  useEffect(()=>{
    setWorkError('');
    if(!workUrl||!checkpoint){setWorkImage(undefined);return;}
    // При остановке доступ к этапу может смениться без изменения URL.
    // Сохраняем уже загруженный вид, иначе повторяем чтение в статусе паузы.
    if(acceptCheckpoint(workImage,checkpoint))return;
    const controller=new AbortController();
    const {signal}=controller;
    const currentStep=()=>!signal.aborted&&step.current?.checkpointSeq===checkpoint.checkpointSeq&&
      step.current.jobId===checkpoint.jobId;
    void request<unknown>(workUrl,{signal,cache:'no-store'}).then(data=>{
      if(!currentStep())return;
      if(!acceptCheckpoint(data,checkpoint))throw Error('Рабочая версия не соответствует текущему заданию.');
      setWorkImage(data);
    }).catch(e=>{
      if(!currentStep())return;
      if(e instanceof RequestError&&e.status===401){onSessionLost();return;}
      if(e instanceof RequestError&&e.status===403){onAccessLost();return;}
      if(e instanceof RequestError&&[404,409].includes(e.status)&&!workOnly)return;
      setWorkError('Не удалось показать следующий этап работы.');
    });
    return ()=>controller.abort();
  },[workUrl,workAttempt,workOnly,paused,onSessionLost]);

  function select(rev:string,target?:AssemblyRef){
    if(recovery)return;
    selection.current++;
    setPose(undefined);
    followTo(false);
    setManual(true);
    setWorkImage(undefined);
    if(previewError)retryPreview(v=>v+1);
    retry.current=undefined;
    setChosen(rev);
    const chosenFile=target??assemblyFor(cursor.current,revisions,rev);
    setAssembly(chosenFile?{target:chosenFile,automatic:false}:undefined);
    setHidden(narrow||hidden);
    if(rev!==revision)setPins([]);
  }
  function chooseAssembly(target:AssemblyRef){
    if(viewer||!assemblyFor(cursor.current,revisions,target.revisionId,target.jobId))return;
    select(target.revisionId,target);
  }
  async function send(input:Input,mode:'now'|'queue'){
    if(sending||discarding)throw new Error('Сообщение уже отправляется.');
    const initialSelection=selection.current;
    setSending(true);
    setError('');
    try{
      const continuing=active&&(mode==='now'||!!follow.current);
      if(recovery&&(cursor.current!==events||recovery.phase==='waiting'||recovery.phase==='blocked'))
        throw Error('Состояние задания изменилось. Обновите изделие.');
      const envelope=recovery&&paused?
        resumeRequest(events,paused,input,profile,{working,capture:capture.current,previous:retry.current}):
        recovery?prepareSend({input,mode,profile},()=>undefined,retry.current,
          ()=>recoveryScreen(recovery,working,capture.current)):
        prepareSend({input,mode,profile,resumeJobId:paused},
        ()=>assemblyBase(revisions,revision,events,editing?.target,continuing,editing?.automatic,manual,fromHistory),
        retry.current,()=>{
          if(!fresh&&!loaded)throw Error('Дождитесь загрузки изделия.');
          return screenFor(events,{...display,capture:capture.current});
        });
      retry.current=envelope;
      await request(base+'/messages',{method:'POST',body:envelope.body});
      setSubmitted(true);
      retry.current=undefined;
      setPins([]);
      if(initialSelection===selection.current)
        followTo(working&&mode==='now'&&following?following:envelope.id);
      storeSetting('last',id);
      // URL и привязка текущего задания обновляются вместе в эффекте навигации.
      setActive(true);
      refresh(k=>k+1);
    }catch(e){
      if(e instanceof RequestError && e.status===409){retry.current=undefined;refresh(k=>k+1);}
      setError(errorText(e));throw e;
    }
    finally{setSending(false);}
  }
  async function stop(){
    if(sending||discarding||recovery?.phase==='waiting')return;
    if(paused)setDiscarding(paused);
    try{
      await request(base+'/stop',{method:'POST',body:paused?JSON.stringify({discardJobId:paused}):undefined});
      if(paused){retry.current=undefined;followTo(false);}
      refresh(k=>k+1);
    }catch(e){setDiscarding(undefined);setError(errorText(e));refresh(k=>k+1);}
  }
  const pinned=revision&&revisions.at(-1)?.id!==revision;
  const {activeImageId,waiting}=conversation(events);
  const otherAssembly=fromHistory||!recovery&&!working&&(active||waiting!==undefined)&&(editing?!sameAssembly(events,editing.target):
    !!revision&&manual&&revisions.some(v=>v.id===revision)&&
    !!assemblyBase(revisions,revision,events,undefined,true,false,true));
  const lastPhoto=activeImageId?events.find(e=>e.kind==='input' && e.id===activeImageId):undefined;
  const referenceUrls=lastPhoto?.input?.images?.map(img=>base+'/images/'+encodeURIComponent(lastPhoto.id!)+'/'+img.index);
  function showChat(){openChat();setHidden(false);}
  return <>
    {(error||syncError)&&<div className="live-error" role="alert">
      {error||syncError}<button onClick={()=>{setError('');reload(k=>k+1);refresh(k=>k+1);}}>Обновить</button>
    </div>}
    {!working&&!viewer&&mountedUrl&&previewError&&<div className="live-error" role="alert">
      {previewError.message}
      <button type="button" onClick={()=>retryPreview(v=>v+1)}>Повторить загрузку</button>
      {previewError.allowFile&&canDownload&&<a href={mountedUrl+'/b3d'} download>Скачать B3D</a>}
    </div>}
    {checkpoint&&workError&&<div className="live-error" role="alert">
      {workError}<button type="button" onClick={()=>retryWork(v=>v+1)}>Повторить загрузку</button>
    </div>}
    {file.mountPending&&<div className="live-parent" role="status">Монтаж не завершён. Можно продолжить в чате.</div>}
    <main className={'live-work'+(viewer||hidden?' hide-thread':'')}>
      {!readOnly&&!denied&&<aside className="live-panel" aria-label="Обсуждение" style={width?{width}:undefined}>
        <div className="desk-title">
          <Tool icon={PanelLeft} label="Изделия" onClick={onBrowse}/>
          <strong>{working?.title||current?.title||title||'Новое изделие'}</strong>
          <Tool icon={SquarePen} label="Новое изделие" onClick={onCreate}/>
          <Tool icon={X} label="Скрыть чат" onClick={()=>setHidden(true)}/>
        </div>
        {working||recovery?null:editing&&label?<div className="live-parent" role="status">
          {pending?'Загружаем сборку ':'Правки к сборке '}
          {label} редакции {revisions.findIndex(r=>r.id===revision)+1}
          {otherAssembly&&(active?'. Выполним после текущего задания.':'. Вопросы агента относятся к другой сборке.')}
        </div>:pinned&&<div className="live-parent">Изменения создадут вариант от редакции {revisions.findIndex(r=>r.id===revision)+1}</div>}
        <Chat itemId={id} events={events} active={active} paused={!!paused} recovery={recovery}
          sending={sending||!!discarding} pins={pins} profiles={profiles}
          profile={profile} onProfile={changeProfile} onRemovePin={pin=>setPins(p=>p.filter(v=>!equal(v,pin)))}
          onSend={send} onStop={()=>void stop()} imageUrl={(msg,i)=>base+'/images/'+encodeURIComponent(msg)+'/'+i}
          onPreview={viewer||recovery?undefined:chooseAssembly} assemblyJobId={working?undefined:showing?.jobId} otherAssembly={otherAssembly}
          inspection={inspected?{artifact:inspected,current:inspection,show:showPose}:undefined}
          onRevision={select} onView={mode=>{setView({mode,seq:(view?.seq??0)+1});if(narrow)setHidden(true);}}
          version={revisions.findIndex(r=>r.id===revision)+1||undefined}
          partLabel={(part,rev)=>labels.current.get(rev+'|'+part)??'Выбранная деталь'}/>
        <div className="live-resize" role="separator" aria-label="Ширина чата" aria-orientation="vertical"
          tabIndex={0} onPointerDown={e=>e.currentTarget.setPointerCapture(e.pointerId)}
          onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))setWidth(Math.min(innerWidth*.54,Math.max(320,e.clientX)));}}
          onKeyDown={e=>{if(e.key==='ArrowRight'||e.key==='ArrowLeft')setWidth(Math.min(innerWidth*.54,Math.max(320,
            (width??innerWidth*.305)+(e.key==='ArrowLeft'?-32:32))));}}/>
      </aside>}
      <section className="live-visual" onDragOver={e=>{
        if(e.dataTransfer.types.includes('Files')){e.preventDefault();if(viewer)setDragging(true);}
      }} onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node|null))setDragging(false);}}
        onDrop={e=>{e.preventDefault();setDragging(false);void upload(e.dataTransfer.files[0]);}}>
        {viewer&&<>
          <input type="file" hidden ref={uploadInput} aria-label="Файл B3D или SKP" accept=".b3d,.skp"
            onChange={e=>{void upload(e.target.files?.[0]);e.target.value='';}}/>
          {importError&&<div role="alert" className="upload-error">{importError}
            <button type="button" aria-label="Закрыть ошибку просмотра" onClick={()=>setImportError('')}><X size={16}/></button>
          </div>}
          {(dragging||importing)&&<div className="upload-drop" role="status">
            <Box size={36}/>
            <strong>{importing?'Открываем файл…':'Перетащите модель сюда'}</strong>
            <span>БАЗИС B3D или SketchUp SKP</span>
            {importing&&<button onClick={()=>{transfer.current?.abort();}}>Отменить</button>}
          </div>}
        </>}
        <Canvas itemId={viewer&&imported?imported.sha256:id} capture={viewer?undefined:capture}
          recoveryBlocked={recovery?.phase==='blocked'}
          inspection={inspection} onEndInspection={()=>setPose(undefined)}
          artifact={viewer&&imported?imported:file.artifact} dark={dark}
          assembly={!workOnly&&!working&&requested&&label?{ref:requested,label,showing:!!showing,loading:pending}:undefined}
          working={working&&{stage:working.stage,jobId:working.jobId,checkpointSeq:working.checkpointSeq,paused:!!paused}}
          canPin={working||recovery?()=>false:showing?part=>!!current?.parts.some(p=>p.sourceId===part.sourceId&&p.id===part.id):undefined}
          loading={!working&&(workOnly?!!checkpoint&&!workError:pending||!requested&&!(viewer&&imported)&&!!revision&&!current&&!error)}
          active={active&&!(viewer&&imported)}
          revisions={viewer&&imported||recovery?[]:revisions} revisionId={viewer&&imported?imported.sha256:file.revisionId} onRevision={select}
          openFile={viewer?()=>uploadInput.current?.click():undefined} importing={importing}
          closingFile={viewer&&imported?()=>{setImported(undefined);setImportError('');}:undefined}
          onPin={pin=>{setPins(old=>old.some(v=>equal(v,pin))?old:old.concat(pin));showChat();}}
          downloadUrl={file.downloadUrl} requestedView={view} chatHidden={viewer||hidden}
          referenceUrls={referenceUrls} waitingForReply={events.at(-1)?.status==='questions'}
          viewer={viewer} onToggleChat={viewer?()=>{setImported(undefined);onBrowse();}:hidden?showChat:()=>setHidden(true)}/>
      </section>
    </main>
  </>;
}
