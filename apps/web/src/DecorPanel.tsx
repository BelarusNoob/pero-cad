import { LoaderCircle, Search, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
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

export function DecorPanel({ part, material, materials, pending, targetDecor, projectId, baseRevisionId,
  onPick, onDiscard, onSubmitted }: {
  part: Part;
  material?: SceneMaterial;
  materials: SceneMaterial[];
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

  // Декоры, уже использованные в редакции: у SceneMaterial.image совпадает с id декора,
  // превью строится по тому же адресу, что выдаёт каталог.
  const used = useMemo(() => {
    const captions = new Map(items.map(item => [item.id, item]));
    const found: { image: string; item?: DecorItem }[] = [];
    const seen = new Set<string>();
    for (const item of materials) {
      const image = item.texture?.image;
      if (!image?.startsWith('facade-') || seen.has(image)) continue;
      seen.add(image);
      found.push({ image, item: captions.get(image) });
    }
    return found;
  }, [materials, items]);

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

  return <aside className="decor-panel" role="dialog" aria-label="Материалы фасадов">
    <header className="decor-panel-header">
      <h3>Материалы фасадов</h3>
      <button className="icon-button" type="button" title="Закрыть панель" aria-label="Закрыть панель" onClick={onDiscard}><X size={17} /></button>
    </header>
    <p className="decor-panel-part" title={part.name}>{part.name.split(' · ').at(-1)}</p>
    <div className="decor-tabs" role="group" aria-label="Категории декоров">
      {decorTabs.map(item => <button key={item.id} type="button" aria-pressed={item.id === tab} onClick={() => setTab(item.id)}>{item.label}</button>)}
    </div>
    <div className="decor-filters">
      <label className="search-box decor-search">
        <Search size={14} />
        <input value={query} onChange={event => setQuery(event.target.value)} placeholder="Код или название"
          aria-label="Поиск по коду или названию" maxLength={80} />
      </label>
      <select className="decor-brand" value={brand} aria-label="Производитель" onChange={event => setBrand(event.target.value)}>
        <option value="">Все производители</option>
        {brands.map(name => <option key={name} value={name}>{name}</option>)}
      </select>
    </div>
    {used.length > 0 && <div className="decor-used">
      <h4>Уже в этой модели</h4>
      <div className="decor-grid decor-grid-used">
        {used.map(entry => <div className="decor-tile decor-tile-static" key={entry.image} title={entry.item?.name ?? entry.image}>
          <span className="decor-thumb"><img src={entry.item?.thumbUrl ?? `/api/web/decors/${entry.image}/thumb`}
            alt={entry.item?.name ?? entry.image} loading="lazy" decoding="async" onError={event => { event.currentTarget.hidden = true; }} /></span>
          <span className="decor-tile-name">{entry.item?.name ?? entry.image.replace(/^facade-/, '')}</span>
          {entry.item && <span className="decor-tile-meta">{entry.item.brand} · {entry.item.code}</span>}
        </div>)}
      </div>
    </div>}
    <div className="decor-grid scrollable">
      {loading && <div className="decor-state" role="status"><LoaderCircle size={15} className="spin" />Загружаем декоры…</div>}
      {!loading && loadError && <div className="decor-state" role="alert">{loadError}</div>}
      {!loading && !loadError && !items.length && <div className="decor-state">Ничего не найдено. Измените фильтры.</div>}
      {!loading && items.map(item => <button className="decor-tile" type="button" key={item.id} disabled={submitting}
        aria-pressed={targetDecor?.id === item.id || undefined} onClick={() => onPick(item)}>
        <span className="decor-thumb"><img src={item.thumbUrl} alt={item.name} loading="lazy" decoding="async"
          onError={event => { event.currentTarget.hidden = true; }} /></span>
        <span className="decor-tile-name">{item.name}</span>
        <span className="decor-tile-meta">{item.brand} · {item.code}</span>
      </button>)}
      {!loading && !loadError && items.length < total && <button className="button small secondary decor-more" type="button"
        disabled={loadingMore} onClick={showMore}>{loadingMore ? <LoaderCircle size={14} className="spin" /> : null}Показать ещё</button>}
    </div>
    <footer className="decor-panel-footer">
      <p className="decor-diff">
        <span>Было: {material?.name ?? 'без текстуры'}</span>
        {targetDecor && <span>Стало: {targetDecor.name} <small>{targetDecor.brand} · {targetDecor.code}</small></span>}
      </p>
      {submitError && <p className="decor-panel-error" role="alert">{submitError}</p>}
      <div className="decor-panel-actions">
        <button className="button small secondary" type="button" disabled={submitting} onClick={onDiscard}>Отменить</button>
        <button className="button small primary" type="button" disabled={submitting || pending.size === 0 || !projectId} onClick={() => { void submit(); }}>
          {submitting ? <LoaderCircle size={14} className="spin" /> : null}Готово</button>
      </div>
    </footer>
  </aside>;
}
