import { ActionIcon, Alert, Button, Group, Loader, NativeSelect, Paper, Stack, Text, TextInput, UnstyledButton } from '@mantine/core';
import { Search, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, errorText } from './api';
import { ownerCatalogImage, ownerDecors } from './decor-assets';
import { reviewDecorImage, reviewDecors, reviewDenied } from './review-api';
import type { ReviewPublication } from './review-api';
import { useDecorImages } from './use-decor-images';
import type { DecorItem, Part } from './types';

const pageLimit = 18;
const categories = [
  { id: '', label: 'Все' },
  { id: 'wood', label: 'Дерево' },
  { id: 'plain', label: 'Однотонные' },
  { id: 'stone,concrete_metal', label: 'Камень и бетон' },
  { id: 'other', label: 'Другие' },
] as const;

export function ReviewDecorPanel({ publication, part, selected, editing, applying, saved, saveError, saveEnabled, notice,
  onPick, onSave, onRetryPreview, onClose, focusAfterClose, onDenied }: {
  publication?: ReviewPublication;
  part: Part;
  selected?: string;
  editing: boolean;
  applying: boolean;
  saved?: boolean;
  saveError?: string;
  saveEnabled?: boolean;
  notice?: string;
  onPick: (decorId: string | null) => void;
  onSave?: () => void;
  onRetryPreview?: () => void;
  onClose: () => void;
  focusAfterClose?: () => HTMLElement | null;
  onDenied: (error: ApiError) => void;
}) {
  const panel = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [category, setCategory] = useState('');
  const [brand, setBrand] = useState('');
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [epoch, setEpoch] = useState(0);
  const [list, setList] = useState<DecorItem[]>([]);
  const [brands, setBrands] = useState<string[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const readThumb = useCallback(async (decorId: string, signal: AbortSignal) => {
    if (publication === undefined) return ownerCatalogImage(decorId, 'thumb', signal);
    const image = await reviewDecorImage(publication, decorId, 'thumb', signal);
    publication.signal.throwIfAborted();
    return image;
  }, [publication]);
  const { images } = useDecorImages(readThumb, list.map(item => item.id));

  useEffect(() => {
    closeButton.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const search = input.trim();
    if (search === query) return;
    const timer = window.setTimeout(() => {
      setQuery(search);
      setOffset(0);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [input, query]);

  useEffect(() => {
    const abort = new AbortController();
    const current = () => !abort.signal.aborted && !publication?.signal.aborted;
    const filters = new URLSearchParams({ offset: String(offset), limit: String(pageLimit) });
    if (category) filters.set('category', category);
    if (brand) filters.set('brand', brand);
    if (query) filters.set('q', query);
    setLoading(true);
    setError('');
    if (!offset) setList([]);
    const page = publication === undefined ? ownerDecors(filters, abort.signal) : reviewDecors(publication, filters, abort.signal);
    void page.then(result => {
      if (!current()) return;
      setList(previous => {
        if (!offset) return result.items;
        const seen = new Set(previous.map(item => item.id));
        return [...previous, ...result.items.filter(item => !seen.has(item.id))];
      });
      setBrands(result.brands);
      setTotal(result.total);
    }).catch(failure => {
      if (!current()) return;
      if (failure instanceof ApiError && (publication === undefined ? failure.status === 401 : reviewDenied(failure))) onDenied(failure);
      else setError(errorText(failure));
    }).finally(() => {
      if (current()) setLoading(false);
    });
    return () => abort.abort();
  }, [publication, category, brand, query, offset, epoch, onDenied]);

  function close() {
    const surface = panel.current;
    onClose();
    if (!surface || !focusAfterClose) return;
    const doc = surface.ownerDocument;
    doc.defaultView?.requestAnimationFrame(() => {
      if (surface.isConnected || (doc.activeElement !== doc.body && doc.activeElement !== doc.documentElement)) return;
      const target = focusAfterClose();
      if (target?.isConnected && !target.closest('[inert], [aria-hidden="true"]') && target.getClientRects().length) {
        target.focus({ preventScroll: true });
      }
    });
  }

  const catalogBrands = brand && !brands.includes(brand) ? [brand, ...brands] : brands;
  return <Paper component="aside" ref={panel} className="decor-panel review-decor-panel" withBorder radius="md" shadow="md" p="xs"
    role="dialog" aria-label="Декор детали"
    onKeyDown={event => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        close();
      }
    }}>
    <Group component="header" justify="space-between" wrap="nowrap" gap="xs">
      <Text component="h3" size="sm" fw={650}>Декор детали</Text>
      <ActionIcon ref={closeButton} variant="default" size={36} type="button" aria-label="Закрыть панель"
        disabled={applying && !!onSave} onClick={close}><X size={17} aria-hidden="true" /></ActionIcon>
    </Group>
    <Text size="xs" c="dimmed" truncate title={part.name}>{part.name}</Text>
    <Group gap={4} role="group" aria-label="Категории декоров">
      {categories.map(item => <Button key={item.id} type="button" size="compact-sm"
        variant={category === item.id ? 'filled' : 'default'} aria-pressed={category === item.id}
        onClick={() => { setCategory(item.id); setOffset(0); }}>{item.label}</Button>)}
    </Group>
    <Group className="decor-filters" gap="xs">
      <TextInput className="decor-search" type="search" aria-label="Поиск по коду или названию" placeholder="Код или название"
        leftSection={<Search size={15} aria-hidden="true" />} value={input} onChange={event => setInput(event.currentTarget.value)} maxLength={80} />
      <NativeSelect className="decor-brand" value={brand} aria-label="Производитель"
        data={[{ value: '', label: 'Все производители' }, ...catalogBrands]}
        onChange={event => { setBrand(event.currentTarget.value); setOffset(0); }} />
    </Group>
    <div className="decor-grid scrollable" aria-busy={loading}>
      {list.map(item => {
        const image = images.get(item.id)?.url;
        return <UnstyledButton className="decor-tile" type="button" key={item.id} aria-pressed={selected === item.id}
          disabled={!editing || applying || loading && !offset} onClick={() => { if (selected !== item.id) onPick(item.id); }}>
          <span className="decor-thumb">{image && <img src={image} alt="" decoding="async" />}</span>
          <span className="decor-tile-name">{item.name}</span>
          <span className="decor-tile-meta">{item.brand} · {item.code}</span>
        </UnstyledButton>;
      })}
      {loading && <Group className="decor-state" gap="xs" role="status">
        <Loader size="xs" /><Text size="sm" c="dimmed">Загружаем декоры…</Text>
      </Group>}
      {error && <Alert className="decor-state" color="red" role="alert">
        <Stack align="start" gap="xs">
          <Text size="sm">{error}</Text>
          <Button variant="default" type="button" onClick={() => setEpoch(value => value + 1)}>Обновить</Button>
        </Stack>
      </Alert>}
      {!loading && !error && !list.length && <Text className="decor-state" size="sm" c="dimmed">Декоры не найдены.</Text>}
      {!loading && !error && list.length < total && <Button variant="default" className="decor-state" type="button"
        onClick={() => setOffset(list.length)}>Показать ещё</Button>}
    </div>
    <Stack component="footer" className="decor-panel-footer" gap="xs">
      {saveError && <Alert color="red" role="alert">{saveError}</Alert>}
      {notice && <Text size="sm" c="dimmed" role="status">{notice}</Text>}
      {applying && <Text size="sm" c="dimmed" role="status">{onSave ? 'Сохраняем декоры…' : 'Сохраняем декор…'}</Text>}
      {saved && <Text size="sm" c="dimmed" role="status">{selected ? 'Декор сохранён.' : 'Исходный материал восстановлен.'}</Text>}
      <Group gap="xs" justify="flex-end">
        <Button type="button" variant="default" disabled={!selected || !editing || applying}
          onClick={() => onPick(null)}>Вернуть исходный материал</Button>
        {onRetryPreview && <Button type="button" variant="default" onClick={onRetryPreview}>Повторить загрузку</Button>}
        {onSave && <Button type="button" loading={applying} disabled={!saveEnabled || applying || !editing}
          onClick={onSave}>Сохранить декоры</Button>}
      </Group>
    </Stack>
  </Paper>;
}
