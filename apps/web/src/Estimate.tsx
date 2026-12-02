import { CircleAlert, Layers3, PackageOpen, SlidersHorizontal } from 'lucide-react';
import { useRef, useState } from 'react';
import { actionKey, errorText } from './api';
import { Dialog } from './Dialog';
import { count, fullDate, money, quantity, unitPrice } from './format';
import type { Estimate as Data, EstimateGroup, Revision } from './types';

const groups: { id: EstimateGroup['id']; label: string; empty: string }[] = [
  { id: 'board', label: 'Плита', empty: 'Нет позиций' },
  { id: 'edge', label: 'Кромка и погонаж', empty: 'Нет позиций' },
  { id: 'hardware', label: 'Фурнитура', empty: 'Нет позиций' },
  { id: 'fastener', label: 'Крепёж и петли', empty: 'Схема крепежа отсутствует' },
];

function materialFamily(id: string) {
  if (id.startsWith('reference-')) return id;
  if (id.startsWith('tone-')) return `reference-${id.split('-')[1]}`;
  return undefined;
}

function Statistics({ data }: { data: Data }) {
  return <p className="estimate-statistics">{count(data.partCount, 'деталь', 'детали', 'деталей')} · {quantity(data.boardAreaM2)} м² плиты · {quantity(data.edgeLengthM)} м кромки</p>;
}

export function EstimateView({ revision, editable, pending, onChangeMaterial }: {
  revision?: Revision;
  editable: boolean;
  pending: boolean;
  onChangeMaterial: (from: string, to: string, key: string) => Promise<void>;
}) {
  const [materialsOpen, setMaterialsOpen] = useState(false);
  const estimate = revision?.estimate;
  if (!estimate) return <div className="empty-state"><PackageOpen size={31} /><h2>Смета ещё не рассчитана</h2><p>Она появится вместе с первой редакцией.</p></div>;
  const missing = estimate.groups.reduce((n, group) => n + group.items.filter(item => item.unitPrice === null).length, 0);
  const hasPrices = estimate.complete || estimate.groups.some(group => group.items.some(item => item.amount !== null));
  return <div className="estimate scrollable">
    <div className="estimate-overview">
      <p className="muted">Материалы и фурнитура</p>
      <div className="estimate-sum">
        <div className="estimate-amount">{hasPrices ? money(estimate.total ?? estimate.subtotal, true) : '— BYN'}</div>
        {!estimate.complete && <p className="estimate-notice"><CircleAlert size={15} />{missing > 0 ? `${count(missing, 'позиция', 'позиции', 'позиций')} без цены` : 'Расчёт неполный'}</p>}
        {estimate.priceList && <p className="estimate-item-meta">Прайс {estimate.priceList.version} · {fullDate(estimate.priceList.effectiveFrom)}</p>}
      </div>
      <Statistics data={estimate} />
      <button className="button secondary" type="button" onClick={() => setMaterialsOpen(true)}><SlidersHorizontal size={16} />
        {editable ? 'Выбрать материалы' : 'Материалы проекта'}</button>
    </div>
    <div className="estimate-groups">
      {groups.map(spec => {
        const group = estimate.groups.find(item => item.id === spec.id);
        const items = group?.items ?? [];
        return <section className="estimate-group" key={spec.id} aria-label={spec.label}>
          <div className="estimate-group-heading"><h3>{spec.label}</h3><span>{group?.total != null ? money(group.total) : group?.subtotal && Number(group.subtotal) > 0 ? `${money(group.subtotal)} · неполный` : '—'}</span></div>
          {items.length > 0 ? items.map(item => <div className="estimate-line" key={item.id}>
            <div><div className="estimate-item-name">{item.name}</div>
              <div className="estimate-item-meta">{quantity(item.quantity)} {item.unit} <span aria-hidden="true">{item.unitPrice != null ? '×' : '·'}</span> {item.unitPrice != null ? unitPrice(item.unitPrice) : <span className="price-missing">цена отсутствует</span>}{item.partCount != null ? ` · ${item.partCount} дет.` : ''}</div>
              {item.rate && <div className="estimate-item-meta">{item.rate.sku} · {item.rate.purchaseUnitName ? `${item.rate.purchaseUnitName}, ` : 'Закупка от '}{quantity(Number(item.rate.purchaseUnitSize))} {item.unit} за {unitPrice(item.rate.price)}</div>}
              {item.note && item.note !== 'Цена в опубликованном прайсе отсутствует.' && <div className="estimate-item-meta">{item.note}</div>}
            </div>
            <strong>{item.amount != null ? money(item.amount) : '—'}</strong>
          </div>) : <div className="estimate-line muted">{spec.empty}</div>}
        </section>;
      })}
      <div className="estimate-total"><span>{estimate.complete ? 'Итого' : 'Итого по известным ценам'}</span><strong>{hasPrices ? money(estimate.total ?? estimate.subtotal) : '— BYN'}</strong></div>
    </div>
    {materialsOpen && <MaterialDialog revision={revision} editable={editable} pending={pending}
      onClose={() => setMaterialsOpen(false)} onChange={onChangeMaterial} />}
  </div>;
}

function MaterialDialog({ revision, editable, pending, onClose, onChange }: {
  revision?: Revision;
  editable: boolean;
  pending: boolean;
  onClose: () => void;
  onChange: (from: string, to: string, key: string) => Promise<void>;
}) {
  const options = revision?.estimate?.materialOptions ?? [];
  const materials = revision?.scene?.materials ?? [];
  const [sourceId, setSourceId] = useState(materials[0]?.id ?? '');
  const [targetId, setTargetId] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const key = useRef<string | null>(null);
  const current = materials.find(material => material.id === sourceId);
  const currentBase = current?.baseMaterialId ?? sourceId;
  const alternatives = current ? options.filter(material => {
    const candidateBase = material.baseMaterialId ?? material.id;
    return candidateBase !== currentBase && material.kind === current.kind && material.unit === current.unit && material.stockForm === current.stockForm &&
      materialFamily(candidateBase) === materialFamily(currentBase);
  }) : [];
  async function save() {
    if (!targetId || !current || !editable || saving || pending) return;
    setSaving(true);
    setError('');
    key.current ??= actionKey();
    try {
      await onChange(current.id, targetId, key.current);
      onClose();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSaving(false);
    }
  }
  return <Dialog title="Материалы проекта" onClose={() => { if (!saving) onClose(); }}>
    <div className="material-list">
      {materials.map(material => <div className="material-list-row" key={material.id}><span className="material-swatch" style={{ background: material.color }} />{material.name}</div>)}
      {materials.length === 0 && <p className="muted">В редакции нет материалов плит.</p>}
    </div>
    {editable && materials.length > 0 && <form className="stack-form" onSubmit={event => { event.preventDefault(); void save(); }}>
      <label>Заменить материал<select value={sourceId} disabled={saving} onChange={event => { setSourceId(event.target.value); setTargetId(''); key.current = null; }}>
        {materials.map(material => <option key={material.id} value={material.id}>{material.name}</option>)}
      </select></label>
      <label>Новый материал<select value={targetId} disabled={saving || alternatives.length === 0}
        onChange={event => { setTargetId(event.target.value); key.current = null; }}>
        <option value="">{alternatives.length === 0 ? 'В каталоге нет доступной замены' : 'Выберите из каталога'}</option>
        {alternatives.map(material => <option key={material.id} value={material.id}>{material.name}</option>)}
      </select></label>
      {error && <p role="alert" className="form-error">{error}</p>}
      <button type="submit" className="button primary" disabled={!targetId || saving || pending}><Layers3 size={16} />{saving ? 'Сохраняем…' : 'Применить и пересчитать'}</button>
    </form>}
  </Dialog>;
}
