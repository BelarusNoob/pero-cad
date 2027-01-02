import {useEffect,useLayoutEffect,useRef,useState,type KeyboardEvent,type ReactNode} from 'react';
import {Box,ChartColumn,Ellipsis,FolderOpen,LogOut,Moon,PanelLeft,PanelLeftClose,Search,SquarePen,Sun} from 'lucide-react';
import {Avatar,Button,IconButton,Mark,Popover} from '../ui';
import {visibleItems} from '../pages/Items';
import type {ItemSummary} from '../../live/types';
import './Shell.css';

type Props={
  items:ItemSummary[];id?:string;fresh:boolean;viewer:boolean;dark:boolean;account?:string;
  onCreate:()=>void;onView:()=>void;onItems:()=>void;onChoose:(id:string)=>void;
  onTheme:()=>void;onRefresh:()=>void;onExpenses?:()=>void;onLeave?:()=>void;onProfile?:()=>void;
  children:ReactNode;
};

const overlayQuery='(max-width:1110px)';
const phoneQuery='(max-width:780px)';
const preference='pero.live.nav-open';
function layout(){
  if(typeof matchMedia==='undefined')return 'wide';
  return matchMedia(phoneQuery).matches?'phone':matchMedia(overlayQuery).matches?'tablet':'wide';
}
function initialWidth(){
  try{return localStorage.getItem(preference)!=='0';}catch{return true;}
}

export function Shell({items,id,fresh,viewer,dark,account,onCreate,onView,onItems,onChoose,onTheme,onRefresh,onExpenses,onLeave,onProfile,children}:Props){
  const [mode,setMode]=useState(layout);
  const [pinned,setPinned]=useState(initialWidth);
  const [drawer,setDrawer]=useState(false);
  const [filter,setFilter]=useState('');
  const [profile,setProfile]=useState(false);
  const shell=useRef<HTMLDivElement>(null);
  const toggle=useRef<HTMLButtonElement>(null);
  const field=useRef<HTMLInputElement>(null);
  const list=useRef<HTMLDivElement>(null);
  const focusSearch=useRef(false);
  const compact=mode!=='wide',phone=mode==='phone';
  const expanded=compact?drawer:pinned;
  const shown=visibleItems(items,filter);
  const name=account||'Локальная студия';
  const theme=dark?'Светлая тема':'Тёмная тема';
  const themeIcon=dark?<Sun size={17}/>:<Moon size={17}/>;

  // Состояние шторки не заменяет предпочтение пользователя на широком экране.
  function expand(value:boolean){
    setProfile(false);
    if(compact)setDrawer(value);
    else{
      setPinned(value);
      try{localStorage.setItem(preference,value?'1':'0');}catch{/* Храним выбор до конца сеанса. */}
    }
    if(value)onRefresh();
  }
  function choose(action:()=>void){
    setProfile(false);
    if(compact)setDrawer(false);
    action();
  }
  function edit(value:string){
    setFilter(value);
    if(list.current)list.current.scrollTop=0;
  }
  function keyboard(e:KeyboardEvent<HTMLElement>){
    if(e.defaultPrevented||profile)return;
    if(e.key==='Escape'){
      e.preventDefault();
      if(filter&&e.target===field.current)edit('');
      else if(expanded){expand(false);toggle.current?.focus({preventScroll:true});}
    }
    if(drawer&&e.key==='Tab'){
      const controls=e.currentTarget.querySelectorAll<HTMLElement>('button:enabled:not([tabindex="-1"]),input:enabled');
      const first=controls[0],last=controls[controls.length-1];
      if(e.shiftKey&&e.target===first){e.preventDefault();last?.focus();}
      if(!e.shiftKey&&e.target===last){e.preventDefault();first?.focus();}
    }
  }
  useLayoutEffect(()=>{
    if(expanded&&focusSearch.current)field.current?.focus({preventScroll:true});
    else if(drawer)toggle.current?.focus({preventScroll:true});
    focusSearch.current=false;
    if(!drawer)return;
    const opener=phone?shell.current?.querySelector<HTMLElement>('.shell-opener'):toggle.current;
    return ()=>queueMicrotask(()=>opener?.focus({preventScroll:true}));
  },[expanded,drawer,phone]);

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
    const queries=[matchMedia(overlayQuery),matchMedia(phoneQuery)];
    const resize=()=>{setMode(layout());setDrawer(false);setProfile(false);};
    for(const mq of queries)mq.addEventListener('change',resize);
    return ()=>{for(const mq of queries)mq.removeEventListener('change',resize);};
  },[]);

  const label=expanded?'Свернуть меню':'Открыть меню';
  return <div className="dialog-shell" ref={shell}>
    <div className={'shell-slot'+(expanded?' shell-expanded':'')}>
      {phone&&<IconButton className="shell-opener" label="Открыть меню" icon={<PanelLeft size={17}/>}
        ariaControls="shell-navigation" expanded={drawer} hidden={drawer} onClick={()=>expand(true)}/>}
      <div className="shell-shade" aria-hidden="true" onClick={()=>expand(false)}/>
      <aside id="shell-navigation" className={'shell-nav'+(drawer?' shell-overlay':'')} aria-label="Навигация"
        role={drawer?'dialog':undefined} aria-modal={drawer||undefined} inert={phone&&!drawer} onKeyDown={keyboard}>
        <div className="shell-frame">
          <div className="shell-header">
            <button type="button" ref={toggle} className="shell-brand" aria-label={label} title={label}
              aria-expanded={expanded} onClick={()=>expand(!expanded)}>
              <span className="shell-icon"><Mark/></span>
              <span className="shell-copy shell-word">PERO <small>CAD</small></span>
              <span className="shell-copy shell-fold"><PanelLeftClose size={17}/></span>
            </button>
          </div>
          <div className="shell-search">
            <button type="button" className="shell-icon" aria-label="Поиск" title="Поиск" tabIndex={expanded?-1:0}
              onClick={()=>{if(expanded)field.current?.focus();else{focusSearch.current=true;expand(true);}}}>
              <Search size={16}/>
            </button>
            <input id="shell-search" ref={field} className="shell-copy" type="search" value={filter}
              aria-label="Поиск по изделиям" placeholder="Поиск" disabled={!expanded}
              onChange={e=>edit(e.target.value)}
              onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing&&shown.length===1)choose(()=>onChoose(shown[0].id));}}/>
          </div>
          <Button variant="ghost" aria-label="Новое изделие" title="Новое изделие" aria-current={fresh&&!viewer?'page':undefined}
            icon={<SquarePen size={16}/>} onClick={()=>choose(onCreate)}>Новое изделие</Button>
          <Button variant="ghost" aria-label="Просмотр" title="Просмотр" aria-current={viewer?'page':undefined}
            icon={<Box size={16}/>} onClick={()=>choose(onView)}>Просмотр</Button>
          <Button variant="ghost" aria-label="Мои изделия" title="Мои изделия" icon={<FolderOpen size={16}/>}
            onClick={()=>choose(onItems)}>Мои изделия</Button>
          <div className="shell-history shell-copy" ref={list} inert={!expanded}>
            {!filter&&<><h2>Проекты</h2><p>Проекты пока недоступны</p></>}
            <h2>{filter?'Результаты поиска':'Недавние изделия'}</h2>
            {shown.map(item=><button type="button" key={item.id} title={item.title} aria-current={item.id===id?'page':undefined}
              onClick={()=>choose(()=>onChoose(item.id))}>{item.title}</button>)}
            {!shown.length&&<p>{filter?'Ничего не найдено':'Здесь появятся ваши изделия'}</p>}
          </div>
          <div className="shell-footer">
            {onExpenses&&<Button variant="ghost" aria-label="Расходы на ИИ" title="Расходы на ИИ"
              icon={<ChartColumn size={16}/>} onClick={()=>choose(onExpenses)}>Расходы на ИИ</Button>}
            <Button variant="ghost" aria-label={theme} title={theme} icon={themeIcon} onClick={onTheme}>{theme}</Button>
            <button className="shell-user" type="button" aria-label="Профиль" title="Профиль"
              aria-expanded={profile} onClick={()=>setProfile(v=>!v)}>
              <span className="shell-icon"><Avatar name={name}/></span>
              <span className="shell-copy shell-name">{name}</span>
              <Ellipsis className="shell-copy" size={17}/>
            </button>
          </div>
        </div>
        {profile&&<Popover label="Профиль" onClose={()=>setProfile(false)} className="shell-account">
          <strong>{name}</strong>
          {onProfile&&<Button variant="ghost" onClick={()=>choose(onProfile)}>Кабинет</Button>}
          {onExpenses&&<Button variant="ghost" icon={<ChartColumn size={17}/>} onClick={()=>choose(onExpenses)}>Расходы на ИИ</Button>}
          {onLeave&&<Button variant="ghost" icon={<LogOut size={17}/>} onClick={()=>choose(onLeave)}>Выйти</Button>}
        </Popover>}
      </aside>
    </div>
    <div className="shell-content" inert={drawer}>{children}</div>
  </div>;
}
