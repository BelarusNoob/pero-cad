import { Box, LoaderCircle, Move, Plus, Search, X } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useState } from 'react';
import { request } from './api';
import { PlannerPlacementButton } from './PlannerPlacementButton';
import { blockDimensionFields, blockRange } from './planner-blocks';
import {
  catalogueAxes, catalogFilters, filterCatalog, interiorSearchRows, templateDefaultsWithinFilters,
  templateGroups, templateSearchRows,
} from './planner-catalog-search';
import type { CatalogFilters, CatalogGroup, CatalogueAxis } from './planner-catalog-search';
import { listPlannerInterior, PlannerInteriorBrowser } from './planner-interior-browser';
import type { InteriorCatalogEntry } from '../../../packages/web-model/src/interior-catalog-types';
import type { PlannerDimensions, PlannerTemplate } from '../../../packages/web-model/src/planner-catalog-types';
import type { Scene } from './types';
import { useCadRead } from './use-cad-read';
import type { SessionExpired } from './use-cad-read';
import { loadModelView } from './Workspace';
import './planner-catalog-search.css';

export type PlannerCatalogChoice = {
  templateId: PlannerTemplate['id'];
  templateVersion: PlannerTemplate['version'];
  dimensions: PlannerDimensions;
};

type DimensionsDraft = Record<keyof PlannerDimensions, string>;
type CatalogueMode = 'parametric' | 'interior';

const cataloguePath = '/cad/planner/catalog';
const ModelView = lazy(loadModelView);
const noPoll = () => false;
const axisNames = { widthMm: 'Ширина', heightMm: 'Высота', depthMm: 'Глубина' };
const templateKey = (template: PlannerTemplate) => `${template.id}:${template.version}`;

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

function CatalogSearch({ value, groups, total, invalidAxes, onChange }: {
  value: CatalogFilters;
  groups: CatalogGroup[];
  total: number;
  invalidAxes: CatalogueAxis[];
  onChange: (value: CatalogFilters) => void;
}) {
  const active = Boolean(value.query || value.group || catalogueAxes.some(axis => value.sizes[axis].min || value.sizes[axis].max));
  return <div className="planner-catalog-search">
    <div className="planner-catalog-search-line">
      <label className="planner-catalog-query">
        <span>Поиск</span>
        <span><Search size={16} aria-hidden="true" /><input type="search" value={value.query}
          placeholder="Название или синоним" onChange={event => onChange({ ...value, query: event.target.value })} /></span>
      </label>
      <label>Группа
        <select value={value.group} onChange={event => onChange({ ...value, group: event.target.value })}>
          <option value="">Все группы ({total})</option>
          {groups.map(group => <option value={group.id} key={group.id}>{group.label} ({group.count})</option>)}
        </select>
      </label>
    </div>
    <div className="planner-catalog-filter-actions">
      <details className="planner-catalog-size-filters">
        <summary>Размеры, мм</summary>
        <div className="planner-catalog-size-bounds">
          {catalogueAxes.map(axis => <fieldset key={axis}>
            <legend>{axisNames[axis]}</legend>
            {(['min', 'max'] as const).map(bound => <input key={bound} type="text" inputMode="decimal"
              aria-label={`${bound === 'min' ? 'Мин.' : 'Макс.'} ${axisNames[axis].toLowerCase()}, мм`}
              placeholder={bound === 'min' ? 'От' : 'До'} value={value.sizes[axis][bound]}
              aria-invalid={invalidAxes.includes(axis) || undefined}
              onChange={event => onChange({ ...value, sizes: { ...value.sizes,
                [axis]: { ...value.sizes[axis], [bound]: event.target.value },
              } })} />)}
          </fieldset>)}
        </div>
      </details>
      {active && <button className="button small text-action" type="button" onClick={() => onChange(catalogFilters())}>Сбросить фильтры</button>}
    </div>
    {!!invalidAxes.length && <p className="form-error" role="alert">Укажите размеры от меньшей границы к большей.</p>}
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

function CatalogWorkspace({ templates, filters, initial, dark, canAdd, onChoice, onAdd, onPlace, onCancelPlacement, onExpired }: {
  templates: PlannerTemplate[];
  filters: CatalogFilters;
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
  const initialTemplate = starting ?? templates[0];
  const [selected, setSelected] = useState(() => templateKey(initialTemplate));
  const template = templates.find(item => templateKey(item) === selected) ?? templates[0];
  const key = templateKey(template);
  const [selectedDraft, setDraft] = useState(() => ({ key: templateKey(initialTemplate),
    sizes: draftOf(starting && initial ? initial.dimensions : templateDefaultsWithinFilters(initialTemplate, filters)) }));
  const defaults = useMemo(() => draftOf(templateDefaultsWithinFilters(template, filters)), [template, filters]);
  const draft = selectedDraft.key === key ? selectedDraft.sizes : defaults;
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
    const key = templateKey(next);
    if (key === selected && key === selectedDraft.key) return;
    setSelected(key);
    setDraft({ key, sizes: draftOf(templateDefaultsWithinFilters(next, filters)) });
  }

  return <div className="planner-catalog">
    <nav className="planner-catalog-library scrollable" aria-label="Группы мебельных блоков">
      {templateGroups.map(group => {
        const items = templates.filter(item => item.group === group.id);
        return items.length > 0 && <section key={group.id} aria-label={group.label}>
          <h3>{group.label}</h3>
          <ul className="cad-project-list">
            {items.map(item => <li key={templateKey(item)}>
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
        <p className="muted">Версия {template.version} · Входит в выгрузку B3D</p>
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
              onChange={event => setDraft({ key: templateKey(template), sizes: { ...draft, [id]: event.target.value } })} />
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

export function PlannerCatalog({ templates, error, initial, dark, canAdd, canAddInterior = canAdd, onChoice, onAdd, onPlace, onPlaceInterior,
  onCancelPlacement, onClose, onRetry, onExpired }: {
  templates?: PlannerTemplate[];
  error: string;
  initial?: PlannerCatalogChoice;
  dark: boolean;
  canAdd: boolean;
  canAddInterior?: boolean;
  onChoice: (choice: PlannerCatalogChoice) => void;
  onAdd: (choice: PlannerCatalogChoice) => void;
  onPlace: (choice: PlannerCatalogChoice, dragging: boolean) => string | undefined;
  onPlaceInterior?: (item: InteriorCatalogEntry, dragging: boolean) => string | undefined;
  onCancelPlacement: (id: string) => void;
  onClose: () => void;
  onRetry: () => void;
  onExpired: SessionExpired;
}) {
  const title = useId();
  const [mode, setMode] = useState<CatalogueMode>('parametric');
  const [filters, setFilters] = useState(() => ({ parametric: catalogFilters(), interior: catalogFilters() }));
  const interior = useCadRead(listPlannerInterior, noPoll, onExpired, mode === 'interior');
  const templateRows = useMemo(() => templateSearchRows(templates ?? []), [templates]);
  const interiorRows = useMemo(() => interiorSearchRows(interior.data ?? []), [interior.data]);
  const matchingTemplates = useMemo(() => filterCatalog(templateRows, filters.parametric), [templateRows, filters.parametric]);
  const matchingInterior = useMemo(() => filterCatalog(interiorRows, filters.interior), [interiorRows, filters.interior]);
  const isInterior = mode === 'interior';
  const data = isInterior ? interior.data : templates;
  const failure = isInterior ? interior.error : error;
  const matches = isInterior ? matchingInterior : matchingTemplates;
  return <aside className="planner-floating planner-catalog-panel planner-searchable-catalog scrollable" role="dialog" aria-labelledby={title}
    onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}>
    <div className="dialog-heading">
      <h2 id={title}>Каталог блоков</h2>
      <button className="icon-button" type="button" onClick={onClose} aria-label="Закрыть"><X size={19} /></button>
    </div>
    <div className="planner-catalog-modes" role="group" aria-label="Разделы каталога">
      <button type="button" aria-pressed={!isInterior} onClick={() => setMode('parametric')}>Параметрические</button>
      <button type="button" aria-pressed={isInterior} onClick={() => setMode('interior')}>Для интерьера</button>
    </div>
    {failure ? <CatalogError message={failure} onRetry={isInterior ? () => interior.refresh() : onRetry} /> :
      !data ? <div className="empty-state" role="status"><LoaderCircle size={25} className="spin" />Загружаем каталог…</div> :
      !data.length ? <p className="empty-state">Каталог пока пуст.</p> : <>
        <CatalogSearch key={mode} value={filters[mode]} groups={matches.groups} total={matches.total} invalidAxes={matches.invalidAxes}
          onChange={value => setFilters(previous => ({ ...previous, [mode]: value }))} />
        {matches.items.length === 0 ? <p className="empty-state" role="status">По этим фильтрам ничего не найдено.</p> :
          isInterior ? <PlannerInteriorBrowser items={matchingInterior.items} dark={dark} canAdd={canAddInterior}
            onPlace={onPlaceInterior} onCancelPlacement={onCancelPlacement} onExpired={onExpired} /> :
            <CatalogWorkspace templates={matchingTemplates.items} filters={filters.parametric} initial={initial} dark={dark} canAdd={canAdd}
              onChoice={onChoice} onAdd={onAdd} onPlace={onPlace} onCancelPlacement={onCancelPlacement} onExpired={onExpired} />}
      </>}
  </aside>;
}
