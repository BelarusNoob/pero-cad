import { Alert, NativeSelect, Text } from '@mantine/core';
import { useCallback, useMemo, useRef, useState } from 'react';
import type { PanelDrawingView } from '../../../packages/web-model/src/part-drawing-types.js';
import { DrawingDialog, DrawingError, DrawingFormatButtons, DrawingImage, DrawingLoading } from './DrawingDialog';
import type { DrawingDialogProps } from './DrawingDialog';
import { quantity } from './format';
import { readPartDrawing, readPartDrawingList } from './part-drawing-api';
import type { PartDrawingSelection } from './part-drawing-api';
import { useDrawingIndex, useDrawingRequests, useDrawingViewer } from './use-drawing-document';

const views: { value: PanelDrawingView; label: string }[] = [
  { value: 'face-a', label: 'Пласть A' }, { value: 'face-b', label: 'Пласть B' },
  { value: 'edge', label: 'Торец' }, { value: 'machining', label: 'Обработка' },
];

export function PartDrawingDialog({ target, number, onClose, focusAfterClose, initialPartId, ...access }:
  DrawingDialogProps & { initialPartId?: string }) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const requests = useDrawingRequests(access);
  const readList = useCallback((signal: AbortSignal) => readPartDrawingList(target, signal), [target]);
  const { index, retry } = useDrawingIndex(readList, requests);
  const parts = index.phase === 'ready' ? index.data : undefined;
  const firstPart = initialPartId === undefined ? parts?.[0] : parts?.find(part => part.partId === initialPartId);
  const [picked, setPicked] = useState<PartDrawingSelection>();
  const initial = useMemo<PartDrawingSelection | undefined>(() => firstPart ? { part: firstPart, view: 'face-a' } : undefined, [firstPart]);
  const selection = picked ?? initial;
  const readPreview = useCallback((selected: PartDrawingSelection, signal: AbortSignal) => readPartDrawing(target, selected, signal), [target]);
  const viewer = useDrawingViewer(selection, readPreview, requests, closeButton);

  function choose(next: PartDrawingSelection) {
    viewer.reset();
    setPicked(next);
  }

  return <DrawingDialog title="Чертежи деталей" closeLabel="Закрыть чертежи" number={number} onClose={onClose}
    focusAfterClose={focusAfterClose} closeButton={closeButton}>
    {index.phase === 'loading' && <DrawingLoading>Загрузка списка чертежей…</DrawingLoading>}
    {index.phase === 'error' && <DrawingError title="Не удалось открыть список чертежей" message={index.message}
      closeButton={closeButton} onRetry={retry} />}
    {parts && !parts.length && <Alert color="gray" title="Нет данных для чертежей" role="status">
      В этой редакции нет панелей с подтверждёнными производственными данными.
    </Alert>}
    {!!parts?.length && !selection && <Alert color="yellow" role="status">
      Для выбранной детали нет чертежа.
    </Alert>}
    {!!parts?.length && <>
      <div className="part-drawing-controls">
        <NativeSelect label="Деталь" value={selection?.part.partId ?? ''} data={[
          ...(!selection ? [{ value: '', label: 'Выберите деталь', disabled: true }] : []), ...parts.map(part => ({
          value: part.partId, label: `№ ${part.number} · ${part.name}`,
        }))]} onChange={event => {
          const part = parts.find(item => item.partId === event.currentTarget.value);
          if (!part || part === selection?.part) return;
          if (selection?.view === 'edge') choose(part.edges[0] ? { part, view: 'edge', edge: part.edges[0].index } : { part, view: 'face-a' });
          else choose({ part, view: selection?.view ?? 'face-a' });
        }} />
        {selection && <div className="part-drawing-views">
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
        </div>}
      </div>
    </>}
    {parts && selection && <>
      <Text size="sm" className="muted">{selection.part.materialName} · {selection.part.sizeMm.map(quantity).join(' × ')} мм</Text>
      {!viewer.showing && <DrawingLoading>Подготавливаем чертёж…</DrawingLoading>}
      {viewer.showing?.error && <DrawingError title="Не удалось показать чертёж" message={viewer.showing.error}
        closeButton={closeButton} onRetry={viewer.retry} />}
      {viewer.showing?.url && <DrawingImage url={viewer.showing.url} alt="Чертёж детали" image={viewer.image} />}
      <DrawingFormatButtons busy={viewer.activeDownload} disabled={!viewer.showing?.url} formats={target.kind === 'offline' ? ['svg'] : undefined}
        onDownload={format => { void viewer.download(format, signal => readPartDrawing(target, selection, signal, format)); }} />
      {target.kind === 'offline' && <Text size="sm" className="muted">PNG и PDF доступны при подключении к сети.</Text>}
      {viewer.downloadError && <Text role="alert" size="sm" className="form-error">{viewer.downloadError}</Text>}
    </>}
  </DrawingDialog>;
}
