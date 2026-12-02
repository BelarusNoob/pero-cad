import { Alert, Button, Drawer, Group, Loader, Modal, NativeSelect, Stack, Text, Title } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { Download, ZoomIn, ZoomOut } from 'lucide-react';
import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import type { PanelDrawingEntry, PanelDrawingView } from '../../../packages/web-model/src/part-drawing-types.js';
import { ApiError, errorText } from './api';
import { quantity, revisionNumber } from './format';
import { readPartDrawing, readPartDrawingList } from './part-drawing-api';
import type { PartDrawingSelection, PartDrawingTarget } from './part-drawing-api';
import './production-sheet.css';
import './part-drawing.css';

const views: { value: PanelDrawingView; label: string }[] = [
  { value: 'face-a', label: 'Пласть A' }, { value: 'face-b', label: 'Пласть B' },
  { value: 'edge', label: 'Торец' }, { value: 'machining', label: 'Обработка' },
];

type DrawingList = { phase: 'loading' } | { phase: 'ready'; parts: PanelDrawingEntry[] } | { phase: 'error'; message: string };
type DrawingPreview = { selection: PartDrawingSelection } & ({ url: string; error?: never } | { error: string; url?: never });

function drawingAccessFailure(failure: unknown): failure is ApiError {
  return failure instanceof ApiError && [401, 403, 404, 409, 410, 412].includes(failure.status);
}

export function PartDrawingDialog({ target, number, scopeSignal, trackRequest, onAccessFailure, onClose, focusAfterClose }: {
  target: PartDrawingTarget;
  number: number;
  scopeSignal?: AbortSignal;
  trackRequest?: (signal: AbortSignal) => () => boolean;
  onAccessFailure?: (failure: ApiError) => void;
  onClose: () => void;
  focusAfterClose: () => HTMLButtonElement | null;
}) {
  const compact = useMediaQuery('(max-width: 47.99375em)', undefined, { getInitialValueInEffect: false });
  const [list, setList] = useState<DrawingList>({ phase: 'loading' });
  const [selection, setSelection] = useState<PartDrawingSelection>();
  const [preview, setPreview] = useState<DrawingPreview>();
  const [listAttempt, setListAttempt] = useState(0);
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const [enlarged, setEnlarged] = useState(false);
  const viewportId = useId();
  const viewport = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const releasePreview = useRef<(() => void) | undefined>(undefined);
  const downloadRequest = useRef<AbortController | null>(null);
  const releaseDownload = useRef<(() => void) | undefined>(undefined);

  const begin = useCallback(() => {
    const abort = new AbortController();
    const signal = scopeSignal ? AbortSignal.any([scopeSignal, abort.signal]) : abort.signal;
    const tracked = trackRequest?.(signal);
    return { abort, signal, current: () => !signal.aborted && (tracked?.() ?? true) };
  }, [scopeSignal, trackRequest]);

  const failureMessage = useCallback((failure: unknown, current: () => boolean) => {
    if (!current()) return undefined;
    if (drawingAccessFailure(failure)) onAccessFailure?.(failure);
    return current() ? errorText(failure) : undefined;
  }, [onAccessFailure]);

  const cancelDownload = useCallback(() => {
    downloadRequest.current?.abort();
    downloadRequest.current = null;
    releaseDownload.current?.();
  }, []);

  useLayoutEffect(() => cancelDownload, [target, scopeSignal, cancelDownload]);
  useLayoutEffect(() => () => {
    window.requestAnimationFrame(() => {
      if (document.activeElement === document.body) focusAfterClose()?.focus({ preventScroll: true });
    });
  }, [focusAfterClose]);

  useLayoutEffect(() => {
    const { abort, signal, current } = begin();
    if (!current()) return;
    void readPartDrawingList(target, signal).then(parts => {
      if (!current()) return;
      setList({ phase: 'ready', parts });
      if (parts[0]) setSelection({ part: parts[0], view: 'face-a' });
    }).catch((failure: unknown) => {
      const message = failureMessage(failure, current);
      if (message) setList({ phase: 'error', message });
    });
    return () => abort.abort();
  }, [target, begin, failureMessage, listAttempt]);

  useLayoutEffect(() => {
    if (!selection) return;
    const { abort, signal, current } = begin();
    if (!current()) return;
    let url: string | undefined;
    const release = () => {
      if (!url) return;
      if (image.current?.getAttribute('src') === url) image.current.removeAttribute('src');
      URL.revokeObjectURL(url);
      url = undefined;
    };
    releasePreview.current = release;
    signal.addEventListener('abort', release, { once: true });
    void readPartDrawing(target, selection, signal).then(({ blob }) => {
      if (!current()) return;
      url = URL.createObjectURL(blob);
      setPreview({ selection, url });
    }).catch((failure: unknown) => {
      const error = failureMessage(failure, current);
      if (error) setPreview({ selection, error });
    });
    return () => {
      abort.abort();
      release();
      if (releasePreview.current === release) releasePreview.current = undefined;
    };
  }, [target, selection, begin, failureMessage, previewAttempt]);

  function choose(next: PartDrawingSelection) {
    cancelDownload();
    setDownloading(false);
    setDownloadError('');
    setEnlarged(false);
    setSelection(next);
  }

  async function download() {
    if (!selection || preview?.selection !== selection || !preview.url || downloadRequest.current) return;
    const { abort, signal, current } = begin();
    if (!current()) return;
    downloadRequest.current = abort;
    setDownloadError('');
    setDownloading(true);
    try {
      const { blob, filename } = await readPartDrawing(target, selection, signal);
      if (!current()) return;
      releaseDownload.current?.();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      function release() {
        URL.revokeObjectURL(url);
        window.clearTimeout(timer);
        signal.removeEventListener('abort', release);
        if (releaseDownload.current === release) releaseDownload.current = undefined;
      }
      const timer = window.setTimeout(release, 1000);
      releaseDownload.current = release;
      signal.addEventListener('abort', release, { once: true });
      try { link.click(); } catch (failure) { release(); throw failure; }
    } catch (failure) {
      const message = failureMessage(failure, current);
      if (message) {
        if (drawingAccessFailure(failure)) {
          releasePreview.current?.();
          releaseDownload.current?.();
          closeButton.current?.focus();
          setPreview({ selection, error: message });
        } else setDownloadError(message);
      }
    } finally {
      if (downloadRequest.current === abort) {
        downloadRequest.current = null;
        if (current()) setDownloading(false);
      }
    }
  }

  function loading(label: string) {
    return <Group gap="xs" role="status"><Loader size="sm" /><Text size="sm">{label}</Text></Group>;
  }

  function problem(title: string, message: string, retry: () => void) {
    return <Alert color="red" role="alert" title={title}>
      <Text size="sm">{message}</Text>
      <Button type="button" variant="subtle" size="sm" mt="xs" onClick={() => {
        closeButton.current?.focus();
        retry();
      }}>Повторить</Button>
    </Alert>;
  }

  const showing = preview?.selection === selection && !scopeSignal?.aborted ? preview : undefined;
  const content = <Stack gap="sm" className="production-sheet">
    <Title order={2} size="h5">Редакция {revisionNumber(number)}</Title>
    {list.phase === 'loading' && loading('Загрузка списка чертежей…')}
    {list.phase === 'error' && problem('Не удалось открыть список чертежей', list.message, () => {
      setList({ phase: 'loading' });
      setListAttempt(attempt => attempt + 1);
    })}
    {list.phase === 'ready' && !list.parts.length && <Alert color="gray" title="Нет данных для чертежей" role="status">
      В этой редакции нет панелей с подтверждёнными производственными данными.
    </Alert>}
    {list.phase === 'ready' && selection && <>
      <div className="part-drawing-controls">
        <NativeSelect label="Деталь" value={selection.part.partId} data={list.parts.map(part => ({
          value: part.partId, label: `№ ${part.number} · ${part.name}`,
        }))} onChange={event => {
          const part = list.parts.find(item => item.partId === event.currentTarget.value);
          if (!part || part === selection.part) return;
          if (selection.view === 'edge') choose(part.edges[0] ? { part, view: 'edge', edge: part.edges[0].index } : { part, view: 'face-a' });
          else choose({ part, view: selection.view });
        }} />
        <div className="part-drawing-views">
          <NativeSelect label="Вид чертежа" value={selection.view} data={views.map(view => ({
            ...view, disabled: view.value === 'edge' && !selection.part.edges.length,
          }))} onChange={event => {
            const view = views.find(option => option.value === event.currentTarget.value)?.value;
            if (!view || view === selection.view) return;
            const { part } = selection;
            if (view === 'edge') { if (part.edges[0]) choose({ part, view, edge: part.edges[0].index }); }
            else choose({ part, view });
          }} />
          {selection.view === 'edge' && <NativeSelect label="Прямой торец" value={String(selection.edge)} data={selection.part.edges.map(edge => ({
            value: String(edge.index), label: `${edge.index + 1} · ${quantity(edge.lengthMm)} мм`,
          }))} onChange={event => choose({ ...selection, edge: Number(event.currentTarget.value) })} />}
        </div>
      </div>
      <Text size="sm" className="muted">{selection.part.materialName} · {selection.part.sizeMm.map(quantity).join(' × ')} мм</Text>
      {!showing && loading('Подготавливаем чертёж…')}
      {showing?.error && problem('Не удалось показать чертёж', showing.error, () => {
        setPreview(undefined);
        setEnlarged(false);
        setPreviewAttempt(attempt => attempt + 1);
      })}
      {showing?.url && <>
        <Group>
          <Button type="button" variant="default" aria-controls={viewportId} onClick={() => {
            viewport.current?.scrollTo(0, 0);
            setEnlarged(value => !value);
          }} leftSection={enlarged ? <ZoomOut size={16} aria-hidden="true" /> : <ZoomIn size={16} aria-hidden="true" />}>
            {enlarged ? 'Вписать чертёж' : 'Увеличить чертёж'}
          </Button>
        </Group>
        <div ref={viewport} id={viewportId} className="part-drawing-viewport" data-enlarged={enlarged || undefined}
          role="region" aria-label="Область чертежа" tabIndex={enlarged ? 0 : undefined}>
          <img ref={image} className="part-drawing-preview" src={showing.url} alt="Чертёж детали" draggable={false} />
        </div>
      </>}
      <Group>
        <Button type="button" disabled={!showing?.url} aria-disabled={downloading || undefined} onClick={() => { void download(); }}
          leftSection={downloading ? <Loader size="xs" /> : <Download size={16} aria-hidden="true" />}>Скачать SVG</Button>
      </Group>
      {downloadError && <Text role="alert" size="sm" className="form-error">{downloadError}</Text>}
    </>}
  </Stack>;

  const title = 'Чертежи деталей';
  const closeButtonProps = { 'aria-label': 'Закрыть чертежи', ref: closeButton, 'data-autofocus': true };
  const overlayProps = { backgroundOpacity: .48 };

  return compact
    ? <Drawer opened onClose={onClose} title={title} position="bottom" size="auto" radius="lg" returnFocus={false}
      classNames={{ content: 'production-sheet-drawer', header: 'production-sheet-header', body: 'production-sheet-body' }}
      overlayProps={overlayProps} closeButtonProps={closeButtonProps}>{content}</Drawer>
    : <Modal opened onClose={onClose} title={title} size={780} radius="lg" centered xOffset={12} yOffset={12} returnFocus={false}
      classNames={{ content: 'production-sheet-modal', header: 'production-sheet-header', body: 'production-sheet-body' }}
      overlayProps={overlayProps} closeButtonProps={closeButtonProps}>{content}</Modal>;
}
