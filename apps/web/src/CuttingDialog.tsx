import { Alert, Button, Group, Loader, Stack, Tabs, Text } from '@mantine/core';
import { Save } from 'lucide-react';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { planCutting } from '../../../packages/web-model/src/cutting-layout.js';
import type { CuttingPlan, CuttingReply, CuttingSettings } from '../../../packages/web-model/src/cutting-types.js';
import { ApiError } from './api';
import { CuttingLayout, cuttingPlacements } from './CuttingLayout';
import { CuttingSetup, CuttingSourceNotes, cuttingSettings } from './CuttingSetup';
import type { CuttingFields } from './CuttingSetup';
import { readCutting, readCuttingFile, saveCutting } from './cutting-api';
import type { CuttingFormat, CuttingTarget } from './cutting-api';
import { DrawingDialog, DrawingDownloadButton, DrawingLoading } from './DrawingDialog';
import { useDrawingIndex, useDrawingRequests } from './use-drawing-document';
import type { SessionExpired } from './use-cad-read';
import './cutting.css';

type CuttingDialogProps = CuttingTarget & {
  opened: boolean;
  revisionNumber: number;
  onClose: () => void;
  focusAfterClose: () => HTMLButtonElement | null;
  onExpired: SessionExpired;
  trackRequest: (signal: AbortSignal) => () => boolean;
};

const initialFields: CuttingFields = { kerfMm: 3, allowanceMm: 0, trimMm: 0, minOffcutMm: 100, stock: [], grainByPart: {} };
const formats: CuttingFormat[] = ['csv', 'dxf'];

type WorkingMap = { settings: CuttingSettings; plan: CuttingPlan };

function CuttingWorkspace({ target, reply, number, requests, onReload }: {
  target: CuttingTarget;
  reply: CuttingReply;
  number: number;
  requests: ReturnType<typeof useDrawingRequests>;
  onReload: () => void;
}) {
  const { source } = reply;
  const [fields, setFields] = useState<CuttingFields>(reply.draft?.settings ?? initialFields);
  const [map, setMap] = useState<WorkingMap | null>(reply.draft);
  const [version, setVersion] = useState(reply.draft?.version ?? 0);
  const [section, setSection] = useState(reply.draft ? 'layout' : 'setup');
  const [dirty, setDirty] = useState(false);
  const [recalculate, setRecalculate] = useState(false);
  const [issue, setIssue] = useState('');
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState<'save' | CuttingFormat>();
  const active = useRef<AbortController>(null);
  const releaseDownload = useRef<() => void>(undefined);
  const layoutTab = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => () => {
    active.current?.abort();
    active.current = null;
    releaseDownload.current?.();
  }, [requests]);

  function showLayout() {
    setSection('layout');
    window.requestAnimationFrame(() => layoutTab.current?.focus({ preventScroll: true }));
  }

  function compute() {
    if (busy) return;
    try {
      const settings = cuttingSettings(fields);
      setMap({ settings, plan: planCutting(source, settings) });
      setDirty(true);
      setRecalculate(false);
      if (!conflict) setIssue('');
      showLayout();
    } catch (failure) {
      if (!conflict) setIssue(failure instanceof Error ? failure.message : 'Не удалось рассчитать раскрой.');
    }
  }

  async function run(action: 'save' | CuttingFormat, work: (signal: AbortSignal, current: () => boolean) => Promise<void>) {
    if (active.current || conflict) return;
    const { abort, signal, current } = requests.begin();
    if (!current()) return;
    active.current = abort;
    setBusy(action);
    setIssue('');
    try {
      await work(signal, current);
    } catch (failure) {
      const message = requests.error(failure, current);
      if (message) {
        setIssue(message);
        if (failure instanceof ApiError && failure.status === 409) setConflict(true);
      }
    } finally {
      if (active.current === abort) {
        active.current = null;
        if (current()) setBusy(undefined);
      }
    }
  }

  const canSave = !!map && !recalculate && dirty && !busy && !conflict;
  const canDownload = version > 0 && !dirty && !conflict;

  function save() {
    if (!map || !canSave) return;
    void run('save', async (signal, current) => {
      const saved = await saveCutting(target, {
        expectedVersion: version, settings: map.settings, placements: cuttingPlacements(map.plan),
      }, signal);
      if (!current() || !saved.draft) return;
      setMap(saved.draft);
      setFields(saved.draft.settings);
      setVersion(saved.draft.version);
      setDirty(false);
      setRecalculate(false);
    });
  }

  function download(format: CuttingFormat) {
    if (!canDownload) return;
    void run(format, async (signal, current) => {
      const file = await readCuttingFile(target, format, version, number, signal);
      if (!current()) return;
      releaseDownload.current?.();
      const url = URL.createObjectURL(file.blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = file.filename;
      const timer = window.setTimeout(release, 1000);
      function release() {
        URL.revokeObjectURL(url);
        window.clearTimeout(timer);
        signal.removeEventListener('abort', release);
        if (releaseDownload.current === release) releaseDownload.current = undefined;
      }
      releaseDownload.current = release;
      signal.addEventListener('abort', release, { once: true });
      try { link.click(); } catch (failure) { release(); throw failure; }
    });
  }

  return <Stack gap="sm" className="cutting-workspace">
    {!!issue && <Alert color={conflict ? 'yellow' : 'red'} role="alert">
      <Text size="sm">{issue}</Text>
      {conflict && <Button type="button" variant="default" mt="xs" onClick={onReload}>Загрузить сохранённую карту</Button>}
    </Alert>}
    <Tabs value={section} onChange={value => { if (value) setSection(value); }} keepMounted={false}>
      <Tabs.List>
        <Tabs.Tab value="setup">Настройки</Tabs.Tab>
        <Tabs.Tab value="layout" ref={layoutTab} disabled={!map}>Раскладка</Tabs.Tab>
      </Tabs.List>
      <Tabs.Panel value="setup" pt="sm">
        <CuttingSetup source={source} fields={fields} disabled={!!busy} onCalculate={compute} onChange={updated => {
          setFields(updated);
          setDirty(true);
          setRecalculate(true);
          if (!conflict) setIssue('');
        }} />
      </Tabs.Panel>
      <Tabs.Panel value="layout" pt="sm">
        {map && <Stack gap="sm">
          {recalculate && <Alert color="yellow" role="status">Настройки изменились. Пересчитайте карту перед правкой и сохранением.</Alert>}
          <Group className="cutting-actions" gap="xs" role="group" aria-label="Сохранение и выгрузка карты">
            <Button type="button" leftSection={busy === 'save' ? <Loader size="xs" /> : <Save size={16} aria-hidden="true" />}
              aria-disabled={!canSave || undefined} data-disabled={!canSave || undefined} onClick={save}>Сохранить карту</Button>
            {formats.map(format => <DrawingDownloadButton key={format} label={`Скачать ${format.toUpperCase()}`}
              action={format} busy={busy} disabled={!canDownload} onClick={() => download(format)} />)}
          </Group>
          <Text size="sm" role="status" className="muted">
            {dirty ? 'Изменения не сохранены' : `Сохранена версия карты ${version}`}
          </Text>
          <CuttingLayout source={source} settings={map.settings} plan={map.plan} editable={!recalculate && !busy}
            onChange={plan => {
              setMap({ ...map, plan });
              setDirty(true);
              if (!conflict) setIssue('');
            }} onError={message => { if (!conflict) setIssue(message); }} />
        </Stack>}
      </Tabs.Panel>
    </Tabs>
    <CuttingSourceNotes source={source} />
  </Stack>;
}

function CuttingSession({ projectId, revisionId, revisionNumber, focusAfterClose, onClose, trackRequest, onExpired }: CuttingDialogProps) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const onAccessFailure = useCallback((failure: ApiError) => { if (failure.status === 401) onExpired(failure); }, [onExpired]);
  const requests = useDrawingRequests({ trackRequest, onAccessFailure });
  const load = useCallback((signal: AbortSignal) => readCutting({ projectId, revisionId }, signal), [projectId, revisionId]);
  const { index, retry } = useDrawingIndex(load, requests);

  function reload() {
    closeButton.current?.focus({ preventScroll: true });
    retry();
  }

  return <DrawingDialog title="Раскрой" closeLabel="Закрыть раскрой" number={revisionNumber} onClose={onClose}
    focusAfterClose={focusAfterClose} closeButton={closeButton}>
    {index.phase === 'loading' && <DrawingLoading>Загружаем раскрой…</DrawingLoading>}
    {index.phase === 'error' && <Alert color="red" role="alert">
      <Text size="sm">{index.message}</Text>
      <Button type="button" variant="default" mt="xs" onClick={reload}>Повторить</Button>
    </Alert>}
    {index.phase === 'ready' && (index.data.source.parts.length
      ? <CuttingWorkspace target={{ projectId, revisionId }} reply={index.data} number={revisionNumber} requests={requests} onReload={reload} />
      : <>
        <Alert color="gray" role="status">{index.data.source.previewOnly
          ? 'У этой редакции есть 3D-просмотр. Для раскроя требуется подтверждённая геометрия панелей.'
          : 'В этой редакции нет панелей, пригодных для листового раскроя.'}</Alert>
        <CuttingSourceNotes source={index.data.source} />
      </>)}
  </DrawingDialog>;
}

export function CuttingDialog(props: CuttingDialogProps) {
  return props.opened ? <CuttingSession key={JSON.stringify([props.projectId, props.revisionId])} {...props} /> : null;
}
