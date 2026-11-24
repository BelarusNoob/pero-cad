import { ChevronDown } from 'lucide-react';
import { revisionNumber } from './format';
import type { Project, Revision } from './types';

export function ProjectHeading({ project, revision, onRevision, status }: {
  project: Project;
  revision?: Revision;
  onRevision: (id: string) => void;
  status?: string;
}) {
  return <div className="project-heading">
    <div className="project-title"><h1>{project.name}</h1>{project.demo && <span className="demo-badge">Демо</span>}</div>
    {(project.revisions.length > 0 || status) && <div className="project-heading-meta">
      {project.revisions.length > 0 && <div className="revision-picker">
        <select aria-label="Выбрать редакцию" value={revision?.id ?? ''} onChange={event => onRevision(event.target.value)}>
          {project.revisions.map(item => <option key={item.id} value={item.id}>Редакция {revisionNumber(item.number)}{item.id === project.activeRevisionId ? ' · текущая' : ''}</option>)}
        </select><ChevronDown size={13} aria-hidden="true" />
      </div>}
      {status && <span className={`status-chip status-${project.status}`}><i />{status}</span>}
    </div>}
  </div>;
}
