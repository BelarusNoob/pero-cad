import { Alert, Button, Drawer, Group, Loader, Modal, Paper, Stack, Text, Title } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { useLayoutEffect, useRef, useState } from 'react';
import { unresolvedFastenersNote } from '../../../packages/web-model/src/b3d-fastener-coverage.js';
import type { ProductionSheet, ProductionSheetTotals } from '../../../packages/web-model/src/production-sheet-types.js';
import { ApiError, errorText } from './api';
import { quantity, revisionNumber } from './format';
import { readProductionSheet } from './production-sheet-api';
import type { ProductionSheetTarget } from './production-sheet-api';
import type { SessionExpired } from './use-cad-read';
import './production-sheet.css';

type SheetState = { phase: 'loading' } | { phase: 'ready'; sheet: ProductionSheet } | { phase: 'error'; message: string };
const unconfirmed = 'Нет подтверждённых данных';

function Metric({ label, value }: { label: string; value: string }) {
  return <div><dt>{label}</dt><dd>{value}</dd></div>;
}

function areaLabel(value: number) {
  return value > 0 && value < .0001 ? `Менее ${quantity(.0001)} мм²` : `${quantity(value)} мм²`;
}

function dimensionLabel(sizes: number[]) {
  if (sizes.every(size => size <= 0)) return unconfirmed;
  return `${sizes.map(size => size > 0 ? quantity(size) : '—').join(' × ')} мм`;
}

function ProductionMetrics({ areaMm2, finishedAreaMm2, edgeLengthMm, edgeCutLengthMm, showCutLength, partialContour }: Omit<ProductionSheetTotals, 'panelCount'> & {
  partialContour?: boolean;
  showCutLength: boolean;
}) {
  const contour = areaMm2 > 0 ? areaLabel(areaMm2) + (partialContour ? ' (частично)' : '') : unconfirmed;
  return <>
    <Metric label="Площадь по контуру" value={contour} />
    <Metric label="Площадь после операций" value={finishedAreaMm2 === undefined ? unconfirmed : areaLabel(finishedAreaMm2)} />
    <Metric label="Кромка по контуру" value={`${quantity(edgeLengthMm)} мм`} />
    {showCutLength && edgeLengthMm > 0 && <Metric label="Кромка для нарезки"
      value={edgeCutLengthMm === undefined ? unconfirmed : `${quantity(edgeCutLengthMm)} мм`} />}
  </>;
}

export function ProductionSheetContent({ sheet }: { sheet: ProductionSheet }) {
  const fastenerNote = sheet.unresolvedB3dFasteners &&
    `${unresolvedFastenersNote(sheet.unresolvedB3dFasteners)} Сверьте с B3D операции, связанные с крепежом.`;
  if (sheet.status === 'unavailable') return <Alert color="gray" title="Нет производственных данных" role="status">
    {sheet.unavailableReason === 'preview-only' ? 'Геометрия этой редакции доступна для 3D-просмотра.'
      : 'В этой редакции нет панелей с производственными данными.'}
    {!!fastenerNote && <Text size="sm" mt="xs">{fastenerNote}</Text>}
  </Alert>;

  const incompleteMaterials = new Set(sheet.panels.filter(panel => panel.areaMm2 <= 0).map(panel => panel.materialId));
  const showCutLength = sheet.panels.some(panel => panel.edgeCutLengthMm !== undefined);
  return <Stack gap="md">
    {sheet.status === 'partial' && <Alert color="yellow" title="Подтверждена только часть производственных данных" role="status"
      styles={{ title: { color: 'var(--mantine-color-text)' } }}>
      {sheet.panels.some(panel => panel.warnings.length > 0) && <Text size="sm">
        Предупреждения указаны у деталей. Итог после операций доступен, когда он подтверждён для каждой панели.
      </Text>}
      {!!fastenerNote && <Text size="sm">{fastenerNote}</Text>}
    </Alert>}
    <section aria-label="Итого по панелям">
      <Title order={3} size="h5" mb="xs">Итого по панелям</Title>
      <Paper withBorder p="sm" radius="md">
        <dl className="production-sheet-metrics">
          <Metric label="Панели" value={quantity(sheet.totals.panelCount)} />
          <ProductionMetrics {...sheet.totals} showCutLength={showCutLength} partialContour={incompleteMaterials.size > 0} />
        </dl>
        {sheet.nonPanelCount > 0 && <Text size="sm" c="dimmed" mt="xs">Другие элементы вне ведомости — {quantity(sheet.nonPanelCount)}</Text>}
      </Paper>
    </section>
    <section aria-label="По материалам">
      <Title order={3} size="h5" mb="xs">По материалам</Title>
      <ul className="production-sheet-list">
        {sheet.materials.map(material => <Paper component="li" withBorder p="sm" radius="md" key={material.materialId}>
          <Text component="h4" size="sm" fw={600} mb="xs">{material.materialName}</Text>
          <dl className="production-sheet-metrics">
            <Metric label="Панели" value={quantity(material.panelCount)} />
            <ProductionMetrics {...material} showCutLength={showCutLength} partialContour={incompleteMaterials.has(material.materialId)} />
          </dl>
        </Paper>)}
      </ul>
    </section>
    <section aria-label="Детали">
      <Title order={3} size="h5" mb="xs">Детали</Title>
      <ul className="production-sheet-list">
        {sheet.panels.map(panel => <Paper component="li" withBorder p="sm" radius="md" key={panel.partId}>
          <Text component="h4" size="sm" fw={600}>№ {panel.number} · {panel.name}</Text>
          <Text size="sm" c="dimmed" mb="xs">{panel.materialName}{panel.bent ? ' · Гнутая панель' : ''}</Text>
          <dl className="production-sheet-metrics">
            <Metric label="Размеры" value={dimensionLabel([panel.widthMm, panel.heightMm, panel.thicknessMm])} />
            <ProductionMetrics {...panel} showCutLength={showCutLength} />
            <Metric label={sheet.unresolvedB3dFasteners ? 'Подтверждённые отверстия' : 'Отверстия'} value={quantity(panel.holeCount)} />
            <Metric label="Фрезеровки" value={quantity(panel.millingCount)} />
          </dl>
          {panel.warnings.length > 0 && <ul className="production-sheet-warnings">
            {panel.warnings.map(warning => <li key={warning}>{warning}</li>)}
          </ul>}
        </Paper>)}
      </ul>
    </section>
  </Stack>;
}

export function ProductionSheetDialog({ target, number, trackRequest, onExpired, onAccessFailure, onClose, focusAfterClose }: {
  target: ProductionSheetTarget;
  number: number;
  trackRequest: (signal: AbortSignal) => () => boolean;
  onExpired: SessionExpired;
  onAccessFailure?: (revisionId: string, error: ApiError) => void;
  onClose: () => void;
  focusAfterClose: () => HTMLButtonElement | null;
}) {
  const compact = useMediaQuery('(max-width: 47.99375em)', undefined, { getInitialValueInEffect: false });
  const { projectId, assignmentId, revisionId, offline } = target;
  const [state, setState] = useState<SheetState>({ phase: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const closeButton = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => () => {
    window.requestAnimationFrame(() => {
      if (document.activeElement === document.body) focusAfterClose()?.focus({ preventScroll: true });
    });
  }, [focusAfterClose]);

  useLayoutEffect(() => {
    const abort = new AbortController();
    const current = trackRequest(abort.signal);
    if (!current()) return;
    setState({ phase: 'loading' });
    const requested: ProductionSheetTarget = assignmentId !== undefined ? { assignmentId, revisionId, offline } : { projectId, revisionId };
    void readProductionSheet(requested, abort.signal).then(sheet => {
      if (!abort.signal.aborted && current()) setState({ phase: 'ready', sheet });
    }).catch((failure: unknown) => {
      if (abort.signal.aborted || !current()) return;
      if (failure instanceof ApiError) {
        if (failure.status === 401) { onExpired(failure); return; }
        if ([403, 404, 409, 410].includes(failure.status)) onAccessFailure?.(revisionId, failure);
      }
      setState({ phase: 'error', message: errorText(failure) });
    });
    return () => abort.abort();
  }, [assignmentId, projectId, revisionId, offline, trackRequest, onExpired, onAccessFailure, attempt]);

  const content = <Stack gap="sm" className="production-sheet">
    <Title order={2} size="h5">Редакция {revisionNumber(number)}</Title>
    {state.phase === 'loading' && <Group gap="xs" role="status">
      <Loader size="sm" /><Text size="sm">Загрузка ведомости…</Text>
    </Group>}
    {state.phase === 'ready' && <ProductionSheetContent sheet={state.sheet} />}
    {state.phase === 'error' && <Alert color="red" role="alert" title="Не удалось загрузить ведомость">
      <Text size="sm">{state.message}</Text>
      <Button type="button" variant="subtle" size="sm" mt="xs" onClick={() => {
        closeButton.current?.focus();
        setState({ phase: 'loading' });
        setAttempt(previous => previous + 1);
      }}>Повторить</Button>
    </Alert>}
  </Stack>;
  const title = 'Ведомость деталей';
  const closeButtonProps = { 'aria-label': 'Закрыть ведомость', ref: closeButton, 'data-autofocus': true };
  const overlayProps = { backgroundOpacity: .48 };

  return compact
    ? <Drawer opened onClose={onClose} title={title} position="bottom" size="auto" radius="lg" returnFocus={false}
      classNames={{ content: 'production-sheet-drawer', header: 'production-sheet-header', body: 'production-sheet-body' }}
      overlayProps={overlayProps} closeButtonProps={closeButtonProps}>{content}</Drawer>
    : <Modal opened onClose={onClose} title={title} size={740} radius="lg" centered xOffset={12} yOffset={12} returnFocus={false}
      classNames={{ content: 'production-sheet-modal', header: 'production-sheet-header', body: 'production-sheet-body' }}
      overlayProps={overlayProps} closeButtonProps={closeButtonProps}>{content}</Modal>;
}
