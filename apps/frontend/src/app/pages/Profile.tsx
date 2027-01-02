import {useLayoutEffect,useRef,useState} from 'react';
import {ArrowLeft,ChartColumn,ChevronRight,Database,LogOut,Moon,Settings2,Sun,Users} from 'lucide-react';
import type {CabinetPage} from '../shell/route';
import type {AgentProfile} from '../../live/types';
import type {Filters} from '../data/expenses';
import {Avatar,Button,Notice,SearchField,SectionTitle} from '../ui';
import {Expenses} from './ExpensesTeam';
import './Profile.css';

const links=[
  {id:'my-expenses',title:'Мои расходы',icon:ChartColumn},
  {id:'expenses',title:'Расходы команды',icon:ChartColumn},
  {id:'users',title:'Сотрудники',icon:Users},
  {id:'models',title:'Модели ИИ',icon:Settings2},
  {id:'knowledge',title:'Библиотека знаний',icon:Database},
] as const;
const effort=new Map([['minimal','Минимальный'],['low','Низкий'],['medium','Средний'],['high','Высокий'],['xhigh','Очень высокий'],['max','Максимальный']]);
const level=(profile:AgentProfile)=>effort.get(profile.reasoning??'')??'Уровень не указан';

type Props={
  section:CabinetPage;admin:boolean;name:string;profiles:AgentProfile[];dark:boolean;
  onClose:()=>void;onTheme:()=>void;onLeave?:()=>void;onChange:(page:CabinetPage)=>void;
  onOpen:(item:string,revision?:string)=>void;onDenied?:(status:number)=>void;
  filters?:Filters;onFilters?:(f:Filters)=>void;
};

function Models({profiles}:{profiles:AgentProfile[]}){
  const [query,setQuery]=useState('');
  const shown=profiles.filter(p=>(p.title+' '+level(p)).toLocaleLowerCase('ru-RU').includes(query.trim().toLocaleLowerCase('ru-RU')));
  return <>
    <div className="account-roles">
      <div><strong>Проектировщик</strong><span>Назначение роли недоступно</span></div>
      <div><strong>Инженер</strong><span>Независимая проверка недоступна</span></div>
    </div>
    <SearchField label="Поиск по профилям" placeholder="Модель или уровень рассуждения" value={query} onChange={setQuery}/>
    <SectionTitle>Профили этой студии</SectionTitle>
    {shown.map(p=><div className="account-profile" key={p.id}><strong>{p.title}</strong><span>{level(p)}</span></div>)}
    {!shown.length&&<p role="status">{profiles.length?'Ничего не найдено':'Сервер не передал профили.'}</p>}
    <Notice title="Настройка ролей пока недоступна"
      reason="Сервер показывает доступные профили, но не передаёт назначения для каждой роли и не принимает изменения."/>
  </>;
}

export function Profile({section,admin,name,profiles,dark,onClose,onTheme,onLeave,onChange,onOpen,onDenied,filters,onFilters}:Props){
  const back=useRef<HTMLButtonElement>(null);
  const allowed=admin||section==='profile'||section==='my-expenses';
  const title=links.find(item=>item.id===section)?.title??'Профиль';
  useLayoutEffect(()=>{
    back.current?.focus({preventScroll:true});
    back.current?.closest('main')?.scrollTo(0,0);
  },[section]);
  return <main className="account-page" aria-label="Кабинет" onKeyDown={event=>{
    if(event.key==='Escape'&&!event.defaultPrevented){event.preventDefault();onClose();}
  }}>
    <div className="account-body">
      <nav aria-label="Кабинет">
        <button type="button" className="account-back" ref={back} onClick={onClose}><ArrowLeft size={16}/>К диалогу</button>
        {section!=='profile'&&<button type="button" className="account-back" onClick={()=>onChange('profile')}>Профиль</button>}
      </nav>
      {!allowed?<Notice title="Доступно администратору" reason="У вашей учётной записи нет доступа к этому разделу."/>:
        section==='expenses'?<Expenses onClose={onClose} onOpen={onOpen} onDenied={onDenied} filters={filters} onFilters={onFilters}/>:<>
        <h1 className="ui-page__title">{title}</h1>
        {section==='profile'&&<>
          <div className="account-owner"><Avatar name={name}/><div><strong>{name}</strong>
            <span>{admin?'Администратор':'Сотрудник'}</span></div>
          </div>
          <div className="account-profile"><span>Текущая модель</span>
            <strong>{profiles[0]?.title??'Нет данных'}</strong></div>
          <div className="account-profile"><span>Тема</span>
            <Button icon={dark?<Sun size={16}/>:<Moon size={16}/>} size="sm" onClick={onTheme}>
              {dark?'Светлая тема':'Тёмная тема'}</Button></div>
          <div className="account-links">
            {links.filter(({id})=>admin||id==='my-expenses').map(({id,title,icon:Icon})=>
              <button type="button" key={id} onClick={()=>onChange(id)}>
                <Icon size={17}/><span>{title}</span><ChevronRight size={16}/>
              </button>)}
          </div>
          {onLeave?<Button icon={<LogOut size={16}/>} onClick={onLeave}>Выйти</Button>:
            <p className="account-note">Локальная студия работает без входа в учётную запись.</p>}
        </>}
        {section==='my-expenses'&&<Notice title="Личный отчёт пока недоступен"
          reason="Сервер пока не возвращает расходы отдельного сотрудника."/>}
        {section==='users'&&<>
          <Notice title="Управление сотрудниками пока недоступно"
            reason="Список сотрудников, добавление, блокировка и сброс пароля станут доступны после подключения учётных записей."/>
          <Button variant="ghost" icon={<Settings2 size={16}/>} onClick={()=>onChange('models')}>Модели для команды</Button>
        </>}
        {section==='models'&&<Models profiles={profiles}/>}
        {section==='knowledge'&&<Notice title="Библиотека пока недоступна"
          reason="Сервер пока не передаёт карточки решений, их источники и историю проверок. Изменения в библиотеку из кабинета недоступны."/>}
      </>}
    </div>
  </main>;
}
