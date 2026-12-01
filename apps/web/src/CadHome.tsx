import { ArrowRight, FolderOpen, Ruler, Upload } from 'lucide-react';
import type { ReactNode } from 'react';
import { Brand } from './ProjectList';

type Mode = 'cad' | 'planner';
const modes = [
  { id: 'cad', title: 'Загрузить модель', detail: 'Откройте B3D или SKP для просмотра и согласования в 3D.', icon: Upload },
  { id: 'planner', title: 'Создать проект', detail: 'Задайте помещение и соберите мебель вручную или с ИИ.', icon: Ruler },
] as const;

export function CadHome({ account, notice, onMode, onArchive }: {
  account: ReactNode;
  notice?: ReactNode;
  onMode: (mode: Mode) => void;
  onArchive: () => void;
}) {
  return <div className="app-shell cad-shell">
    <header className="cad-header"><Brand />{account}</header>
    {notice}
    <main className="cad-home scrollable" aria-labelledby="cad-home-title">
      <div className="cad-home-content">
        <h1 id="cad-home-title">PERO CAD</h1>
        <div className="cad-home-modes">
          {modes.map(({ id, title, detail, icon: Icon }) => <button key={id} type="button" className="cad-home-mode"
            aria-labelledby={`mode-${id}-title`} aria-describedby={`mode-${id}-detail`} onClick={() => onMode(id)}>
            <span className="cad-home-mode-icon"><Icon size={24} /></span>
            <strong id={`mode-${id}-title`}>{title}</strong>
            <span id={`mode-${id}-detail`} className="cad-home-mode-detail">{detail}</span>
            <ArrowRight className="cad-home-mode-arrow" size={20} aria-hidden="true" />
          </button>)}
        </div>
        <a className="button secondary cad-archive-link" href="/?archive=1" onClick={event => {
          if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          onArchive();
        }}><FolderOpen size={16} />Архив проектов</a>
      </div>
    </main>
  </div>;
}
