import { Box, Download, FileArchive, FileBox, FolderOpen, Image as ImageIcon, LoaderCircle, ReceiptText } from 'lucide-react';
import { lazy, Suspense, useCallback, useRef, useState } from 'react';
import { ApiError, errorText } from './api';
import { EstimateView } from './Estimate';
import { dateLabel, money, revisionNumber } from './format';
import { ProjectHeading } from './ProjectHeading';
import type { CameraAngle } from './three-assets';
import type { Project, Revision } from './types';

export const loadModelView = () => import('./ModelView');
const ModelView = lazy(loadModelView);
const RenderView = lazy(() => import('./RenderView'));
const tabs = [
  { id: 'model', label: '3D', icon: Box },
  { id: 'estimate', label: 'Смета', icon: ReceiptText },
  { id: 'render', label: 'Рендер', icon: ImageIcon },
  { id: 'bazis', label: 'В Базис', icon: Download },
] as const;
export type WorkspaceTab = (typeof tabs)[number]['id'];

function Bazis({ revision }: { revision?: Revision }) {
  const [loading, setLoading] = useState<'b3d' | 'package'>();
  const [error, setError] = useState('');
  const file = revision?.bazis;
  if (!revision || file?.status !== 'ready' || !file.url) return <div className="empty-state"><FileBox size={32} /><h2>Файл БАЗИС ещё не готов</h2><p>Выгрузка появится после сборки редакции.</p></div>;
  const name = file.fileName ?? 'Модель.b3d';
  const packageName = file.packageFileName ?? `${name.replace(/\.b3d$/i, '')}.zip`;
  async function download(url: string, fileName: string, kind: 'b3d' | 'package') {
    if (loading) return;
    setLoading(kind);
    setError('');
    try {
      const response = await fetch(url, { cache: 'no-store' });
      if (!response.ok) {
        const info = await response.json().catch(() => null);
        const message = kind === 'package' ? 'Не удалось скачать пакет с материалами.' : 'Не удалось скачать B3D.';
        throw new ApiError(response.status, typeof info?.error === 'string' ? info.error : message);
      }
      const address = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = address;
      link.download = fileName;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(address), 1000);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoading(undefined);
    }
  }
  return <div className="bazis-view scrollable">
    <h2>Выгрузка в БАЗИС</h2>
    <div className="download-card">
      <div className="file-symbol"><FileBox size={26} /></div>
      <div className="file-meta"><strong>{name}</strong><span>Редакция {revisionNumber(revision.number)}{revision.createdAt ? ` · ${dateLabel(revision.createdAt)}` : ''}</span></div>
      <div className="download-actions">
        <a className="button primary" aria-disabled={!!loading || undefined} href={file.url} download={name} onClick={event => {
          event.preventDefault();
          void download(event.currentTarget.href, name, 'b3d');
        }}>{loading === 'b3d' ? <LoaderCircle size={17} className="spin" /> : <Download size={17} />}{loading === 'b3d' ? 'Загружаем…' : 'Скачать B3D'}</a>
        {file.packageUrl && <a className="button small secondary" aria-label="Скачать B3D с материалами" aria-disabled={!!loading || undefined}
          href={file.packageUrl} download={packageName} onClick={event => {
            event.preventDefault();
            void download(event.currentTarget.href, packageName, 'package');
          }}>{loading === 'package' ? <LoaderCircle size={16} className="spin" /> : <FileArchive size={16} />}{loading === 'package' ? 'Загружаем пакет…' : 'B3D с материалами'}</a>}
      </div>
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <p className="muted bazis-instructions">В БАЗИС-Мебельщике выберите «Файл → Открыть» и укажите скачанный B3D.</p>
  </div>;
}

export function Workspace({ project, revision, tab, dark, loading, readOnly, onTab, onRevision, onChangeMaterial }: {
  project?: Project;
  revision?: Revision;
  tab: WorkspaceTab;
  dark: boolean;
  loading: boolean;
  readOnly: boolean;
  onTab: (tab: WorkspaceTab) => void;
  onRevision: (id: string) => void;
  onChangeMaterial: (from: string, to: string, key: string) => Promise<void>;
}) {
  const tabList = useRef<HTMLDivElement>(null);
  const lastAngle = useRef<{ revisionId: string; angle: CameraAngle } | undefined>(undefined);
  const rememberAngle = useCallback((revisionId: string, angle: CameraAngle) => {
    lastAngle.current = { revisionId, angle };
  }, []);
  if (!project) return <main className="workspace workspace-placeholder" aria-label="Рабочее поле">
    <div className="empty-state">{loading ? <LoaderCircle className="spin" size={30} /> : <FolderOpen size={32} />}
      <h1>{loading ? 'Загружаем проекты…' : 'Откройте проект'}</h1>
      {!loading && <p>{readOnly ? 'Выберите проект в списке.' : 'Выберите проект в списке или создайте новый.'}</p>}
    </div>
  </main>;

  const estimateTotal = revision?.estimate?.total;
  return <main className="workspace" aria-label="Рабочее поле">
    <div className="mobile-project-heading"><ProjectHeading project={project} revision={revision} onRevision={onRevision} /></div>
    <div className="workspace-tabs" role="tablist" aria-label="Содержимое проекта" ref={tabList} onKeyDown={event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      const enabled = Array.from(tabList.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]:not([aria-disabled])') ?? []);
      const current = enabled.indexOf(event.target as HTMLButtonElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? enabled.length - 1 :
        (current + (event.key === 'ArrowLeft' ? -1 : 1) + enabled.length) % enabled.length;
      event.preventDefault();
      enabled[next]?.focus();
      enabled[next]?.click();
    }}>
      {tabs.map(({ id, label, icon: Icon }) => <button key={id} type="button" id={`tab-${id}`} role="tab" aria-selected={tab === id} aria-controls="workspace-panel" tabIndex={tab === id ? 0 : -1}
        className="workspace-tab" onClick={() => onTab(id)}><Icon size={17} />{label}{id === 'estimate' && estimateTotal != null && <small>{money(estimateTotal, true)}</small>}</button>)}
    </div>
    <section className="workspace-panel" id="workspace-panel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
      {tab === 'model' && (revision ? <Suspense fallback={<div className="empty-state"><LoaderCircle className="spin" size={27} /><p>Открываем 3D…</p></div>}>
        <ModelView key={revision.id} revision={revision} dark={dark} allowLegacyMaterials={!readOnly}
          onExport={() => onTab('bazis')} onAngle={rememberAngle} />
      </Suspense> :
        <div className="empty-state"><Box size={31} /><h2>{project.status === 'pending' ? 'Собираем модель' : 'Модель ещё не создана'}</h2>
          {project.status === 'pending' ? <p>Первая редакция появится здесь.</p>
            : !readOnly && <p>Опишите изделие в переписке, чтобы собрать первую редакцию.</p>}</div>)}
      {tab === 'estimate' && <EstimateView key={revision?.id} revision={revision} editable={!readOnly && revision?.id === project.activeRevisionId} pending={project.status === 'pending'} onChangeMaterial={onChangeMaterial} />}
      {tab === 'render' && <Suspense fallback={<div className="empty-state"><LoaderCircle className="spin" size={27} /></div>}>
        <RenderView key={revision?.id} revision={revision} projectName={project.name} onExport={() => onTab('bazis')}
          readAngle={() => lastAngle.current?.revisionId === revision?.id ? lastAngle.current?.angle : undefined} />
      </Suspense>}
      {tab === 'bazis' && <Bazis key={revision?.id} revision={revision} />}
    </section>
  </main>;
}
