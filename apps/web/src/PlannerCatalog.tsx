import { Box, LoaderCircle, Move, Plus, X } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useState } from 'react';
import { request } from './api';
import { PlannerPlacementButton } from './PlannerPlacementButton';
import { blockDimensionFields, blockRange } from './planner-blocks';
import type { PlannerDimensions, PlannerTemplate } from '../../../packages/web-model/src/planner-catalog-types';
import type { Scene } from './types';
import { useCadRead } from './use-cad-read';
import type { SessionExpired } from './use-cad-read';
import { loadModelView } from './Workspace';

export type PlannerCatalogChoice = {
  templateId: PlannerTemplate['id'];
  templateVersion: PlannerTemplate['version'];
  dimensions: PlannerDimensions;
};

type DimensionsDraft = Record<keyof PlannerDimensions, string>;

const cataloguePath = '/cad/planner/catalog';
const ModelView = lazy(loadModelView);
const noPoll = () => false;
const groups: { id: PlannerTemplate['group']; label: string }[] = [
  { id: 'lower', label: 'Нижние блоки' },
  { id: 'upper', label: 'Навесные блоки' },
  { id: 'tall', label: 'Высокие блоки' },
  { id: 'filler', label: 'Доборы' },
];
function draftOf({ widthMm, heightMm, depthMm }: PlannerDimensions): DimensionsDraft {
  return { widthMm: String(widthMm), heightMm: String(heightMm), depthMm: String(depthMm) };
}

function dimensionAllowed(value: string, min: number, max: number) {
  const size = value.trim() ? Number(value) : NaN;
  return Number.isFinite(size) && size >= min && size <= max;
}

function readChoice(template: PlannerTemplate, draft: DimensionsDraft): PlannerCatalogChoice | undefined {
  if (blockDimensionFields.some(({ id }) => !dimensionAllowed(draft[id], template.min[id], template.max[id]))) return;
  return {
    templateId: template.id, templateVersion: template.version,
    dimensions: { widthMm: Number(draft.widthMm), heightMm: Number(draft.heightMm), depthMm: Number(draft.depthMm) },
  };
}

function previewPath(choice: PlannerCatalogChoice, asset: 'scene' | 'glb') {
  const { templateId, templateVersion, dimensions } = choice;
  const query = new URLSearchParams({
    widthMm: String(dimensions.widthMm), heightMm: String(dimensions.heightMm), depthMm: String(dimensions.depthMm),
  });
  return `${cataloguePath}/${encodeURIComponent(templateId)}/${templateVersion}/${asset}?${query}`;
}

export async function listPlannerTemplates(signal: AbortSignal) {
  return (await request<{ templates: PlannerTemplate[] }>(cataloguePath, { signal })).templates;
}

function CatalogError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <div className="cad-read-error">
    <p role="alert">{message}</p>
    <button className="button small secondary" type="button" onClick={onRetry}>Обновить</button>
  </div>;
}

function CatalogPreview({ choice, dark, onExpired }: {
  choice: PlannerCatalogChoice;
  dark: boolean;
  onExpired: SessionExpired;
}) {
  const scenePath = previewPath(choice, 'scene');
  const read = useCallback((signal: AbortSignal) => request<Scene>(scenePath, { signal }), [scenePath]);
  const model = useCadRead(read, noPoll, onExpired);
  const loading = <div className="empty-state" role="status"><LoaderCircle size={25} className="spin" />Открываем 3D блока…</div>;
  if (model.error) return <CatalogError message={model.error} onRetry={() => model.refresh()} />;
  if (!model.data) return loading;
  return <Suspense fallback={loading}>
    <ModelView revision={{ id: scenePath, number: choice.templateVersion, scene: model.data,
      glb: { url: `/api/web${previewPath(choice, 'glb')}` } }} dark={dark} allowLegacyMaterials={false} />
  </Suspense>;
}

function CatalogWorkspace({ templates, initial, dark, canAdd, onChoice, onAdd, onPlace, onCancelPlacement, onExpired }: {
  templates: PlannerTemplate[];
  initial?: PlannerCatalogChoice;
  dark: boolean;
  canAdd: boolean;
  onChoice: (choice: PlannerCatalogChoice) => void;
  onAdd: (choice: PlannerCatalogChoice) => void;
  onPlace: (choice: PlannerCatalogChoice, dragging: boolean) => string | undefined;
  onCancelPlacement: (id: string) => void;
  onExpired: SessionExpired;
}) {
  const starting = templates.find(template => template.id === initial?.templateId && template.version === initial.templateVersion);
  const [template, setTemplate] = useState(starting ?? templates[0]);
  const [draft, setDraft] = useState(() => draftOf(starting && initial ? initial.dimensions : template.defaults));
  const choice = useMemo(() => readChoice(template, draft), [template, draft]);
  const [preview, setPreview] = useState(choice);
  const wantedScene = choice && previewPath(choice, 'scene');
  const controlId = useId();
  useEffect(() => {
    if (!choice) return;
    onChoice(choice);
    const timer = window.setTimeout(() => setPreview(choice), 200);
    return () => window.clearTimeout(timer);
  }, [choice, onChoice]);

  function select(next: PlannerTemplate) {
    if (next.id === template.id && next.version === template.version) return;
    setTemplate(next);
    setDraft(draftOf(next.defaults));
  }

  return <div className="planner-catalog">
    <nav className="planner-catalog-library scrollable" aria-label="Группы мебельных блоков">
      {groups.map(group => {
        const items = templates.filter(item => item.group === group.id);
        return items.length > 0 && <section key={group.id} aria-label={group.label}>
          <h3>{group.label}</h3>
          <ul className="cad-project-list">
            {items.map(item => <li key={`${item.id}:${item.version}`}>
              <button type="button" className="project-item planner-catalog-template"
                aria-pressed={item.id === template.id && item.version === template.version}
                onClick={() => select(item)}>
                <span className="project-item-icon"><Box size={16} /></span>
                <span className="project-item-content"><strong>{item.name}</strong></span>
              </button>
            </li>)}
          </ul>
        </section>;
      })}
    </nav>
    <section className="planner-catalog-body" aria-label="Размеры и просмотр блока">
      <div className="planner-catalog-heading">
        <h3>{template.name}</h3>
        <p className="muted">Версия {template.version}</p>
      </div>
      <div className="stack-form planner-catalog-dimensions">
        {blockDimensionFields.map(({ id, label }) => {
          const key = `${controlId}-${id}`;
          const valid = dimensionAllowed(draft[id], template.min[id], template.max[id]);
          return <div key={id}>
            <label htmlFor={key}>{label}</label>
            <input id={key} type="number" step="any" inputMode="decimal" value={draft[id]}
              min={template.min[id]} max={template.max[id]} readOnly={template.min[id] === template.max[id]}
              aria-invalid={valid ? undefined : true} aria-describedby={`${key}-limits`}
              onChange={event => setDraft(previous => ({ ...previous, [id]: event.target.value }))} />
            <p className="muted" id={`${key}-limits`}>{blockRange(template.min[id], template.max[id])}</p>
          </div>;
        })}
      </div>
      <div className="planner-catalog-preview" aria-label="3D-предпросмотр блока">
        {!choice ? <p className="empty-state" role="alert">Укажите размеры в диапазоне шаблона.</p> :
          preview && previewPath(preview, 'scene') === wantedScene ?
            <CatalogPreview key={wantedScene} choice={preview} dark={dark} onExpired={onExpired} /> :
            <div className="empty-state" role="status"><LoaderCircle className="spin" size={25} />Обновляем 3D…</div>}
      </div>
      <div className="planner-catalog-actions">
        <button className="button secondary" type="button" disabled={!choice || !canAdd}
          onClick={() => { if (choice && canAdd) onAdd(choice); }}>
          <Plus size={16} />Добавить в помещение
        </button>
        <PlannerPlacementButton primary disabled={!choice || !canAdd} onArm={dragging => choice && onPlace(choice, dragging)}
          onCancel={onCancelPlacement}>
          <Move size={16} />Разместить на холсте
        </PlannerPlacementButton>
      </div>
    </section>
  </div>;
}

export function PlannerCatalog({ templates, error, initial, dark, canAdd, onChoice, onAdd, onPlace, onCancelPlacement, onClose, onRetry, onExpired }: {
  templates?: PlannerTemplate[];
  error: string;
  initial?: PlannerCatalogChoice;
  dark: boolean;
  canAdd: boolean;
  onChoice: (choice: PlannerCatalogChoice) => void;
  onAdd: (choice: PlannerCatalogChoice) => void;
  onPlace: (choice: PlannerCatalogChoice, dragging: boolean) => string | undefined;
  onCancelPlacement: (id: string) => void;
  onClose: () => void;
  onRetry: () => void;
  onExpired: SessionExpired;
}) {
  const title = useId();
  return <aside className="planner-floating planner-catalog-panel scrollable" role="dialog" aria-labelledby={title}
    onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}>
    <div className="dialog-heading">
      <h2 id={title}>Каталог блоков</h2>
      <button className="icon-button" type="button" onClick={onClose} aria-label="Закрыть"><X size={19} /></button>
    </div>
    {error ? <CatalogError message={error} onRetry={onRetry} /> :
      !templates ? <div className="empty-state" role="status"><LoaderCircle size={25} className="spin" />Загружаем каталог…</div> :
      !templates.length ? <p className="empty-state">Каталог пока пуст.</p> :
      <CatalogWorkspace templates={templates} initial={initial} dark={dark} canAdd={canAdd}
        onChoice={onChoice} onAdd={onAdd} onPlace={onPlace} onCancelPlacement={onCancelPlacement} onExpired={onExpired} />}
  </aside>;
}
