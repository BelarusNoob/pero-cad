import { Alert, Badge, Button, Drawer, Group, Loader, Modal, Paper, Stack, Text, Title } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { useLayoutEffect, useRef, useState } from 'react';
import type { ProductionCheckKind, ProductionChecks, ProductionCheckStatus, ProductionFinding } from '../../../packages/web-model/src/production-checks-types.js';
import { ApiError, errorText } from './api';
import { quantity, revisionNumber } from './format';
import { sceneParts } from './geometry';
import { readProductionChecks } from './production-checks-api';
import type { Scene } from './types';
import type { SessionExpired } from './use-cad-read';
import './production-checks.css';
import './production-sheet.css';

const sections: { kind: ProductionCheckKind; title: string; examinedLabel: string }[] = [
  { kind: 'overlap', title: 'Пересечения', examinedLabel: 'Проверенные пары' },
  { kind: 'duplicate', title: 'Дубли', examinedLabel: 'Проверенные пары' },
  { kind: 'fastener', title: 'Крепёж', examinedLabel: 'Проверенные элементы крепежа' },
  { kind: 'hinge-shelf', title: 'Петли и полки', examinedLabel: 'Проверенные пары' },
  { kind: 'edge', title: 'Кромки', examinedLabel: 'Проверенные участки контура' },
];

const coverageLabel: Record<ProductionCheckStatus['coverage'], { label: string; color: string }> = {
  checked: { label: 'Проверено', color: 'green' },
  partial: { label: 'Проверено частично', color: 'yellow' },
  unavailable: { label: 'Нет проверенных данных', color: 'gray' },
};

function Finding({ finding, partLabels }: { finding: ProductionFinding; partLabels: ReadonlyMap<string, string> }) {
  const { angleDegrees, contourIndex, segmentIndex, volumeMm3 } = finding;
  const details: [string, string][] = [];
  if (volumeMm3 !== undefined) details.push(['Объём пересечения', `${quantity(volumeMm3)} мм³`]);
  if (angleDegrees !== undefined) details.push(['Угол открытия', `${quantity(angleDegrees)}°`]);
  if (contourIndex !== undefined) details.push(['Контур', quantity(contourIndex + 1)]);
  if (segmentIndex !== undefined) details.push(['Участок контура', quantity(segmentIndex + 1)]);
  const warning = finding.severity === 'warning';

  return <li className="production-check-finding">
    <Badge variant="light" color={warning ? 'yellow' : 'blue'}>{warning ? 'Предупреждение' : 'Информация'}</Badge>
    <Text size="sm" fw={600}>{finding.message}</Text>
    {finding.partIds.length > 0 && <ul className="production-check-parts">
      {finding.partIds.map(id => <li key={id}>{partLabels.get(id) ?? `Деталь ${id}`}</li>)}
    </ul>}
    {details.length > 0 && <dl className="production-sheet-metrics">
      {details.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl>}
  </li>;
}

export function ProductionChecksContent({ result, scene }: { result: ProductionChecks; scene?: Scene }) {
  const parts = scene ? sceneParts(scene) : [];
  const partLabels = new Map(parts.map((part, index) => [part.id, `№ ${part.sourcePartNumber?.trim() || index + 1} · ${part.name}`]));
  const statuses = new Map(result.checks.map(check => [check.kind, check]));

  return <Stack gap="sm">
    {sections.map(({ kind, title, examinedLabel }) => {
      const status = statuses.get(kind);
      const coverage = status?.coverage ?? 'unavailable';
      const { label, color } = coverageLabel[coverage];
      const findings = result.findings.filter(finding => finding.kind === kind);
      return <Paper key={kind} component="section" aria-label={title} data-production-check={kind} data-coverage={coverage}
        withBorder p="sm" radius="md">
        <Stack gap="xs">
          <Group gap="xs">
            <Title order={3} size="h5">{title}</Title>
            <Badge className="production-check-coverage" variant="light" color={color}>{label}</Badge>
          </Group>
          {status?.note && <Text size="sm" c="var(--muted)">{status.note}</Text>}
          {!!status?.examined && <Text size="xs" c="var(--muted)">{examinedLabel} — {quantity(status.examined)}</Text>}
          {findings.length ? <ul className="production-check-findings">
            {findings.map((finding, i) => <Finding key={i} finding={finding} partLabels={partLabels} />)}
          </ul> : coverage === 'checked' && <Text size="sm">Замечаний нет</Text>}
        </Stack>
      </Paper>;
    })}
  </Stack>;
}

type CheckState = { phase: 'loading' } | { phase: 'ready'; result: ProductionChecks } | { phase: 'error'; message: string };

export type ProductionChecksControls = {
  trackRequest: (signal: AbortSignal) => () => boolean;
  onClose: () => void;
  focusAfterClose: () => HTMLButtonElement | null;
};

export function ProductionChecksDialog({ projectId, revision, scene, trackRequest, onExpired, onClose, focusAfterClose }:
  ProductionChecksControls & { projectId: string; revision: { id: string; number: number }; scene?: Scene; onExpired: SessionExpired }) {
  const compact = useMediaQuery('(max-width: 47.99375em)', undefined, { getInitialValueInEffect: false });
  const { id, number } = revision;
  const [state, setState] = useState<CheckState>({ phase: 'loading' });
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
    void readProductionChecks(projectId, id, abort.signal).then(result => {
      if (!abort.signal.aborted && current()) setState({ phase: 'ready', result });
    }).catch((failure: unknown) => {
      if (abort.signal.aborted || !current()) return;
      if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
      else setState({ phase: 'error', message: errorText(failure) });
    });
    return () => abort.abort();
  }, [projectId, id, trackRequest, onExpired, attempt]);

  const content = <Stack gap="sm" className="production-sheet">
    <Title order={2} size="h5">Редакция {revisionNumber(number)}</Title>
    {state.phase === 'loading' && <Group gap="xs" role="status">
      <Loader size="sm" /><Text size="sm">Загрузка проверок…</Text>
    </Group>}
    {state.phase === 'ready' && <ProductionChecksContent result={state.result} scene={scene} />}
    {state.phase === 'error' && <Alert color="red" role="alert" title="Не удалось загрузить проверки">
      <Text size="sm">{state.message}</Text>
      <Button type="button" variant="subtle" size="sm" mt="xs" onClick={() => {
        closeButton.current?.focus();
        setState({ phase: 'loading' });
        setAttempt(previous => previous + 1);
      }}>Повторить</Button>
    </Alert>}
  </Stack>;
  const title = 'Проверки модели';
  const closeButtonProps = { 'aria-label': 'Закрыть проверки', ref: closeButton, 'data-autofocus': true };
  const overlayProps = { backgroundOpacity: .48 };

  return compact
    ? <Drawer opened onClose={onClose} title={title} position="bottom" size="auto" radius="lg" returnFocus={false}
      classNames={{ content: 'production-sheet-drawer', header: 'production-sheet-header', body: 'production-sheet-body' }}
      overlayProps={overlayProps} closeButtonProps={closeButtonProps}>{content}</Drawer>
    : <Modal opened onClose={onClose} title={title} size={740} radius="lg" centered xOffset={12} yOffset={12} returnFocus={false}
      classNames={{ content: 'production-sheet-modal', header: 'production-sheet-header', body: 'production-sheet-body' }}
      overlayProps={overlayProps} closeButtonProps={closeButtonProps}>{content}</Modal>;
}
