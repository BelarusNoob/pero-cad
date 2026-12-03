import { Alert, Button, Group, NativeSelect, NumberInput, Paper, Stack, Text, TextInput, Title } from '@mantine/core';
import { Layers2, Plus, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import type { CuttingPart, CuttingSettings, CuttingSource, CuttingStock } from '../../../packages/web-model/src/cutting-types.js';
import { actionKey } from './api';
import { quantity } from './format';

type NumberField = number | string;
type StockFields = Omit<CuttingStock, 'widthMm' | 'heightMm' | 'quantity' | 'trimMm'> & {
  widthMm: NumberField; heightMm: NumberField; quantity: NumberField; trimMm?: NumberField;
};
export type CuttingFields = Omit<CuttingSettings, 'kerfMm' | 'allowanceMm' | 'trimMm' | 'minOffcutMm' | 'stock'> & {
  kerfMm: NumberField; allowanceMm: NumberField; trimMm: NumberField; minOffcutMm: NumberField; stock: StockFields[];
};

export const cuttingNumberProps = {
  min: 0, decimalScale: 6, decimalSeparator: ',', allowedDecimalSeparators: ['.', ','] as string[], clampBehavior: 'none',
} as const;
const stockGrain = [{ value: 'none', label: 'Без направления' }, { value: 'x', label: 'Вдоль ширины (X)' },
  { value: 'y', label: 'Вдоль высоты (Y)' }];
const partGrain = [{ value: 'free', label: 'Свободный поворот' }, { value: 'u', label: 'Вдоль ширины детали (U)' },
  { value: 'v', label: 'Вдоль высоты детали (V)' }];

export function cuttingNumber(value: NumberField, label: string) {
  const parsed = typeof value === 'string' ? Number(value.trim() ? value.replace(',', '.') : NaN) : value;
  if (Number.isFinite(parsed)) return parsed;
  throw new Error(`Укажите числовое значение в поле «${label}».`);
}

export function cuttingSettings(fields: CuttingFields): CuttingSettings {
  return {
    kerfMm: cuttingNumber(fields.kerfMm, 'Пропил'),
    allowanceMm: cuttingNumber(fields.allowanceMm, 'Припуск на сторону'),
    trimMm: cuttingNumber(fields.trimMm, 'Обрезка края'),
    minOffcutMm: cuttingNumber(fields.minOffcutMm, 'Мин. сторона остатка'),
    grainByPart: fields.grainByPart,
    stock: fields.stock.map(row => {
      const label = row.label.trim();
      if (!label) throw new Error('Укажите название листа или остатка.');
      return {
        ...row, label,
        widthMm: cuttingNumber(row.widthMm, `${label} · ширина`),
        heightMm: cuttingNumber(row.heightMm, `${label} · высота`),
        quantity: cuttingNumber(row.quantity, `${label} · количество`),
        trimMm: row.trimMm === undefined || row.trimMm === '' ? undefined : cuttingNumber(row.trimMm, `${label} · обрезка`),
      };
    }),
  };
}

function materialKey(material: Pick<CuttingPart, 'materialId' | 'thicknessMm'>) {
  return JSON.stringify([material.materialId, material.thicknessMm]);
}

export function CuttingSetup({ source, fields, disabled, onChange, onCalculate }: {
  source: CuttingSource;
  fields: CuttingFields;
  disabled: boolean;
  onChange: (next: CuttingFields) => void;
  onCalculate: () => void;
}) {
  const [pickedPartId, setPickedPartId] = useState<string>();
  const addSheet = useRef<HTMLButtonElement>(null);
  const addOffcut = useRef<HTMLButtonElement>(null);
  const pickedPart = source.parts.find(part => part.partId === pickedPartId) ?? source.parts[0];
  const materials = new Map<string, CuttingPart>();
  for (const part of source.parts) if (!materials.has(materialKey(part))) materials.set(materialKey(part), part);
  const materialOptions = [...materials].map(([value, part]) => ({ value, label: `${part.materialName} · ${quantity(part.thicknessMm)} мм` }));

  function updateStock(id: string, patch: Partial<StockFields>) {
    onChange({ ...fields, stock: fields.stock.map(row => row.id === id ? { ...row, ...patch } : row) });
  }

  function addStock(kind: CuttingStock['kind']) {
    const material = materials.values().next().value;
    if (!material) return;
    const title = kind === 'sheet' ? 'Лист' : 'Остаток';
    let number = fields.stock.filter(row => row.kind === kind).length + 1;
    while (fields.stock.some(row => row.label === `${title} ${number}`)) number++;
    onChange({
      ...fields, stock: [...fields.stock, {
        id: actionKey(), label: `${title} ${number}`, kind, materialId: material.materialId, thicknessMm: material.thicknessMm,
        widthMm: kind === 'sheet' ? 2800 : '', heightMm: kind === 'sheet' ? 2070 : '', quantity: 1,
        grain: 'none', trimMm: kind === 'offcut' ? 0 : undefined,
      }],
    });
  }

  return <Stack gap="md" aria-label="Настройки раскроя">
    <div className="cutting-input-grid">
      <NumberInput {...cuttingNumberProps} label="Пропил, мм" value={fields.kerfMm} disabled={disabled}
        onChange={kerfMm => onChange({ ...fields, kerfMm })} />
      <NumberInput {...cuttingNumberProps} label="Припуск на сторону, мм" value={fields.allowanceMm} disabled={disabled}
        onChange={allowanceMm => onChange({ ...fields, allowanceMm })} />
      <NumberInput {...cuttingNumberProps} label="Обрезка края, мм" value={fields.trimMm} disabled={disabled}
        onChange={trimMm => onChange({ ...fields, trimMm })} />
      <NumberInput {...cuttingNumberProps} label="Мин. сторона остатка, мм" value={fields.minOffcutMm} disabled={disabled}
        onChange={minOffcutMm => onChange({ ...fields, minOffcutMm })} />
    </div>
    <section className="cutting-section" aria-labelledby="cutting-stock-title">
      <Group justify="space-between" align="start">
        <Title id="cutting-stock-title" order={3} size="h5">Листы и остатки</Title>
        <Group gap="xs">
          <Button ref={addSheet} type="button" variant="default" leftSection={<Plus size={16} aria-hidden="true" />}
            disabled={disabled} onClick={() => addStock('sheet')}>Добавить лист</Button>
          <Button ref={addOffcut} type="button" variant="default" leftSection={<Layers2 size={16} aria-hidden="true" />}
            disabled={disabled} onClick={() => addStock('offcut')}>Добавить остаток</Button>
        </Group>
      </Group>
      {fields.stock.map(row => <Paper key={row.id} component="fieldset" withBorder p="sm" className="cutting-stock-row">
        <Text component="legend" size="sm" fw={650}>{row.label || (row.kind === 'sheet' ? 'Лист' : 'Остаток')}</Text>
        <div className="cutting-input-grid">
          <TextInput className="cutting-full-field" label="Название" value={row.label} maxLength={120} disabled={disabled}
            onChange={event => updateStock(row.id, { label: event.currentTarget.value })} />
          <NativeSelect className="cutting-full-field" label="Материал и толщина" value={materialKey(row)} data={materialOptions} disabled={disabled}
            onChange={event => {
              const material = materials.get(event.currentTarget.value);
              if (material) updateStock(row.id, { materialId: material.materialId, thicknessMm: material.thicknessMm });
            }} />
          <NumberInput {...cuttingNumberProps} label="Ширина, мм" value={row.widthMm} disabled={disabled}
            onChange={widthMm => updateStock(row.id, { widthMm })} />
          <NumberInput {...cuttingNumberProps} label="Высота, мм" value={row.heightMm} disabled={disabled}
            onChange={heightMm => updateStock(row.id, { heightMm })} />
          <NumberInput {...cuttingNumberProps} label="Количество" value={row.quantity} min={1} max={3000} allowDecimal={false}
            disabled={disabled} onChange={quantity => updateStock(row.id, { quantity })} />
          <NumberInput {...cuttingNumberProps} label="Обрезка этого края, мм" placeholder="Общая настройка" value={row.trimMm ?? ''}
            disabled={disabled} onChange={trimMm => updateStock(row.id, { trimMm })} />
          <NativeSelect className="cutting-full-field" label="Текстура листа или остатка" value={row.grain} data={stockGrain} disabled={disabled}
            onChange={event => updateStock(row.id, { grain: event.currentTarget.value as CuttingStock['grain'] })} />
        </div>
        <Button type="button" variant="subtle" leftSection={<Trash2 size={16} aria-hidden="true" />} mt="xs"
          disabled={disabled} aria-label={`Удалить ${row.label}`} onClick={() => {
            (row.kind === 'sheet' ? addSheet : addOffcut).current?.focus();
            onChange({ ...fields, stock: fields.stock.filter(stock => stock.id !== row.id) });
          }}>Удалить</Button>
      </Paper>)}
    </section>
    {pickedPart && <section className="cutting-section" aria-labelledby="cutting-grain-title">
      <Title id="cutting-grain-title" order={3} size="h5">Направление текстуры деталей</Title>
      <div className="cutting-input-grid">
        <NativeSelect label="Деталь для настройки текстуры" value={pickedPart.partId} disabled={disabled}
          data={source.parts.map(part => ({ value: part.partId, label: `№ ${part.number} · ${part.name}` }))}
          onChange={event => setPickedPartId(event.currentTarget.value)} />
        <NativeSelect label="Текстура заготовки" value={fields.grainByPart[pickedPart.partId] ?? pickedPart.grain ?? 'free'}
          data={partGrain} disabled={disabled} onChange={event => onChange({ ...fields, grainByPart: {
            ...fields.grainByPart, [pickedPart.partId]: event.currentTarget.value as CuttingSettings['grainByPart'][string],
          } })} />
      </div>
    </section>}
    <Group>
      <Button type="button" disabled={disabled || !fields.stock.length} onClick={onCalculate}>Рассчитать раскрой</Button>
    </Group>
  </Stack>;
}

export function CuttingSourceNotes({ source }: { source: CuttingSource }) {
  return <>
    {source.notes.map(note => <Alert key={note} color="yellow" role="status">{note}</Alert>)}
    {!!source.excluded.length && <Alert color="yellow" title="Детали вне раскроя" role="status"
      styles={{ title: { color: 'var(--mantine-color-text)' } }}>
      <ul className="cutting-notes-list">
        {source.excluded.map(part => <li key={part.partId}>
          № {part.number} · {part.name} · {part.reason === 'bent-panel' ? 'гнутая панель' : 'нет подтверждённых размеров заготовки'}
        </li>)}
      </ul>
    </Alert>}
  </>;
}
