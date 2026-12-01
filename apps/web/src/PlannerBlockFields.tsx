import { Sparkles, Trash2 } from 'lucide-react';
import { useId } from 'react';
import { blockDimensionFields, blockRange } from './planner-blocks';
import type { BlockDraft } from './planner-blocks';
import type { PlannerTemplate } from '../../../packages/web-model/src/planner-catalog-types';
import { offsetOrigins, wallNames } from './planner-room-form';
import type { Wall } from './planner-room-form';

export function PlannerBlockFields({ block, template, number, error, selected, disabled, canResize, needsSave, onSelect, onChange, onRemove, onResize }: {
  block: BlockDraft;
  template?: PlannerTemplate;
  number: number;
  error: string;
  selected: boolean;
  disabled: boolean;
  canResize: boolean;
  needsSave: boolean;
  onSelect: () => void;
  onChange: (block: BlockDraft) => void;
  onRemove: () => void;
  onResize?: () => void;
}) {
  const fieldId = useId();
  return <fieldset className="planner-opening-fields planner-block-fields" data-selected={selected}
    id={`block-${block.id}`} disabled={disabled} onFocus={onSelect}>
    <legend>Блок {number}</legend>
    {template && <p className="planner-block-name">{template.name}</p>}
    <label>Стена блока
      <select value={block.wall} onChange={event => onChange({ ...block, wall: event.target.value as Wall })}>
        {(Object.keys(wallNames) as Wall[]).map(wall => <option value={wall} key={wall}>{wallNames[wall]}</option>)}
      </select>
    </label>
    <p className="muted">{offsetOrigins[block.wall]}</p>
    <div className="planner-dimension-fields">
      <label>Отступ блока от угла
        <input type="number" step="any" min={0} required inputMode="decimal" value={block.offsetMm}
          onChange={event => onChange({ ...block, offsetMm: event.target.value })} />
      </label>
      <label>Высота блока от пола
        <input type="number" step="any" min={0} required inputMode="decimal" value={block.elevationMm}
          onChange={event => onChange({ ...block, elevationMm: event.target.value })} />
      </label>
      {blockDimensionFields.map(({ id, label }) => {
        const name = `${fieldId}-${id}`;
        return <div key={id} className="planner-block-dimension">
          <label htmlFor={name}>{label}</label>
          <input id={name} type="number" step="any" inputMode="decimal" required value={block.dimensions[id]}
            min={template?.min[id] ?? 1} max={template?.max[id]} readOnly={!!template && template.min[id] === template.max[id]}
            aria-describedby={template ? name + '-range' : undefined}
            onChange={event => onChange({ ...block, dimensions: { ...block.dimensions, [id]: event.target.value } })} />
          {template && <p className="muted" id={name + '-range'}>{blockRange(template.min[id], template.max[id])}</p>}
        </div>;
      })}
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="cad-actions">
      <button className="button small secondary" type="button" onClick={onRemove}><Trash2 size={15} />Удалить блок</button>
      {onResize && <button className="button small secondary" type="button" disabled={!canResize}
        aria-describedby={needsSave ? fieldId + '-ai-hint' : undefined} onClick={onResize}>
        <Sparkles size={15} />Изменить шкаф с ИИ
      </button>}
    </div>
    {onResize && needsSave && <p className="muted" id={fieldId + '-ai-hint'}>Сохраните планировку, чтобы запросить предложение.</p>}
  </fieldset>;
}
