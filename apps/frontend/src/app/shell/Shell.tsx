import {useEffect,useLayoutEffect,useRef,useState,type ReactNode} from 'react';
import {Box,ChartColumn,Ellipsis,FolderOpen,LogOut,Moon,PanelLeft,PanelLeftClose,Plus,Search,SquarePen,Sun} from 'lucide-react';
import {Avatar,Button,IconButton,Popover,SearchField} from '../ui';
import {visibleItems} from '../pages/Items';
import type {ItemSummary} from '../../live/types';
import './Shell.css';

type Props={
  items:ItemSummary[];id?:string;fresh:boolean;viewer:boolean;dark:boolean;account?:string;
  onCreate:()=>void;onView:()=>void;onItems:()=>void;onChoose:(id:string)=>void;
  onTheme:()=>void;onRefresh:()=>void;onExpenses?:()=>void;onLeave?:()=>void;onProfile?:()=>void;
  children:ReactNode;
};

export function Mark({size=24}:{size?:number}){
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="var(--accent)" aria-hidden="true">
    {Array.from({length:12},(_,i)=><path key={i} d={i%2?'M12 1v7':'M12 2v6'} transform={'rotate('+i*30+' 12 12)'}/>)}
  </svg>;
}

const overlayQuery='(max-width:1110px)';
export function Shell({items,id,fresh,viewer,dark,account,onCreate,onView,onItems,onChoose,onTheme,onRefresh,onExpenses,onLeave,onProfile,children}:Props){
  const [compact,setCompact]=useState(()=>typeof matchMedia!=='undefined'&&matchMedia(overlayQuery).matches);
  const [expanded,setExpanded]=useState(()=>!compact&&fresh&&!viewer);
  const [filter,setFilter]=useState('');
  const [profile,setProfile]=useState(false);
  const [focusSearch,setFocusSearch]=useState(false);
  const overlay=useRef<HTMLDialogElement>(null);
  const shell=useRef<HTMLDivElement>(null);
  const railTrigger=useRef<'menu'|'search'|null>(null);
  const list=useRef<HTMLDivElement>(null);
  const scrollTop=useRef(0);
  const shown=visibleItems(items,filter);
  const name=account||'Локальная студия';
  const theme=dark?'Светлая тема':'Тёмная тема';
  const themeIcon=dark?<Sun size={17}/>:<Moon size={17}/>;
  function close(){
    scrollTop.current=list.current?.scrollTop??0;
    setExpanded(false);setProfile(false);setFocusSearch(false);
  }
  function open(search=false){
    railTrigger.current=search?'search':'menu';
    setFocusSearch(search);setExpanded(true);onRefresh();
  }
  function choose(action:()=>void){
    close();
    action();
  }
  useEffect(()=>{if(!fresh)close();},[fresh]);
  // При экранной клавиатуре браузер может уменьшать только видимую часть страницы.
  useLayoutEffect(()=>{
    const viewport=window.visualViewport;
    const node=shell.current;
    if(!viewport||!node)return;
    const fit=()=>{
      if(viewport.scale===1&&innerWidth<=780)node.style.setProperty('--phone-height',viewport.height+'px');
      else node.style.removeProperty('--phone-height');
    };
    fit();
    viewport.addEventListener('resize',fit);
    return ()=>viewport.removeEventListener('resize',fit);
  },[]);
  useEffect(()=>{
    const mq=matchMedia(overlayQuery);
    const resize=()=>{setCompact(mq.matches);close();};
    mq.addEventListener('change',resize);
    return ()=>mq.removeEventListener('change',resize);
  },[]);
  useLayoutEffect(()=>{
    if(!expanded){
      const last=railTrigger.current;
      railTrigger.current=null;
      if(last)shell.current?.querySelector<HTMLElement>('[data-rail="'+last+'"]')?.focus({preventScroll:true});
      return;
    }
    const dialog=overlay.current;
    dialog?.showModal();
    if(list.current)list.current.scrollTop=scrollTop.current;
    if(focusSearch)document.getElementById('shell-search')?.focus();
    else if(!compact&&railTrigger.current)shell.current?.querySelector<HTMLElement>('.shell-brand button')?.focus();
    return ()=>dialog?.close();
  },[expanded,compact,focusSearch]);
  const profileButton=<div className="shell-account">
    <button className="shell-user" type="button" aria-label="Профиль" aria-expanded={profile} onClick={()=>setProfile(v=>!v)}>
      <Avatar name={name}/>{expanded&&<><span>{name}</span><Ellipsis size={17}/></>}
    </button>
    {profile&&<Popover label="Профиль" onClose={()=>setProfile(false)}>
      <strong>{name}</strong>
      {onProfile&&<Button variant="ghost" onClick={()=>choose(onProfile)}>Кабинет</Button>}
      <Button variant="ghost" icon={themeIcon} onClick={onTheme}>{theme}</Button>
      {onExpenses&&<Button variant="ghost" icon={<ChartColumn size={17}/>} onClick={()=>choose(onExpenses)}>Расходы на ИИ</Button>}
      {onLeave&&<Button variant="ghost" icon={<LogOut size={17}/>} onClick={()=>choose(onLeave)}>Выйти</Button>}
    </Popover>}
  </div>;
  const menu=expanded&&<aside className="shell-nav" aria-label="Навигация"
    onKeyDown={e=>{if(e.key==='Escape'&&!e.defaultPrevented&&!profile){e.preventDefault();close();}}}>
    <div className="shell-brand"><Mark/>PERO <span>CAD</span>
      <IconButton label="Свернуть меню" icon={<PanelLeftClose size={17}/>} onClick={close}/>
    </div>
    <SearchField id="shell-search" value={filter} onChange={setFilter} label="Поиск по изделиям" placeholder="Поиск"/>
    <Button variant="ghost" aria-current={fresh&&!viewer?'page':undefined} icon={<SquarePen size={16}/>} onClick={()=>choose(onCreate)}>Новое изделие</Button>
    <Button variant="ghost" aria-current={viewer?'page':undefined} icon={<Box size={16}/>} onClick={()=>choose(onView)}>Просмотр</Button>
    <Button variant="ghost" icon={<FolderOpen size={16}/>} onClick={compact?()=>choose(onItems):onItems}>Мои изделия</Button>
    <div className="shell-history" ref={list}>
      {!filter&&<><h2>Проекты</h2><p>Проекты пока недоступны</p></>}
      <h2>{filter?'Результаты поиска':'Недавние изделия'}</h2>
      {shown.map(item=><button type="button" key={item.id} title={item.title} aria-current={item.id===id?'page':undefined}
        onClick={()=>choose(()=>onChoose(item.id))}>{item.title}</button>)}
      {!shown.length&&<p>{filter?'Ничего не найдено':'Здесь появятся ваши изделия'}</p>}
    </div>
    <div className="shell-footer">{profileButton}<IconButton label={theme} icon={themeIcon} onClick={onTheme}/></div>
  </aside>;
  return <div className="dialog-shell" ref={shell}>
    {(!expanded||compact)&&<aside className="shell-rail" aria-label="Разделы">
      <IconButton data-rail="menu" label="Открыть меню" icon={<PanelLeft size={17}/>} onClick={()=>open()}/>
      <IconButton label="Новое изделие" icon={<Plus size={18}/>} onClick={onCreate}/>
      <IconButton data-rail="search" label="Поиск" icon={<Search size={17}/>} onClick={()=>open(true)}/>
      <IconButton label="Мои изделия" icon={<FolderOpen size={17}/>} onClick={onItems}/>
      <IconButton label="Просмотр" icon={<Box size={17}/>} onClick={onView} aria-current={viewer?'page':undefined}/>
      <div className="shell-space"/>
      {onExpenses&&<IconButton label="Расходы на ИИ" icon={<ChartColumn size={17}/>} onClick={onExpenses}/>}
      <IconButton label={theme} icon={themeIcon} onClick={onTheme}/>
      {!expanded&&profileButton}
    </aside>}
    {compact&&expanded?<dialog className="shell-overlay" aria-label="Меню" ref={overlay}
      onCancel={close} onClick={e=>{if(e.target===e.currentTarget)close();}}>{menu}</dialog>:menu}
    <div className="shell-content">{children}</div>
  </div>;
}
