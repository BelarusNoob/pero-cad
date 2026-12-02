import { LoaderCircle, Search, X } from 'lucide-react';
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
  onPick, onSave, onRetryPreview, onClose, onDenied }: {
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
  onDenied: (error: ApiError) => void;
}) {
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

  return <aside className="decor-panel review-decor-panel" role="dialog" aria-label="Декор детали"
    onKeyDown={event => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    }}>
    <header className="decor-panel-header">
      <h3>Декор детали</h3>
      <button ref={closeButton} className="icon-button" type="button" aria-label="Закрыть панель"
        disabled={applying && !!onSave} onClick={onClose}><X size={17} /></button>
    </header>
    <p className="decor-panel-part" title={part.name}>{part.name}</p>
    <div className="decor-tabs" role="group" aria-label="Категории декоров">
      {categories.map(item => <button key={item.id} type="button" aria-pressed={category === item.id}
        onClick={() => { setCategory(item.id); setOffset(0); }}>{item.label}</button>)}
    </div>
    <div className="decor-filters">
      <label className="search-box decor-search">
        <Search size={14} />
        <input type="search" aria-label="Поиск по коду или названию" placeholder="Код или название"
          value={input} onChange={event => setInput(event.target.value)} maxLength={80} />
      </label>
      <select className="decor-brand" value={brand} aria-label="Производитель"
        onChange={event => { setBrand(event.target.value); setOffset(0); }}>
        <option value="">Все производители</option>
        {brand && !brands.includes(brand) && <option value={brand}>{brand}</option>}
        {brands.map(name => <option key={name}>{name}</option>)}
      </select>
    </div>
    <div className="decor-grid scrollable" aria-busy={loading}>
      {list.map(item => {
        const image = images.get(item.id)?.url;
        return <button className="decor-tile" type="button" key={item.id} aria-pressed={selected === item.id}
          disabled={!editing || applying || loading && !offset} onClick={() => { if (selected !== item.id) onPick(item.id); }}>
          <span className="decor-thumb">{image && <img src={image} alt="" decoding="async" />}</span>
          <span className="decor-tile-name">{item.name}</span>
          <span className="decor-tile-meta">{item.brand} · {item.code}</span>
        </button>;
      })}
      {loading && <div className="decor-state" role="status"><LoaderCircle size={15} className="spin" />Загружаем декоры…</div>}
      {error && <div className="decor-state"><p role="alert">{error}</p>
        <button className="button small secondary" type="button" onClick={() => setEpoch(value => value + 1)}>Обновить</button>
      </div>}
      {!loading && !error && !list.length && <div className="decor-state">Декоры не найдены.</div>}
      {!loading && !error && list.length < total && <button className="button small secondary decor-more" type="button"
        onClick={() => setOffset(list.length)}>Показать ещё</button>}
    </div>
    <footer className="decor-panel-footer">
      {saveError && <p className="decor-panel-error" role="alert">{saveError}</p>}
      {notice && <p className="muted" role="status">{notice}</p>}
      {applying && <p className="muted" role="status">{onSave ? 'Сохраняем декоры…' : 'Сохраняем декор…'}</p>}
      {saved && <p className="muted" role="status">{selected ? 'Декор сохранён.' : 'Исходный материал восстановлен.'}</p>}
      <div className="decor-panel-actions">
        <button className="button small secondary" type="button" disabled={!selected || !editing || applying}
          onClick={() => onPick(null)}>Вернуть исходный материал</button>
        {onRetryPreview && <button className="button small secondary" type="button" onClick={onRetryPreview}>Повторить загрузку</button>}
        {onSave && <button className="button small primary" type="button" disabled={!saveEnabled || applying || !editing}
          onClick={onSave}>Сохранить декоры</button>}
      </div>
    </footer>
  </aside>;
}
