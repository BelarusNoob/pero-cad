import { Alert, Button, Fieldset, Group, NativeSelect, Text, TextInput } from '@mantine/core';
import { Sparkles, Trash2 } from 'lucide-react';
import { useId } from 'react';
import { blockDimensionFields, blockRange } from './planner-blocks';
import type { BlockDraft } from './planner-blocks';
import type { PlannerTemplate } from '../../../packages/web-model/src/planner-catalog-types';
import { offsetOrigin } from './planner-room-form';
import type { WallOption } from './planner-room-form';

export function PlannerBlockFields({ block, template, number, error, walls, selected, disabled, canAskAi, onSelect, onChange, onRemove, onAskAi }: {
  block: BlockDraft;
  template?: PlannerTemplate;
  number: number;
  error: string;
  walls: readonly WallOption[];
  selected: boolean;
  disabled: boolean;
  canAskAi: boolean;
  onSelect: () => void;
  onChange: (block: BlockDraft) => void;
  onRemove: () => void;
  onAskAi?: () => void;
}) {
  const fieldId = useId();
  return <Fieldset legend={`Блок ${number}`} className="planner-opening-fields planner-block-fields" data-selected={selected}
    id={`block-${block.id}`} disabled={disabled} onFocus={onSelect}>
    {template && <Text size="sm" fw={650} className="planner-block-name">{template.name}</Text>}
    <NativeSelect label="Стена блока" data={walls.map(wall => ({ value: wall.id, label: wall.label }))}
      value={block.wall} onChange={event => onChange({ ...block, wall: event.currentTarget.value })} />
    <Text size="sm" c="dimmed">{offsetOrigin(block.wall)}</Text>
    <div className="planner-dimension-fields">
      <TextInput label="Отступ блока от угла" type="number" step="any" min={0} required withAsterisk={false} inputMode="decimal"
        value={block.offsetMm} onChange={event => onChange({ ...block, offsetMm: event.currentTarget.value })} />
      <TextInput label="Высота блока от пола" type="number" step="any" min={0} required withAsterisk={false} inputMode="decimal"
        value={block.elevationMm} onChange={event => onChange({ ...block, elevationMm: event.currentTarget.value })} />
      {blockDimensionFields.map(({ id, label }) => {
        const name = `${fieldId}-${id}`;
        return <TextInput key={id} id={name} label={label} type="number" step="any" inputMode="decimal" required withAsterisk={false}
          className="planner-block-dimension" value={block.dimensions[id]} min={template?.min[id] ?? 1} max={template?.max[id]}
          readOnly={!!template && template.min[id] === template.max[id]}
          description={template && blockRange(template.min[id], template.max[id])} descriptionProps={{ id: `${name}-range` }}
          inputWrapperOrder={['label', 'input', 'description']}
          onChange={event => onChange({ ...block, dimensions: { ...block.dimensions, [id]: event.currentTarget.value } })} />;
      })}
    </div>
    {error && <Alert color="red" role="alert">{error}</Alert>}
    <Group gap="xs">
      <Button variant="default" size="sm" type="button" leftSection={<Trash2 size={15} aria-hidden="true" />}
        onClick={onRemove}>Удалить блок</Button>
      {onAskAi && <Button variant="default" size="sm" type="button" disabled={!canAskAi} onClick={onAskAi}
        leftSection={<Sparkles size={15} aria-hidden="true" />}>Открыть ИИ для блока</Button>}
    </Group>
  </Fieldset>;
}
