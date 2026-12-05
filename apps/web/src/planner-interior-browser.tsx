import { ActionIcon, Alert, Button, Group, Loader, NavLink, Stack, Text } from '@mantine/core';
import { Box, ChevronLeft, ChevronRight, Move } from 'lucide-react';
import { lazy, Suspense, useCallback, useState } from 'react';
import type { InteriorCatalogEntry } from '../../../packages/web-model/src/interior-catalog-types';
import { request } from './api';
import { millimetres } from './format';
import { PlannerPlacementButton } from './PlannerPlacementButton';
import type { Scene } from './types';
import { useCadRead } from './use-cad-read';
import type { SessionExpired } from './use-cad-read';
import { loadModelView } from './Workspace';

const cataloguePath = '/cad/planner/interior-catalog';
const pageSize = 16;
const noPoll = () => false;
const ModelView = lazy(loadModelView);

export async function listPlannerInterior(signal: AbortSignal) {
  return (await request<{ items: InteriorCatalogEntry[] }>(cataloguePath, { signal })).items;
}

function itemPath(item: InteriorCatalogEntry, asset: 'thumb' | 'scene' | 'glb') {
  return `${cataloguePath}/${encodeURIComponent(item.version)}/${encodeURIComponent(item.id)}/${asset}`;
}

const itemKey = (item: InteriorCatalogEntry) => `${item.version}/${item.id}`;

function Thumbnail({ item, small }: { item: InteriorCatalogEntry; small?: boolean }) {
  const [unavailable, setUnavailable] = useState(false);
  if (unavailable) return <Box size={small ? 20 : 32} aria-hidden="true" />;
  return <img src={`/api/web${itemPath(item, 'thumb')}`} alt={small ? '' : `Предпросмотр модели ${item.name}`}
    loading={small ? 'lazy' : 'eager'} decoding="async" onError={() => setUnavailable(true)} />;
}

function publishedUrl(input: string) {
  try {
    const url = new URL(input);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.href;
  } catch { /* Сведения об авторстве всё равно видны. */ }
}

function Credits({ item }: { item: InteriorCatalogEntry }) {
  const license = publishedUrl(item.credit.licenseUrl), source = publishedUrl(item.credit.sourceUrl);
  return <div className="planner-interior-credit" aria-label="Авторство и лицензия">
    <span>Автор {item.credit.author}</span>
    {license ? <a href={license} target="_blank" rel="noreferrer">{item.credit.license}</a> : <span>{item.credit.license}</span>}
    {source && <a href={source} target="_blank" rel="noreferrer">Источник</a>}
  </div>;
}

function InteriorModel({ item, dark, onExpired }: { item: InteriorCatalogEntry; dark: boolean; onExpired: SessionExpired }) {
  const path = itemPath(item, 'scene');
  const load = useCallback((signal: AbortSignal) => request<Scene>(path, { signal }), [path]);
  const preview = useCadRead(load, noPoll, onExpired);
  const loading = <Stack className="empty-state" role="status"><Loader size="sm" /><Text size="sm">Открываем 3D…</Text></Stack>;
  if (preview.error) return <Alert className="planner-catalog-error" color="red" role="alert">
    <Stack gap="xs" align="start">
      <Text size="sm">{preview.error}</Text>
      <Button variant="default" type="button" onClick={() => preview.refresh()}>Повторить</Button>
    </Stack>
  </Alert>;
  if (!preview.data) return loading;
  return <Suspense fallback={loading}>
    <ModelView revision={{ id: path, number: 1, scene: preview.data, glb: { url: `/api/web${itemPath(item, 'glb')}` } }}
      dark={dark} allowLegacyMaterials={false} showOverallDimensions={false} />
  </Suspense>;
}

export function PlannerInteriorBrowser({ items, dark, canAdd, onPlace, onCancelPlacement, onExpired }: {
  items: InteriorCatalogEntry[];
  dark: boolean;
  canAdd: boolean;
  onPlace?: (item: InteriorCatalogEntry, dragging: boolean) => string | undefined;
  onCancelPlacement: (id: string) => void;
  onExpired: SessionExpired;
}) {
  const [cursor, setCursor] = useState<{ items: InteriorCatalogEntry[]; page: number }>();
  const [selected, setSelected] = useState<string>();
  const [showModel, setShowModel] = useState<string>();
  const pages = Math.ceil(items.length / pageSize);
  const page = cursor?.items === items ? cursor.page : 0;
  const visible = items.slice(page * pageSize, (page + 1) * pageSize);
  const item = visible.find(item => itemKey(item) === selected) ?? visible[0];
  if (!item) return null;
  const key = itemKey(item);
  const showing = showModel === key;
  const { widthMm, heightMm, depthMm } = item.dimensions;

  function choose(candidate: InteriorCatalogEntry) {
    const next = itemKey(candidate);
    if (next === key) return;
    setSelected(next);
    setShowModel(undefined);
  }

  return <div className="planner-catalog planner-interior-catalog">
    <nav className="planner-catalog-library scrollable" aria-label="Готовые модели каталога">
      <ul className="cad-project-list">
        {visible.map(candidate => {
          const active = itemKey(candidate) === key;
          return <li key={itemKey(candidate)}>
            <NavLink component="button" type="button" className="planner-catalog-template planner-interior-item" aria-label={candidate.name}
              aria-pressed={active} active={active} onClick={() => choose(candidate)}
              leftSection={<span className="planner-interior-thumbnail"><Thumbnail item={candidate} small /></span>}
              label={<Text component="span" size="sm" fw={600} title={candidate.name} lineClamp={2}>{candidate.name}</Text>} />
          </li>;
        })}
      </ul>
      {pages > 1 && <Group className="planner-interior-pages" role="group" aria-label="Страницы каталога" gap="xs" justify="center" wrap="nowrap">
        <ActionIcon type="button" variant="default" size={36} aria-label="Предыдущая страница" disabled={page === 0}
          onClick={() => setCursor({ items, page: page - 1 })}><ChevronLeft size={17} aria-hidden="true" /></ActionIcon>
        <span aria-live="polite">{page + 1} из {pages}</span>
        <ActionIcon type="button" variant="default" size={36} aria-label="Следующая страница" disabled={page + 1 >= pages}
          onClick={() => setCursor({ items, page: page + 1 })}><ChevronRight size={17} aria-hidden="true" /></ActionIcon>
      </Group>}
    </nav>
    <section className="planner-catalog-body" aria-label="Просмотр готовой модели">
      <div className="planner-catalog-heading">
        <h3>{item.name}</h3>
        <p className="muted" aria-label="Ширина, высота и глубина" title="Ширина × высота × глубина">
          {millimetres(widthMm)} × {millimetres(heightMm)} × {millimetres(depthMm)} мм
        </p>
      </div>
      <div className="planner-catalog-preview planner-interior-preview" aria-label="Предпросмотр готовой модели">
        {showing ? <InteriorModel key={key} item={item} dark={dark} onExpired={onExpired} /> :
          <div className="planner-interior-preview-image"><Thumbnail item={item} key={key} /></div>}
      </div>
      <Credits item={item} />
      <Group className="planner-catalog-actions" gap="xs" justify="flex-end">
        <Button type="button" variant="default" leftSection={<Box size={16} aria-hidden="true" />}
          onClick={() => setShowModel(showing ? undefined : key)}>{showing ? 'Показать изображение' : 'Открыть 3D'}</Button>
        <PlannerPlacementButton primary disabled={!canAdd || !onPlace} onArm={dragging => onPlace?.(item, dragging)} onCancel={onCancelPlacement}>
          <Move size={16} />Разместить на холсте
        </PlannerPlacementButton>
      </Group>
    </section>
  </div>;
}
