import { useState } from 'react';
import { ArrowUpRight, Box, House, Moon, PenTool, Sun } from 'lucide-react';

const tabs = [
  { title: 'Главная', icon: House },
  { title: 'Просмотр', icon: Box },
  { title: 'Создание', icon: PenTool },
] as const;
type Page = typeof tabs[number]['title'];

export function Brand() {
  return <svg className="brand-icon" width="27" height="27" viewBox="0 0 32 32" fill="none" aria-hidden="true">
    <path d="M3 9 16 2l13 7v14l-13 7L3 23Z" stroke="currentColor" strokeWidth="2.1" strokeLinejoin="round"/>
    <path d="m3 9 13 7 13-7M16 16v14M9.5 12.5v14M9.5 12.5l13-7" stroke="currentColor" strokeWidth="2.1" strokeLinejoin="round"/>
  </svg>;
}

export function App() {
  const [page, setPage] = useState<Page>('Создание');
  const [dark, setDark] = useState(false);
  return <div className={'app' + (dark ? ' dark' : '')}>
    <header className="top">
      <div className="logo"><Brand />PERO <span>CAD</span></div>
      <nav aria-label="Разделы">{tabs.map(({ title, icon: Icon }) =>
        <button key={title} aria-current={page === title ? 'page' : undefined}
          onClick={() => setPage(title)}><Icon size={16}/>{title}</button>)}</nav>
      <div className="system"><span className="prototype">Прототип</span>
        <button className="icon" aria-label={dark ? 'Светлая тема' : 'Тёмная тема'} onClick={() => setDark(!dark)}>
          {dark ? <Sun/> : <Moon/>}</button></div>
    </header>
    {page === 'Главная' ? <main className="home">
      <div className="home-inner">
        <Brand/><h1>PERO CAD</h1>
        <p>Рабочее пространство для проектирования мебели</p>
        <div className="home-links">
          {tabs.slice(1).map(({title, icon:Icon}) => <button key={title} onClick={() => setPage(title)}>
            <Icon/><ArrowUpRight/><strong>{title}</strong>
            <span>{title === 'Просмотр' ? 'Изучите модель, откройте ящики и проверьте размеры.' : 'Обсудите изделие и попробуйте разные варианты отделки.'}</span>
          </button>)}
        </div>
      </div>
    </main> : <main>{page}</main>}
  </div>;
}
