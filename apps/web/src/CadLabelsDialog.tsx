import { Alert, Button, Checkbox, Group, Paper, Stack, Tabs, Text } from '@mantine/core';
import { ChevronLeft, ChevronRight, Printer, Tags } from 'lucide-react';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentProps } from 'react';
import type { CadLabel, CadLabelIndex } from '../../../packages/web-model/src/cad-label-types.js';
import { ApiError } from './api';
import { cadLabelUrl, issueCadOffcuts, readCadLabels } from './cad-label-api';
import type { CadLabelTarget } from './cad-label-api';
import { useCadLabelPrint } from './CadLabelPrint';
import { DrawingDialog, DrawingError, DrawingLoading } from './DrawingDialog';
import { count, quantity, revisionNumber } from './format';
import { QrCode } from './QrCode';
import { useDrawingIndex, useDrawingRequests } from './use-drawing-document';
import type { DrawingRequestScope } from './use-drawing-document';

type CadLabelsDialogProps = CadLabelTarget & DrawingRequestScope & {
  number: number;
  onClose: () => void;
  focusAfterClose: () => HTMLButtonElement | null;
};

const listPageSize = 24;
const printPageSize = 8;
const printLimit = 48;

const labelNumber = (record: CadLabel) => `${record.kind === 'part' ? 'Деталь' : 'Остаток'} № ${record.number}`;
const labelName = (record: CadLabel) => record.kind === 'part' ? record.name : record.materialName;
const labelSize = (record: CadLabel) => record.sizeMm ? `${record.sizeMm.map(quantity).join(' × ')} мм` : undefined;

function labelNotes(record: CadLabel) {
  if (record.kind === 'part') return record.groupName;
  return `${record.stockLabel} · Карта ${record.cuttingVersion}${record.grain === 'none' ? '' : ` · Текстура вдоль ${record.grain.toUpperCase()}`}`;
}

export function CadPrintableLabel({ record, number, origin }: { record: CadLabel; number: number; origin: string }) {
  const name = labelNumber(record);
  const size = labelSize(record);
  const notes = labelNotes(record);
  return <article className="cad-printed-label">
    <QrCode label={`QR ${name.toLowerCase()}`} value={cadLabelUrl(record.key, origin)} />
    <div className="cad-printed-label-info">
      <strong>{name}</strong>
      <span>{labelName(record)}</span>
      {size && <b>{size}</b>}
      {notes && <span>{notes}</span>}
      <span>Редакция {revisionNumber(number)}</span>
    </div>
  </article>;
}

function LabelPrintPages({ records, number, origin }: { records: CadLabel[]; number: number; origin: string }) {
  return Array.from({ length: Math.ceil(records.length / printPageSize) }, (_, index) => {
    const start = index * printPageSize;
    return <section key={start} className="cad-label-print-page">
      {records.slice(start, start + printPageSize).map(record =>
        <CadPrintableLabel key={record.key} record={record} number={number} origin={origin} />)}
    </section>;
  });
}

function LabelsWorkspace({ dialog, index, issue, reload, busy, error, stale }: {
  dialog: Omit<ComponentProps<typeof DrawingDialog>, 'children'>;
  index: CadLabelIndex;
  issue: (version: number) => void;
  reload: () => void;
  busy: boolean;
  error?: string;
  stale: boolean;
}) {
  const [kind, setKind] = useState<CadLabel['kind']>('part');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [page, setPage] = useState(1);
  const [printError, setPrintError] = useState(false);
  const print = useCadLabelPrint();
  const records = kind === 'part' ? index.parts : index.offcuts;
  const pageCount = Math.max(1, Math.ceil(records.length / listPageSize));
  const currentPage = Math.min(page, pageCount);
  const visible = records.slice((currentPage - 1) * listPageSize, currentPage * listPageSize);
  const visibleSelected = visible.every(record => selected.has(record.key));
  const selectedRecords = [...index.parts, ...index.offcuts].filter(record => selected.has(record.key));
  const cutting = index.currentOffcuts;
  const canIssue = !!cutting?.count && index.offcuts.filter(record => record.cuttingVersion === cutting.cuttingVersion).length < cutting.count;

  function changeSelection(keys: string[], checked: boolean) {
    setSelected(current => {
      const next = new Set(current);
      for (const key of keys) {
        if (!checked) next.delete(key);
        else if (next.size < printLimit) next.add(key);
      }
      return next;
    });
    setPrintError(false);
  }

  function printSelection() {
    setPrintError(!print.print(<LabelPrintPages records={selectedRecords} number={index.revisionNumber} origin={window.location.origin} />));
  }

  return <><DrawingDialog {...dialog}><Stack gap="sm" className="cad-labels-workspace">
    <Group gap="xs" className="cad-label-actions">
      <Button type="button" disabled={!selectedRecords.length} leftSection={<Printer size={16} aria-hidden="true" />}
        onClick={printSelection}>Печать выбранных бирок</Button>
      {!!selectedRecords.length && <Button type="button" variant="subtle" onClick={() => setSelected(new Set())}>Снять выделение</Button>}
    </Group>
    {!!selectedRecords.length && <Text size="sm" role="status">Выбрано {count(selectedRecords.length, 'бирка', 'бирки', 'бирок')}</Text>}
    {selected.size >= printLimit && <Text size="sm" role="status">За один раз можно напечатать {printLimit} бирок.</Text>}
    {printError && <Alert color="red" role="alert">Не удалось открыть печать.</Alert>}
    <Tabs value={kind} onChange={value => { if (value === 'part' || value === 'offcut') { setKind(value); setPage(1); } }}>
      <Tabs.List>
        <Tabs.Tab value="part">Детали</Tabs.Tab>
        <Tabs.Tab value="offcut">Остатки</Tabs.Tab>
      </Tabs.List>
      <Tabs.Panel value={kind} pt="sm">
        <Stack gap="sm">
          {kind === 'offcut' && <>
            {cutting && <Text size="sm">Карта {cutting.cuttingVersion} · {count(cutting.count, 'подтверждённый остаток',
              'подтверждённых остатка', 'подтверждённых остатков')}</Text>}
            {canIssue && <Button type="button" variant="default" className="cad-label-issue" loading={busy} disabled={stale}
              leftSection={<Tags size={16} aria-hidden="true" />} onClick={() => issue(cutting.cuttingVersion)}>
              Выпустить бирки остатков
            </Button>}
            {error && <Alert color="red" role="alert">
              <Text size="sm">{error}</Text>
              {stale && <Button type="button" variant="subtle" onClick={reload}>Обновить список бирок</Button>}
            </Alert>}
          </>}
          {records.length ? <>
            <Button type="button" variant="subtle" className="cad-label-issue"
              disabled={!visibleSelected && selected.size >= printLimit}
              onClick={() => changeSelection(visible.map(record => record.key), !visibleSelected)}>
              {visibleSelected ? 'Снять выделение на странице' : 'Выбрать страницу'}
            </Button>
            <Stack gap="xs" role="group" aria-label={kind === 'part' ? 'Бирки деталей' : 'Бирки остатков'}>
              {visible.map(record => <Paper key={record.key} withBorder className="cad-label-list-row">
                <Checkbox checked={selected.has(record.key)} disabled={!selected.has(record.key) && selected.size >= printLimit}
                  onChange={event => changeSelection([record.key], event.currentTarget.checked)} label={<>
                    <strong>{labelNumber(record)} · {labelName(record)}</strong>
                    {labelSize(record) && <span>{labelSize(record)}</span>}
                    {labelNotes(record) && <span>{labelNotes(record)}</span>}
                  </>} />
              </Paper>)}
            </Stack>
            {pageCount > 1 && <Group gap="xs" className="cad-label-pagination" aria-label="Страницы бирок">
              <Button type="button" variant="default" aria-label="Предыдущая страница бирок" disabled={currentPage === 1}
                onClick={() => setPage(currentPage - 1)}><ChevronLeft size={16} aria-hidden="true" /></Button>
              <Text size="sm">Страница {currentPage} из {pageCount}</Text>
              <Button type="button" variant="default" aria-label="Следующая страница бирок" disabled={currentPage === pageCount}
                onClick={() => setPage(currentPage + 1)}><ChevronRight size={16} aria-hidden="true" /></Button>
            </Group>}
          </> : <Text size="sm">{kind === 'part' ? 'У редакции нет деталей для бирок.' : 'Бирки остатков ещё не выпущены.'}</Text>}
        </Stack>
      </Tabs.Panel>
    </Tabs>
  </Stack></DrawingDialog>{print.sheet}</>;
}

function CadLabelsSession({ projectId, revisionId, number, onClose, focusAfterClose,
  scopeSignal, trackRequest, onAccessFailure }: CadLabelsDialogProps) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const issuing = useRef<AbortController | null>(null);
  const requests = useDrawingRequests({ scopeSignal, trackRequest, onAccessFailure });
  const load = useCallback((signal: AbortSignal) => readCadLabels({ projectId, revisionId }, signal), [projectId, revisionId]);
  const { index, retry } = useDrawingIndex(load, requests);
  const [issued, setIssued] = useState<CadLabelIndex>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [stale, setStale] = useState(false);

  useLayoutEffect(() => () => { issuing.current?.abort(); issuing.current = null; }, [requests]);

  function reload() {
    setIssued(undefined);
    setStale(false);
    setError(undefined);
    retry();
  }

  async function issue(cuttingVersion: number) {
    if (issuing.current) return;
    const { abort, signal, current } = requests.begin();
    if (!current()) return;
    issuing.current = abort;
    setBusy(true);
    setError(undefined);
    try {
      const reply = await issueCadOffcuts({ projectId, revisionId }, cuttingVersion, signal);
      if (current()) setIssued(reply);
    } catch (failure) {
      const message = requests.error(failure, current);
      if (message) {
        setError(message);
        setStale(failure instanceof ApiError && failure.status === 409);
      }
    } finally {
      if (issuing.current === abort) {
        issuing.current = null;
        if (current()) setBusy(false);
      }
    }
  }

  const dialog = { title: 'Бирки проекта', closeLabel: 'Закрыть бирки', number, onClose, closeButton, focusAfterClose };
  if (index.phase === 'ready' && !scopeSignal?.aborted) return <LabelsWorkspace dialog={dialog}
    index={issued ?? index.data} reload={reload} issue={version => { void issue(version); }} busy={busy} error={error} stale={stale} />;

  return <DrawingDialog {...dialog}>
    {index.phase === 'loading' && <DrawingLoading>Загружаем бирки…</DrawingLoading>}
    {index.phase === 'error' && <DrawingError title="Не удалось открыть бирки" message={index.message}
      closeButton={closeButton} onRetry={reload} />}
  </DrawingDialog>;
}

export function CadLabelsDialog(props: CadLabelsDialogProps) {
  return <CadLabelsSession key={JSON.stringify([props.projectId, props.revisionId])} {...props} />;
}
