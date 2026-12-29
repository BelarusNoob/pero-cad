import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Box, House, Moon, PanelLeft, PenTool, Search, SquarePen, Sun, X } from 'lucide-react';
import { Brand } from '../App';
import { Tool } from '../controls';
import { Chat } from './Chat';
import { conversation } from './ChatThread';
import { Canvas } from './Canvas';
import { mergeUpdates, parentToSend, prepareSend } from './state';
import type { AgentProfile, CanvasProps, EventRow, Input, ItemSummary, LiveArtifact, Pin, Revision } from './types';
import './studio.css';
import './viewer.css';

const routes=['Главная','Просмотр','Создание'] as const;
type Page=typeof routes[number];
const icons=[House,Box,PenTool];
const endpoint='/studio-api/items';
const params=new URLSearchParams(location.search);
const idPattern=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function valid(id:string|null){return id && idPattern.test(id)?id:undefined;}
function errorText(e:unknown){return e instanceof Error ? e.message : 'Не удалось получить ответ от студии.';}
async function request<T>(url:string,options:RequestInit={}):Promise<T>{
  let result:Response;
  try {result=await fetch(url,{...options,headers:{'X-Pero-Request':'1',...(options.body?{'content-type':'application/json'}:{})}});}
  catch{throw new Error('Нет связи со студией. Проверьте подключение.');}
  const parsed=await result.json().catch(()=>null);
  if(!result.ok || !parsed)throw new Error(parsed?.error||'Студия не ответила. Попробуйте ещё раз.');
  return parsed;
}
type Detail={events:EventRow[];revisions:Revision[];active:boolean};
const equal=(a:Pin,b:Pin)=>a.revisionId===b.revisionId&&a.partId===b.partId;
function readSetting(k:string){try{return localStorage.getItem('pero.live.'+k);}catch{return null;}}
function storeSetting(k:string,value:string){try{localStorage.setItem('pero.live.'+k,value);}catch{/* Локальные настройки необязательны. */}}

export function Studio(){
  const [page,setPage]=useState<Page>('Создание');
  const [dark,setDark]=useState(readSetting('theme')==='dark');
  const [items,setItems]=useState<ItemSummary[]>([]);
  const [profiles,setProfiles]=useState<AgentProfile[]>([]);
  const [profile,setProfile]=useState(readSetting('profile')??'');
  const [err,setErr]=useState('');
  const [filter,setFilter]=useState('');
  const [item,setItem]=useState(valid(params.get('item'))??valid(readSetting('last'))??'');
  const [ready,setReady]=useState(false);
  const drawer=useRef<HTMLDialogElement>(null);
  const refresh=useCallback(async()=>{
    try{
      const data=await request<{items:ItemSummary[];profiles:AgentProfile[]}>(endpoint);
      setItems(data.items);
      setProfiles(data.profiles);
      setProfile(prev=>data.profiles.some(p=>p.id===prev)?prev:data.profiles[0]?.id??'');
      setItem(prev=>prev||data.items[0]?.id||crypto.randomUUID());
      setErr('');
      setReady(true);
    }catch(error){setErr(errorText(error));}
  },[]);
  useEffect(()=>{void refresh();},[refresh]);
  useEffect(()=>{storeSetting('theme',dark?'dark':'light');},[dark]);
  function choose(id:string){
    drawer.current?.close();
    setItem(id);storeSetting('last',id);
    history.replaceState(null,'','/?item='+id);
  }
  const browse=()=>{setFilter('');drawer.current?.showModal();void refresh();};
  const shown=items.filter(i=>i.title.toLowerCase().includes(filter.trim().toLowerCase()));
  const create=()=>{setPage('Создание');choose(crypto.randomUUID());};
  return <div className={'app live'+(dark?' dark':'')}>
    <header className="top">
      <div className="logo"><Brand/>PERO <span>CAD</span></div>
      <nav aria-label="Разделы">{routes.map((r,i)=>{
        const Icon=icons[i];
        return <button key={r} aria-current={page===r?'page':undefined} onClick={()=>setPage(r)}><Icon size={16}/>{r}</button>;
      })}</nav>
      <div className="system">
        <span className="prototype">Локальная студия</span>
        <Tool icon={dark?Sun:Moon} label={dark?'Светлая тема':'Тёмная тема'} onClick={()=>setDark(!dark)}/>
      </div>
    </header>
    {err&&<div className="live-error" role="alert">{err}<button onClick={()=>void refresh()}>Повторить</button></div>}
    {page==='Главная'&&<main className="home"><div>
      <h1>Мебель PERO</h1>
      <div className="home-links">{routes.slice(1).map((r,i)=>{
        const Icon=icons[i+1];
        return <button key={r} onClick={()=>setPage(r)}><Icon/><ArrowUpRight/><strong>{r}</strong>
          <span>{i?'Покажите эскиз или расскажите, какую мебель вы хотите.':'Откройте сохранённое изделие, проверьте размеры и движение.'}</span></button>;
      })}</div>
    </div></main>}
    {!ready&&!err&&<div className="loading">Открываем студию…</div>}
    {ready&&item&&<div className="work-pane" hidden={page==='Главная'}>
      <Work key={item} id={item} title={items.find(i=>i.id===item)?.title} dark={dark} viewer={page==='Просмотр'}
        onBrowse={browse} onCreate={create} profiles={profiles} profile={profile}
        changeProfile={value=>{storeSetting('profile',value);setProfile(value);}}
        openChat={()=>setPage('Создание')}/>
    </div>}
    <dialog className="live-list" ref={drawer} onClick={e=>{if(e.target===drawer.current)drawer.current?.close();}}>
      <div>
        <header><h2>Изделия</h2><Tool icon={X} label="Закрыть список" onClick={()=>drawer.current?.close()}/></header>
        <label><Search size={16}/><input autoFocus value={filter} onChange={e=>setFilter(e.target.value)}
          placeholder="Поиск по изделиям" aria-label="Поиск по изделиям"/></label>
        {page!=='Просмотр'&&<button className="live-create" onClick={create}><SquarePen size={16}/>Новое изделие</button>}
        <section>
          {shown.map(i=><button key={i.id} onClick={()=>choose(i.id)} aria-current={i.id===item?'true':undefined}>
            <Box size={17}/><span>{i.title}</span><small>{new Date(i.updatedAt).toLocaleDateString('ru-RU')}</small></button>)}
          {!shown.length&&<p>{items.length?'Ничего не найдено':'Здесь появятся созданные изделия.'}</p>}
        </section>
      </div>
    </dialog>
  </div>;
}

type WorkProps={id:string;title?:string;dark:boolean;viewer:boolean;onBrowse:()=>void;onCreate:()=>void;
  openChat:()=>void;profiles:AgentProfile[];profile:string;changeProfile:(v:string)=>void};
function Work({id,title,dark,viewer,onBrowse,onCreate,openChat,profiles,profile,changeProfile}:WorkProps){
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
      const response=await fetch('/studio-api/view/'+format,{method:'POST',headers:{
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
  const [sending,setSending]=useState(false);
  const [hidden,setHidden]=useState(false);
  const [width,setWidth]=useState<number|undefined>();
  const [pins,setPins]=useState<Pin[]>([]);
  const [view,setView]=useState<CanvasProps['requestedView']>();
  const [revisions,setRevisions]=useState<Revision[]>([]);
  const [chosen,setChosen]=useState(id===params.get('item')?valid(params.get('revision')):undefined);
  const [artifact,setArtifact]=useState<{id:string;value:LiveArtifact}>();
  const [error,setError]=useState('');
  const [syncError,setSyncError]=useState('');
  const [tick,refresh]=useState(0);
  const [loadKey,reload]=useState(0);
  const cursor=useRef<EventRow[]>([]);
  const follow=useRef(false);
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
    let cancelled=false;
    const controller=new AbortController();
    let timer:number;
    async function read(){
      let delay=2700;
      try{
        const after=cursor.current.at(-1)?.seq??0;
        const data=await request<Detail>(base+'?after='+after,{signal:controller.signal});
        if(cancelled)return;
        const merged=mergeUpdates(cursor.current,data.events);
        setSyncError('');
        cursor.current=merged;
        setEvents(merged);
        setActive(data.active);
        setRevisions(prev=>prev.length===data.revisions.length?prev:data.revisions);
        if(data.active){
          delay=650;
          if(!after)follow.current=true;
        }
        if(data.events.length && follow.current && (!data.active || after>0)){
          const end=data.events.filter(e=>e.kind==='end').at(-1);
          if(end?.revisionId && end.status==='completed'){
            setChosen(end.revisionId);
            if(narrow)setHidden(true);
          }
          if(end&&!data.active)follow.current=false;
        }else if(!after && !data.events.length)setHidden(false);
      }catch(e){
        if(!cancelled)setSyncError(errorText(e));
      }finally{if(!cancelled)timer=window.setTimeout(read,delay);}
    }
    void read();
    return ()=>{cancelled=true; controller.abort();window.clearTimeout(timer);};
  },[base,tick,narrow]);
  const revision=chosen??revisions.at(-1)?.id;
  const current=revision && artifact?.id===revision?artifact.value:null;
  const url=revision?base+'/revisions/'+revision:'';
  useEffect(()=>{
    if(!revision||!revisions.length)return;
    const controller=new AbortController();
    history.replaceState(null,'','/?item='+id+'&revision='+revision);
    setError('');
    void request<LiveArtifact>(url,{signal:controller.signal}).then(value=>{
      if(controller.signal.aborted)return;
      for(const part of value.parts)labels.current.set(revision+'|'+part.sourceId,part.name);
      setArtifact({id:revision,value});
    }).catch(e=>{if(!controller.signal.aborted)setError(errorText(e));});
    return ()=>controller.abort();
  },[revision,url,id,loadKey,!!revisions.length]);
  function select(rev:string){
    follow.current=false;
    retry.current=undefined;
    setChosen(rev);setHidden(narrow||hidden);setPins([]);
  }
  async function send(input:Input,mode:'now'|'queue'){
    if(sending)throw new Error('Сообщение уже отправляется.');
    setSending(true);
    setError('');
    try{
      const envelope=prepareSend({input,mode,profile},()=>parentToSend(revisions,revision,cursor.current),retry.current);
      retry.current=envelope;
      await request(base+'/messages',{method:'POST',body:envelope.body});
      retry.current=undefined;
      setPins([]);
      follow.current=true;
      storeSetting('last',id);
      if(!revision)history.replaceState(null,'','/?item='+id);
      setActive(true);
      refresh(k=>k+1);
    }catch(e){setError(errorText(e));throw e;}
    finally{setSending(false);}
  }
  async function stop(){
    try{
      await request(base+'/stop',{method:'POST'});
      refresh(k=>k+1);
    }catch(e){setError(errorText(e));}
  }
  const pinned=revision&&revisions.at(-1)?.id!==revision;
  const {activeImageId}=conversation(events);
  const lastPhoto=activeImageId?events.find(e=>e.kind==='input' && e.id===activeImageId):undefined;
  const referenceUrls=lastPhoto?.input?.images?.map(img=>base+'/images/'+encodeURIComponent(lastPhoto.id!)+'/'+img.index);
  function showChat(){openChat();setHidden(false);}
  return <>
    {(error||syncError)&&<div className="live-error" role="alert">
      {error||syncError}<button onClick={()=>{setError('');reload(k=>k+1);refresh(k=>k+1);}}>Обновить</button>
    </div>}
    <main className={'live-work'+(viewer||hidden?' hide-thread':'')}>
      <aside className="live-panel" aria-label="Обсуждение" style={width?{width}:undefined}>
        <div className="desk-title">
          <Tool icon={PanelLeft} label="Изделия" onClick={onBrowse}/>
          <strong>{current?.title||title||'Новое изделие'}</strong>
          <Tool icon={SquarePen} label="Новое изделие" onClick={onCreate}/>
          <Tool icon={X} label="Скрыть чат" onClick={()=>setHidden(true)}/>
        </div>
        {pinned&&<div className="live-parent">Изменения создадут вариант от редакции {revisions.findIndex(r=>r.id===revision)+1}</div>}
        <Chat events={events} active={active} sending={sending} pins={pins} profiles={profiles}
          profile={profile} onProfile={changeProfile} onRemovePin={pin=>setPins(p=>p.filter(v=>!equal(v,pin)))}
          onSend={send} onStop={()=>void stop()} imageUrl={(msg,i)=>base+'/images/'+encodeURIComponent(msg)+'/'+i}
          onRevision={select} onView={mode=>{setView({mode,seq:(view?.seq??0)+1});if(narrow)setHidden(true);}}
          version={revisions.findIndex(r=>r.id===revision)+1||undefined}
          partLabel={(part,rev)=>labels.current.get(rev+'|'+part)??'Выбранная деталь'}/>
        <div className="live-resize" role="separator" aria-label="Ширина чата" aria-orientation="vertical"
          tabIndex={0} onPointerDown={e=>e.currentTarget.setPointerCapture(e.pointerId)}
          onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))setWidth(Math.min(innerWidth*.54,Math.max(320,e.clientX)));}}
          onKeyDown={e=>{if(e.key==='ArrowRight'||e.key==='ArrowLeft')setWidth(Math.min(innerWidth*.54,Math.max(320,
            (width??innerWidth*.305)+(e.key==='ArrowLeft'?-32:32))));}}/>
      </aside>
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
        <Canvas itemId={viewer&&imported?imported.sha256:id} artifact={viewer&&imported?imported:current} dark={dark}
          loading={!(viewer&&imported)&&!!revision&&!current&&!error} active={active&&!(viewer&&imported)}
          revisions={viewer&&imported?[]:revisions} revisionId={viewer&&imported?imported.sha256:revision} onRevision={select}
          openFile={viewer?()=>uploadInput.current?.click():undefined} importing={importing}
          closingFile={viewer&&imported?()=>{setImported(undefined);setImportError('');}:undefined}
          onPin={pin=>{setPins(old=>old.some(v=>equal(v,pin))?old:old.concat(pin));showChat();}}
          downloadUrl={url?url+'/b3d':undefined} requestedView={view} chatHidden={viewer||hidden}
          referenceUrls={referenceUrls} waitingForReply={events.at(-1)?.status==='questions'}
          viewer={viewer} onToggleChat={viewer?()=>{setImported(undefined);onBrowse();}:hidden?showChat:()=>setHidden(true)}/>
      </section>
    </main>
  </>;
}
