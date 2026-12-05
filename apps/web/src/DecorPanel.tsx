import { ActionIcon, Alert, Button, Group, Loader, NativeSelect, Paper, Stack, Text, TextInput, UnstyledButton } from '@mantine/core';
import { Search, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { actionKey, api, errorText } from './api';
import type { DecorItem, Part, SceneMaterial } from './types';

const PAGE_LIMIT = 60;
// Вкладки каталога: камень и бетон приходят с сервера двумя категориями.
const decorTabs = [
  { id: 'wood', label: 'Дерево', categories: 'wood' },
  { id: 'plain', label: 'Однотонные', categories: 'plain' },
  { id: 'stone', label: 'Камень и бетон', categories: 'stone,concrete_metal' },
  { id: 'other', label: 'Другие', categories: 'other' },
] as const;
type DecorTab = (typeof decorTabs)[number]['id'];

export function DecorPanel({ part, material, pending, targetDecor, projectId, baseRevisionId,
  onPick, onDiscard, onSubmitted }: {
  part: Part;
  material?: SceneMaterial;
  pending: ReadonlyMap<string, DecorItem>;
  targetDecor?: DecorItem;
  projectId: string;
  baseRevisionId: string;
  onPick: (item: DecorItem) => void;
  onDiscard: () => void;
  onSubmitted: () => void;
}) {
  const [tab, setTab] = useState<DecorTab>('wood');
  const [brand, setBrand] = useState('');
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [items, setItems] = useState<DecorItem[]>([]);
  const [brands, setBrands] = useState<string[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const fetchId = useRef(0);

  // Живой поиск с небольшой задержкой, чтобы не дёргать каталог на каждое нажатие.
  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(query.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const id = ++fetchId.current;
    const abort = new AbortController();
    setLoading(true);
    setLoadingMore(false);
    setLoadError('');
    api.listDecors({ category: decorTabs.find(item => item.id === tab)?.categories, brand: brand || undefined,
      q: search || undefined, offset: 0, limit: PAGE_LIMIT }, abort.signal)
      .then(page => {
        if (id !== fetchId.current || abort.signal.aborted) return;
        setItems(page.items);
        setTotal(page.total);
        if (page.brands.length) setBrands(page.brands);
        setLoadError('');
      })
      .catch(failure => {
        if (id !== fetchId.current || abort.signal.aborted) return;
        setLoadError('Каталог декоров недоступен. Попробуйте ещё раз.');
        console.error('Не удалось загрузить каталог декоров.', failure);
      })
      .finally(() => {
        if (id === fetchId.current && !abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [tab, brand, search]);

  function showMore() {
    if (loadingMore || loading || items.length >= total) return;
    const id = ++fetchId.current;
    setLoadingMore(true);
    api.listDecors({ category: decorTabs.find(item => item.id === tab)?.categories, brand: brand || undefined,
      q: search || undefined, offset: items.length, limit: PAGE_LIMIT })
      .then(page => {
        if (id !== fetchId.current) return;
        setItems(previous => {
          const seen = new Set(previous.map(item => item.id));
          return [...previous, ...page.items.filter(item => !seen.has(item.id))];
        });
        setTotal(page.total);
      })
      .catch(failure => {
        if (id === fetchId.current) console.error('Не удалось догрузить каталог декоров.', failure);
      })
      .finally(() => {
        if (id === fetchId.current) setLoadingMore(false);
      });
  }

  async function submit() {
    if (submitting || pending.size === 0) return;
    setSubmitting(true);
    setSubmitError('');
    // Одному запросу соответствует один декор: группируем выбранные детали по decorId.
    const groups = new Map<string, string[]>();
    for (const [partId, decor] of pending) {
      const group = groups.get(decor.id);
      if (group) group.push(partId);
      else groups.set(decor.id, [partId]);
    }
    try {
      for (const [decorId, partIds] of groups) await api.applyAppearance(projectId, baseRevisionId, partIds, decorId, actionKey());
      onSubmitted();
    } catch (failure) {
      console.error('Не удалось применить декоры фасадов.', failure);
      setSubmitError(errorText(failure));
    } finally {
      setSubmitting(false);
    }
  }

  return <Paper component="aside" className="decor-panel" withBorder radius="md" shadow="md" p="xs"
    role="dialog" aria-label="Материалы фасадов">
    <Group component="header" justify="space-between" wrap="nowrap" gap="xs">
      <Text component="h3" size="sm" fw={650}>Материалы фасадов</Text>
      <ActionIcon variant="default" size={36} type="button" title="Закрыть панель" aria-label="Закрыть панель" onClick={onDiscard}>
        <X size={17} aria-hidden="true" />
      </ActionIcon>
    </Group>
    <Text size="xs" c="dimmed" truncate title={part.name}>{part.name.split(' · ').at(-1)}</Text>
    <Group gap={4} role="group" aria-label="Категории декоров">
      {decorTabs.map(item => <Button key={item.id} type="button" size="compact-sm"
        variant={item.id === tab ? 'filled' : 'default'} aria-pressed={item.id === tab} onClick={() => setTab(item.id)}>{item.label}</Button>)}
    </Group>
    <Group className="decor-filters" gap="xs">
      <TextInput className="decor-search" type="search" aria-label="Поиск по коду или названию" placeholder="Код или название"
        leftSection={<Search size={15} aria-hidden="true" />} value={query} onChange={event => setQuery(event.currentTarget.value)} maxLength={80} />
      <NativeSelect className="decor-brand" value={brand} aria-label="Производитель"
        data={[{ value: '', label: 'Все производители' }, ...brands]} onChange={event => setBrand(event.currentTarget.value)} />
    </Group>
    <div className="decor-grid scrollable" aria-busy={loading || loadingMore}>
      {loading && <Group className="decor-state" gap="xs" role="status">
        <Loader size="xs" /><Text size="sm" c="dimmed">Загружаем декоры…</Text>
      </Group>}
      {!loading && loadError && <Alert className="decor-state" color="red" role="alert">{loadError}</Alert>}
      {!loading && !loadError && !items.length && <Text className="decor-state" size="sm" c="dimmed">Ничего не найдено. Измените фильтры.</Text>}
      {!loading && items.map(item => <UnstyledButton className="decor-tile" type="button" key={item.id} disabled={submitting}
        aria-pressed={targetDecor?.id === item.id || undefined} onClick={() => onPick(item)}>
        <span className="decor-thumb"><img src={item.thumbUrl} alt={item.name} loading="lazy" decoding="async"
          onError={event => { event.currentTarget.hidden = true; }} /></span>
        <span className="decor-tile-name">{item.name}</span>
        <span className="decor-tile-meta">{item.brand} · {item.code}</span>
      </UnstyledButton>)}
      {!loading && !loadError && items.length < total && <Button variant="default" className="decor-state" type="button"
        loading={loadingMore} onClick={showMore}>Показать ещё</Button>}
    </div>
    <Stack component="footer" className="decor-panel-footer" gap="xs">
      <Stack gap={2} className="decor-diff">
        <Text size="xs" c="dimmed">Было: {material?.name ?? 'без текстуры'}</Text>
        {targetDecor && <Text size="xs" c="dimmed">Стало: {targetDecor.name} · {targetDecor.brand} · {targetDecor.code}</Text>}
      </Stack>
      {submitError && <Alert color="red" role="alert">{submitError}</Alert>}
      <Group gap="xs" justify="flex-end">
        <Button type="button" variant="default" disabled={submitting} onClick={onDiscard}>Отменить</Button>
        <Button type="button" loading={submitting} disabled={pending.size === 0 || !projectId} onClick={() => { void submit(); }}>Готово</Button>
      </Group>
    </Stack>
  </Paper>;
}
