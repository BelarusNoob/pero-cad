import { Alert, Button, Group, NativeSelect, NumberInput, Paper, Stack, Text, Title } from '@mantine/core';
import { Move, X } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import { validateCuttingPlan } from '../../../packages/web-model/src/cutting-layout.js';
import type { CuttingPart, CuttingPlacement, CuttingPlan, CuttingPlanSheet, CuttingRectangle, CuttingSettings,
  CuttingSource, CuttingStock } from '../../../packages/web-model/src/cutting-types.js';
import { cuttingNumber, cuttingNumberProps } from './CuttingSetup';
import { quantity } from './format';

type StockCopy = { stock: CuttingStock; copy: number; key: string; label: string };
type Position = { xMm: number; yMm: number };
type PlacedBlank = CuttingPlanSheet['placements'][number];

const sheetKey = (stockId: string, copy: number) => JSON.stringify([stockId, copy]);
const coordinate = (value: number) => Math.round(value * 1_000_000) / 1_000_000;
const blankSize = ({ widthMm, heightMm }: CuttingRectangle) => `${quantity(widthMm)} × ${quantity(heightMm)} мм`;
const partName = (part: CuttingPart) => `№ ${part.number} · ${part.name}`;

export function cuttingPlacements(plan: CuttingPlan): CuttingPlacement[] {
  return plan.sheets.flatMap(sheet => sheet.placements.map(({ partId, stockId, copy, xMm, yMm, rotation }) =>
    ({ partId, stockId, copy, xMm, yMm, rotation })));
}

function availableSheets(settings: CuttingSettings) {
  return settings.stock.flatMap(stock => Array.from({ length: stock.quantity }, (_, index): StockCopy => {
    const copy = index + 1;
    const label = stock.label + (stock.quantity === 1 ? '' : ` · ${copy} из ${stock.quantity}`);
    return { stock, copy, key: sheetKey(stock.id, copy), label };
  }));
}

function emptySheet({ stock, copy }: StockCopy, settings: CuttingSettings): CuttingPlanSheet {
  const trim = stock.trimMm ?? settings.trimMm;
  return { stockId: stock.id, copy, usable: {
    xMm: trim, yMm: trim, widthMm: stock.widthMm - 2 * trim, heightMm: stock.heightMm - 2 * trim,
  }, placements: [], offcuts: [], offcutsConfirmed: true };
}

function DrawingRect({ rectangle, className }: { rectangle: CuttingRectangle; className: string }) {
  return <rect x={rectangle.xMm} y={rectangle.yMm} width={rectangle.widthMm} height={rectangle.heightMm}
    className={className} vectorEffect="non-scaling-stroke" />;
}

function CuttingMap({ stock, sheet, parts, selected, editable, onSelect, onMove }: {
  stock: CuttingStock;
  sheet: CuttingPlanSheet;
  parts: ReadonlyMap<string, CuttingPart>;
  selected?: string;
  editable: boolean;
  onSelect: (partId: string) => void;
  onMove: (placement: CuttingPlacement) => void;
}) {
  const canvas = useRef<SVGSVGElement>(null);
  const drag = useRef<{ pointerId: number; clientX: number; clientY: number; start: Position; blank: PlacedBlank; moved: boolean }>(undefined);
  const [offset, setOffset] = useState<{ partId: string; point: Position }>();
  const maxSide = Math.max(stock.widthMm, stock.heightMm);
  const fontSize = maxSide * .028;

  function point(event: PointerEvent<SVGGElement>): Position | undefined {
    const matrix = canvas.current?.getScreenCTM();
    if (!matrix) return;
    const local = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    if (Number.isFinite(local.x) && Number.isFinite(local.y)) return { xMm: local.x, yMm: local.y };
  }

  function startMove(event: PointerEvent<SVGGElement>, blank: PlacedBlank) {
    if (event.button !== 0 || !event.isPrimary) return;
    onSelect(blank.partId);
    if (!editable) return;
    const start = point(event);
    if (!start) return;
    drag.current = { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY, start, blank, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function move(event: PointerEvent<SVGGElement>, finished: boolean) {
    const active = drag.current;
    if (!active || active.pointerId !== event.pointerId) return;
    active.moved ||= Math.hypot(event.clientX - active.clientX, event.clientY - active.clientY) >= 4;
    const at = point(event);
    if (active.moved && at) {
      const { blank, start } = active;
      const { usable } = sheet;
      const xMm = coordinate(Math.min(usable.xMm + usable.widthMm - blank.widthMm, Math.max(usable.xMm, blank.xMm + at.xMm - start.xMm)));
      const yMm = coordinate(Math.min(usable.yMm + usable.heightMm - blank.heightMm, Math.max(usable.yMm, blank.yMm + at.yMm - start.yMm)));
      if (finished) onMove({ partId: blank.partId, stockId: blank.stockId, copy: blank.copy, rotation: blank.rotation, xMm, yMm });
      else setOffset({ partId: blank.partId, point: { xMm, yMm } });
    }
    if (finished) cancelMove(event);
  }

  function cancelMove(event: PointerEvent<SVGGElement>) {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = undefined;
    setOffset(undefined);
  }

  function choose(event: KeyboardEvent<SVGGElement>, partId: string) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    onSelect(partId);
  }

  return <svg ref={canvas} role="group" aria-label="Карта раскроя" className="cutting-map"
    viewBox={`0 0 ${stock.widthMm} ${stock.heightMm}`}>
    <DrawingRect rectangle={{ xMm: 0, yMm: 0, widthMm: stock.widthMm, heightMm: stock.heightMm }} className="cutting-map-stock" />
    <DrawingRect rectangle={sheet.usable} className="cutting-map-usable" />
    {sheet.offcuts.map(offcut => <DrawingRect key={`${offcut.xMm},${offcut.yMm}`} rectangle={offcut} className="cutting-map-offcut" />)}
    {sheet.placements.map(blank => {
      const part = parts.get(blank.partId);
      if (!part) return null;
      const position = offset?.partId === blank.partId ? offset.point : blank;
      const isSelected = selected === blank.partId;
      return <g key={blank.partId} role="button" tabIndex={isSelected ? 0 : -1} aria-pressed={isSelected}
        aria-label={`Заготовка ${partName(part)}`} className="cutting-map-blank" data-selected={isSelected || undefined}
        data-draggable={editable || undefined} onPointerDown={event => startMove(event, blank)}
        onPointerMove={event => move(event, false)} onPointerUp={event => move(event, true)}
        onPointerCancel={cancelMove} onLostPointerCapture={cancelMove} onKeyDown={event => choose(event, blank.partId)}>
        <title>{`${partName(part)} · ${blankSize(blank)}`}</title>
        <DrawingRect rectangle={{ ...blank, xMm: position.xMm, yMm: position.yMm }} className="cutting-map-piece" />
        {blank.heightMm >= fontSize * 1.6 && blank.widthMm >= fontSize * (part.number.length * .62 + 1) &&
          <text x={position.xMm + blank.widthMm / 2} y={position.yMm + blank.heightMm / 2}
            fontSize={fontSize} dominantBaseline="central" textAnchor="middle">{part.number}</text>}
      </g>;
    })}
  </svg>;
}

function PlacementEditor({ part, placement, sheets, selectedSheet, trim, editable, onApply, onRemove, onError }: {
  part: CuttingPart;
  placement?: PlacedBlank;
  sheets: StockCopy[];
  selectedSheet: StockCopy;
  trim: number;
  editable: boolean;
  onApply: (next: CuttingPlacement) => void;
  onRemove: () => void;
  onError: (message: string) => void;
}) {
  const initialSheet = placement ? sheetKey(placement.stockId, placement.copy) : selectedSheet.key;
  const [pickedSheet, setPickedSheet] = useState(initialSheet);
  const [xMm, setX] = useState<number | string>(placement?.xMm ?? selectedSheet.stock.trimMm ?? trim);
  const [yMm, setY] = useState<number | string>(placement?.yMm ?? selectedSheet.stock.trimMm ?? trim);
  const [rotation, setRotation] = useState<0 | 90>(placement?.rotation ?? 0);
  const proposed = sheets.find(item => item.key === pickedSheet);
  const suitable = sheets.filter(({ stock }) => stock.materialId === part.materialId && stock.thicknessMm === part.thicknessMm);
  const canPlace = editable && suitable.length > 0;

  useLayoutEffect(() => {
    setPickedSheet(initialSheet);
    setX(placement?.xMm ?? selectedSheet.stock.trimMm ?? trim);
    setY(placement?.yMm ?? selectedSheet.stock.trimMm ?? trim);
    setRotation(placement?.rotation ?? 0);
  }, [initialSheet, placement?.xMm, placement?.yMm, placement?.rotation, selectedSheet.stock.trimMm, trim]);

  function apply() {
    if (!proposed) return;
    try {
      onApply({ partId: part.partId, stockId: proposed.stock.id, copy: proposed.copy, rotation,
        xMm: cuttingNumber(xMm, 'Сместить по X'), yMm: cuttingNumber(yMm, 'Сместить по Y') });
    } catch (failure) {
      if (failure instanceof Error) onError(failure.message);
    }
  }

  return <Stack gap="xs">
    <Text size="sm">Размер детали {quantity(part.widthMm)} × {quantity(part.heightMm)} × {quantity(part.thicknessMm)} мм</Text>
    {part.blankOnly && <Text size="sm" className="muted">Фигурная деталь · габаритная заготовка</Text>}
    {!!placement && <Text size="sm">Размер заготовки {blankSize(placement)}</Text>}
    <NativeSelect label="Лист для размещения" value={suitable.some(item => item.key === pickedSheet) ? pickedSheet : ''}
      data={[{ value: '', label: suitable.length ? 'Выберите лист' : 'Нет подходящего листа', disabled: true },
        ...suitable.map(item => ({ value: item.key, label: item.label }))]} disabled={!canPlace}
      onChange={event => {
        const key = event.currentTarget.value;
        const stock = suitable.find(item => item.key === key)?.stock;
        setPickedSheet(key);
        if (stock) { setX(stock.trimMm ?? trim); setY(stock.trimMm ?? trim); }
      }} />
    <div className="cutting-input-grid cutting-position-inputs">
      <NumberInput {...cuttingNumberProps} label="Сместить по X, мм" value={xMm} onChange={setX} disabled={!canPlace} />
      <NumberInput {...cuttingNumberProps} label="Сместить по Y, мм" value={yMm} onChange={setY} disabled={!canPlace} />
      <NativeSelect label="Поворот детали" value={String(rotation)} disabled={!canPlace}
        data={[{ value: '0', label: '0°' }, { value: '90', label: '90°' }]}
        onChange={event => setRotation(event.currentTarget.value === '90' ? 90 : 0)} />
    </div>
    <Group gap="xs">
      <Button type="button" variant="default" leftSection={<Move size={16} aria-hidden="true" />}
        onClick={apply} disabled={!editable || !suitable.some(item => item.key === pickedSheet)}>Применить положение</Button>
      {placement && <Button type="button" variant="subtle" leftSection={<X size={16} aria-hidden="true" />}
        onClick={onRemove} disabled={!editable}>Снять с листа</Button>}
    </Group>
  </Stack>;
}

export function CuttingLayout({ source, settings, plan, editable, onChange, onError }: {
  source: CuttingSource;
  settings: CuttingSettings;
  plan: CuttingPlan;
  editable: boolean;
  onChange: (next: CuttingPlan) => void;
  onError: (message: string) => void;
}) {
  const mapTitle = useId();
  const partSelect = useRef<HTMLSelectElement>(null);
  const [pickedSheetKey, setPickedSheetKey] = useState<string>();
  const [pickedPartId, setPickedPartId] = useState<string>();
  const copies = availableSheets(settings);
  const firstSheet = plan.sheets[0];
  const active = copies.find(item => item.key === (pickedSheetKey ?? (firstSheet && sheetKey(firstSheet.stockId, firstSheet.copy)))) ?? copies[0];
  if (!active) return <Alert color="gray" role="status">Добавьте лист или остаток в настройках раскроя.</Alert>;
  const sheet = plan.sheets.find(item => item.stockId === active.stock.id && item.copy === active.copy) ?? emptySheet(active, settings);
  const parts = new Map(source.parts.map(part => [part.partId, part]));
  const unplaced = new Set(plan.unplacedPartIds);
  const visible = [...sheet.placements.map(item => item.partId), ...plan.unplacedPartIds];
  const partId = pickedPartId && visible.includes(pickedPartId) ? pickedPartId : visible[0];
  const part = partId === undefined ? undefined : parts.get(partId);
  const placement = sheet.placements.find(item => item.partId === partId);
  const manualKey = JSON.stringify([active.key, partId]);

  function update(partId: string, next?: CuttingPlacement, manual = false) {
    if (!editable) return;
    const remaining = cuttingPlacements(plan).filter(item => item.partId !== partId);
    try {
      const changed = validateCuttingPlan(source, settings, next ? [...remaining, next] : remaining);
      const focused = manual ? document.activeElement : null;
      if (next) setPickedSheetKey(sheetKey(next.stockId, next.copy));
      setPickedPartId(partId);
      onChange(changed);
      if (focused) window.requestAnimationFrame(() => {
        if (!focused.isConnected && document.activeElement === document.body) partSelect.current?.focus({ preventScroll: true });
      });
    } catch (failure) {
      onError(failure instanceof Error ? failure.message : 'Не удалось изменить раскрой.');
    }
  }

  return <Stack gap="md">
    <div className="cutting-map-controls">
      <NativeSelect label="Лист карты" value={active.key} data={copies.map(item => ({ value: item.key, label: item.label }))}
        onChange={event => { setPickedSheetKey(event.currentTarget.value); setPickedPartId(undefined); }} />
      <Text size="sm" className="muted">{quantity(active.stock.widthMm)} × {quantity(active.stock.heightMm)} × {quantity(active.stock.thicknessMm)} мм
        {active.stock.grain !== 'none' && ` · текстура вдоль ${active.stock.grain.toUpperCase()}`}</Text>
    </div>
    <div className="cutting-work-area">
      <section className="cutting-map-panel" aria-labelledby={mapTitle}>
        <Title id={mapTitle} order={3} size="h5">Карта раскроя</Title>
        <CuttingMap stock={active.stock} sheet={sheet} parts={parts} selected={partId} editable={editable}
          onSelect={setPickedPartId} onMove={next => update(next.partId, next)} />
        <Text size="xs" className="muted">X вправо, Y вниз от верхнего левого края</Text>
        {!!sheet.placements.length && <>
          {!sheet.offcutsConfirmed && <Alert color="yellow" role="status">Остатки не подтверждены</Alert>}
          {sheet.offcutsConfirmed && !!sheet.offcuts.length && <div>
            <Text size="sm" fw={650}>Остатки листа</Text>
            <ul className="cutting-notes-list">
              {sheet.offcuts.map(offcut => <li key={`${offcut.xMm},${offcut.yMm}`}>{blankSize(offcut)}</li>)}
            </ul>
          </div>}
          {sheet.offcutsConfirmed && !sheet.offcuts.length && <Text size="sm">Пригодных остатков нет</Text>}
        </>}
      </section>
      <Paper component="section" withBorder p="sm" className="cutting-work-panel" aria-label="Ручное размещение">
        <Title order={3} size="h5">Ручное размещение</Title>
        {part && <>
          <NativeSelect ref={partSelect} label="Деталь для размещения" value={partId} data={visible.flatMap(id => {
            const candidate = parts.get(id);
            return candidate ? [{ value: id, label: partName(candidate) + (unplaced.has(id) ? ' · вне листа' : '') }] : [];
          })} onChange={event => setPickedPartId(event.currentTarget.value)} />
          <PlacementEditor key={manualKey} part={part} placement={placement} sheets={copies} selectedSheet={active}
            trim={settings.trimMm} editable={editable} onApply={next => update(part.partId, next, true)}
            onRemove={() => update(part.partId, undefined, true)} onError={onError} />
        </>}
        {!part && <Text size="sm">На этом листе ещё нет деталей.</Text>}
      </Paper>
    </div>
    {!!plan.unplacedPartIds.length && <Alert color="yellow" role="status" title={`Не размещено · ${quantity(plan.unplacedPartIds.length)}`}
      styles={{ title: { color: 'var(--mantine-color-text)' } }}>
      <ul className="cutting-notes-list">
        {plan.unplacedPartIds.map(id => {
          const entry = parts.get(id);
          return entry && <li key={id}>{partName(entry)}</li>;
        })}
      </ul>
    </Alert>}
  </Stack>;
}
