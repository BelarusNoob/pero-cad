import { Accordion, ActionIcon, Alert, Button, Fieldset, Group, Loader, NativeSelect, NavLink, Paper, SimpleGrid, Stack, Text, TextInput, Title } from '@mantine/core';
import { Box, Move, Plus, Search, X } from 'lucide-react';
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
  return <Alert className="planner-catalog-error" color="red" role="alert">
    <Stack gap="xs" align="start">
      <Text size="sm">{message}</Text>
      <Button variant="default" type="button" onClick={onRetry}>Обновить</Button>
    </Stack>
  </Alert>;
}

function CatalogSearch({ value, groups, total, invalidAxes, onChange }: {
  value: CatalogFilters;
  groups: CatalogGroup[];
  total: number;
  invalidAxes: CatalogueAxis[];
  onChange: (value: CatalogFilters) => void;
}) {
  const active = Boolean(value.query || value.group || catalogueAxes.some(axis => value.sizes[axis].min || value.sizes[axis].max));
  return <Stack gap={4} className="planner-catalog-search">
    <div className="planner-catalog-search-line">
      <TextInput className="planner-catalog-query" label="Поиск" type="search" value={value.query}
        leftSection={<Search size={16} aria-hidden="true" />} placeholder="Название или синоним"
        onChange={event => onChange({ ...value, query: event.currentTarget.value })} />
      <NativeSelect label="Группа" value={value.group}
        data={[{ value: '', label: `Все группы (${total})` }, ...groups.map(group => ({ value: group.id, label: `${group.label} (${group.count})` }))]}
        onChange={event => onChange({ ...value, group: event.currentTarget.value })} />
    </div>
    <div className="planner-catalog-filter-actions">
      <Accordion className="planner-catalog-size-filters" variant="default" keepMountedMode="display-none" transitionDuration={0}>
        <Accordion.Item value="sizes">
          <Accordion.Control>Размеры, мм</Accordion.Control>
          <Accordion.Panel>
            <div className="planner-catalog-size-bounds">
              {catalogueAxes.map(axis => <Fieldset key={axis} variant="unstyled" legend={axisNames[axis]}>
                {(['min', 'max'] as const).map(bound => <TextInput key={bound} type="text" inputMode="decimal"
                  aria-label={`${bound === 'min' ? 'Мин.' : 'Макс.'} ${axisNames[axis].toLowerCase()}, мм`}
                  placeholder={bound === 'min' ? 'От' : 'До'} value={value.sizes[axis][bound]} error={invalidAxes.includes(axis)}
                  onChange={event => onChange({ ...value, sizes: { ...value.sizes,
                    [axis]: { ...value.sizes[axis], [bound]: event.currentTarget.value },
                  } })} />)}
              </Fieldset>)}
            </div>
          </Accordion.Panel>
        </Accordion.Item>
      </Accordion>
      {active && <Button variant="subtle" type="button" onClick={() => onChange(catalogFilters())}>Сбросить фильтры</Button>}
    </div>
    {!!invalidAxes.length && <Alert color="red" role="alert">Укажите размеры от меньшей границы к большей.</Alert>}
  </Stack>;
}

function CatalogPreview({ choice, dark, onExpired }: {
  choice: PlannerCatalogChoice;
  dark: boolean;
  onExpired: SessionExpired;
}) {
  const scenePath = previewPath(choice, 'scene');
  const read = useCallback((signal: AbortSignal) => request<Scene>(scenePath, { signal }), [scenePath]);
  const model = useCadRead(read, noPoll, onExpired);
  const loading = <Stack className="empty-state" role="status"><Loader size="sm" /><Text size="sm">Открываем 3D блока…</Text></Stack>;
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
          <Text component="h3" size="xs" c="dimmed">{group.label}</Text>
          <ul className="cad-project-list">
            {items.map(item => {
              const active = templateKey(item) === key;
              return <li key={templateKey(item)}>
                <NavLink component="button" type="button" className="planner-catalog-template" aria-pressed={active} active={active}
                  leftSection={<Box size={16} aria-hidden="true" />}
                  label={<Text component="span" size="sm" fw={600} title={item.name} lineClamp={2}>{item.name}</Text>}
                  onClick={() => select(item)} />
              </li>;
            })}
          </ul>
        </section>;
      })}
    </nav>
    <section className="planner-catalog-body" aria-label="Размеры и просмотр блока">
      <Group className="planner-catalog-heading" gap="xs" align="baseline" justify="space-between">
        <Title order={3} size="h5">{template.name}</Title>
        <Text size="xs" c="dimmed">Версия {template.version} · Входит в выгрузку B3D</Text>
      </Group>
      <div className="planner-catalog-dimensions">
        {blockDimensionFields.map(({ id, label }) => {
          const key = `${controlId}-${id}`;
          const valid = dimensionAllowed(draft[id], template.min[id], template.max[id]);
          return <TextInput key={id} id={key} label={label} type="number" step="any" inputMode="decimal" value={draft[id]}
            min={template.min[id]} max={template.max[id]} readOnly={template.min[id] === template.max[id]} error={!valid}
            description={blockRange(template.min[id], template.max[id])} descriptionProps={{ id: `${key}-limits` }}
            inputWrapperOrder={['label', 'input', 'description']}
            onChange={event => setDraft({ key: templateKey(template), sizes: { ...draft, [id]: event.currentTarget.value } })} />;
        })}
      </div>
      <div className="planner-catalog-preview" aria-label="3D-предпросмотр блока">
        {!choice ? <Text size="sm" className="empty-state" role="alert">Укажите размеры в диапазоне шаблона.</Text> :
          preview && previewPath(preview, 'scene') === wantedScene ?
            <CatalogPreview key={wantedScene} choice={preview} dark={dark} onExpired={onExpired} /> :
            <Stack className="empty-state" role="status"><Loader size="sm" /><Text size="sm">Обновляем 3D…</Text></Stack>}
      </div>
      <Group className="planner-catalog-actions" gap="xs" justify="flex-end">
        <Button variant="default" type="button" disabled={!choice || !canAdd}
          leftSection={<Plus size={16} aria-hidden="true" />} onClick={() => { if (choice && canAdd) onAdd(choice); }}>
          Добавить в помещение
        </Button>
        <PlannerPlacementButton primary disabled={!choice || !canAdd} onArm={dragging => choice && onPlace(choice, dragging)}
          onCancel={onCancelPlacement}>
          <Move size={16} />Разместить на холсте
        </PlannerPlacementButton>
      </Group>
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
  return <Paper component="aside" className="planner-floating planner-catalog-panel planner-searchable-catalog scrollable"
    role="dialog" aria-labelledby={title}
    onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}>
    <Group className="dialog-heading" justify="space-between" gap="xs" wrap="nowrap">
      <Title order={2} size="h4" id={title}>Каталог блоков</Title>
      <ActionIcon variant="default" size={36} type="button" onClick={onClose} aria-label="Закрыть"><X size={19} aria-hidden="true" /></ActionIcon>
    </Group>
    <SimpleGrid cols={2} spacing={5} className="planner-catalog-modes" role="group" aria-label="Разделы каталога">
      <Button type="button" variant={isInterior ? 'default' : 'filled'} aria-pressed={!isInterior}
        onClick={() => setMode('parametric')}>Параметрические</Button>
      <Button type="button" variant={isInterior ? 'filled' : 'default'} aria-pressed={isInterior}
        onClick={() => setMode('interior')}>Для интерьера</Button>
    </SimpleGrid>
    {failure ? <CatalogError message={failure} onRetry={isInterior ? () => interior.refresh() : onRetry} /> :
      !data ? <Stack className="empty-state" role="status"><Loader size="sm" /><Text size="sm">Загружаем каталог…</Text></Stack> :
      !data.length ? <Text size="sm" className="empty-state">Каталог пока пуст.</Text> : <>
        <CatalogSearch key={mode} value={filters[mode]} groups={matches.groups} total={matches.total} invalidAxes={matches.invalidAxes}
          onChange={value => setFilters(previous => ({ ...previous, [mode]: value }))} />
        {matches.items.length === 0 ? <Text size="sm" className="empty-state" role="status">По этим фильтрам ничего не найдено.</Text> :
          isInterior ? <PlannerInteriorBrowser items={matchingInterior.items} dark={dark} canAdd={canAddInterior}
            onPlace={onPlaceInterior} onCancelPlacement={onCancelPlacement} onExpired={onExpired} /> :
            <CatalogWorkspace templates={matchingTemplates.items} filters={filters.parametric} initial={initial} dark={dark} canAdd={canAdd}
              onChoice={onChoice} onAdd={onAdd} onPlace={onPlace} onCancelPlacement={onCancelPlacement} onExpired={onExpired} />}
      </>}
  </Paper>;
}
