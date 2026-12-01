import { Box, Folder, FolderOpen, LoaderCircle, Plus, Ruler, Search, Upload } from 'lucide-react';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { dateLabel } from './format';
import type { ProjectSummary } from './types';

export function Brand() {
  return <div className="brand-lockup"><span className="brand-icon"><Box size={18} strokeWidth={2} /></span><strong>PERO</strong></div>;
}

export function ProjectList({ projects, active, loading, accountBusy, demoAvailable, account, onOpen, onCreate, onDemo, onImport, onPlanner }: {
  projects: ProjectSummary[];
  active?: string;
  loading: boolean;
  accountBusy: boolean;
  demoAvailable: boolean;
  account: ReactNode;
  onOpen: (id: string) => void;
  onCreate: () => void;
  onDemo: () => void;
  onImport?: () => void;
  onPlanner?: () => void;
}) {
  const [query, setQuery] = useState('');
  const list = projects.filter(project => project.name.toLocaleLowerCase('ru').includes(query.trim().toLocaleLowerCase('ru')));
  return <aside className="sidebar" aria-label="Проекты">
    <div className="sidebar-brand"><Brand /></div>
    <button className={onImport || onPlanner ? 'button new-project with-import' : 'button new-project'} type="button" disabled={accountBusy} onClick={onCreate}><Plus size={18} />Новый проект</button>
    {onImport && <button className={`button secondary project-import-entry${onPlanner ? ' with-planner' : ''}`}
      type="button" disabled={accountBusy} onClick={onImport}><Upload size={17} />Загрузить модель</button>}
    {onPlanner && <button className="button secondary project-import-entry" type="button" disabled={accountBusy} onClick={onPlanner}>
      <Ruler size={17} />План помещения
    </button>}
    <div className="project-list-heading"><h2>Проекты</h2><span>{projects.length}</span></div>
    {(projects.length > 1 || query) && <label className="search-box"><Search size={16} /><input type="search" aria-label="Поиск по проектам" placeholder="Поиск по проектам" value={query} onChange={event => setQuery(event.target.value)} /></label>}
    <nav className="project-list scrollable" aria-label="Список проектов">
      {list.map(project => <button key={project.id} type="button" className="project-item" aria-current={active === project.id ? 'page' : undefined} onClick={() => onOpen(project.id)}>
        <span className="project-item-icon">{active === project.id ? <FolderOpen size={17} /> : <Folder size={17} />}</span>
        <span className="project-item-content"><strong title={project.name}>{project.name}</strong>
          {project.pending ? <small className="project-pending"><LoaderCircle size={12} className="spin" aria-hidden="true" />Идёт работа</small> :
            <small>{project.demo ? 'Демонстрационный проект' : dateLabel(project.updatedAt)}</small>}
        </span>
      </button>)}
      {list.length === 0 && <p className="list-empty">{loading ? 'Загрузка…' : query.trim() ? 'Проекты не найдены' : 'Здесь будут ваши проекты'}</p>}
      {demoAvailable && !projects.some(project => project.demo) && <button className="button secondary demo-button" type="button" disabled={accountBusy} onClick={onDemo}><FolderOpen size={15} /> Открыть пример</button>}
    </nav>
    <div className="account-bar">{account}</div>
  </aside>;
}
