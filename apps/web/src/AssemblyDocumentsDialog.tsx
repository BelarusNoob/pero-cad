import { Alert, Button, Group, NativeSelect, Text } from '@mantine/core';
import { ChevronLeft, ChevronRight, Download } from 'lucide-react';
import { useCallback, useMemo, useRef, useState } from 'react';
import type { AssemblyDocumentScope, AssemblyPackageFormat } from '../../../packages/web-model/src/assembly-document-types.js';
import { unresolvedFastenersNote } from '../../../packages/web-model/src/b3d-fastener-coverage.js';
import { readAssemblyDocumentsFile, readAssemblyDocumentsPlan } from './assembly-documents-api';
import type { AssemblyViewSelection } from './assembly-documents-api';
import { DrawingDialog, DrawingDownloadButton, DrawingError, DrawingFormatButtons, DrawingImage, DrawingLoading } from './DrawingDialog';
import type { DrawingDialogProps } from './DrawingDialog';
import { drawingUrl } from './part-drawing-api';
import { useDrawingIndex, useDrawingRequests, useDrawingViewer } from './use-drawing-document';

const packages: AssemblyPackageFormat[] = ['pdf', 'zip'];
const volumeLabel = 'Скачать ZIP с томами PDF';

function scopeLabel(scope: AssemblyDocumentScope) {
  if (scope.kind === 'product') return 'Изделие';
  return `${scope.kind === 'module' ? 'Модуль' : 'Узел'} · ${scope.title}`;
}

function drawingOptions<T extends { key: string }>(items: readonly T[], label: (item: T) => string) {
  const counts = new Map<string, number>();
  const numbered = new Map<string, number>();
  const options = items.map(item => {
    const text = label(item);
    counts.set(text, (counts.get(text) ?? 0) + 1);
    return { value: item.key, label: text };
  });
  return options.map(option => {
    if (counts.get(option.label) === 1) return option;
    const number = (numbered.get(option.label) ?? 0) + 1;
    numbered.set(option.label, number);
    return { ...option, label: `${option.label} (${number})` };
  });
}

export function AssemblyDocumentsDialog({ target, number, onClose, focusAfterClose, ...access }: DrawingDialogProps) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const requests = useDrawingRequests(access);
  const readPlan = useCallback((signal: AbortSignal) => readAssemblyDocumentsPlan(target, signal), [target]);
  const { index, retry } = useDrawingIndex(readPlan, requests);
  const plan = index.phase === 'ready' ? index.data : undefined;
  const [picked, setPicked] = useState<AssemblyViewSelection>();
  const scope = plan?.scopes.find(item => item.key === picked?.scopeKey) ?? plan?.scopes.find(item => item.kind === 'product') ?? plan?.scopes[0];
  const viewIndex = scope ? Math.max(0, scope.views.findIndex(item => item.key === picked?.viewKey)) : 0;
  const scopeKey = scope?.key;
  const view = scope?.views[viewIndex];
  const viewKey = view?.key;
  const selection = useMemo(() => scopeKey && viewKey ? { scopeKey, viewKey } : undefined, [scopeKey, viewKey]);
  const readPreview = useCallback((view: AssemblyViewSelection, signal: AbortSignal) =>
    readAssemblyDocumentsFile(target, { ...view, kind: 'view', format: 'svg' }, signal), [target]);
  const viewer = useDrawingViewer(selection, readPreview, requests, closeButton);

  function choose(nextScope: string, nextView: string) {
    if (scopeKey === nextScope && viewKey === nextView) return;
    viewer.reset();
    setPicked({ scopeKey: nextScope, viewKey: nextView });
  }

  function go(offset: number) {
    const next = scope?.views[viewIndex + offset];
    if (scope && next) choose(scope.key, next.key);
  }

  return <DrawingDialog title="Сборочные виды" closeLabel="Закрыть сборочные виды" number={number} onClose={onClose}
    focusAfterClose={focusAfterClose} closeButton={closeButton}>
    {index.phase === 'loading' && <DrawingLoading>Загрузка сборочных видов…</DrawingLoading>}
    {index.phase === 'error' && <DrawingError title="Не удалось открыть сборочные виды" message={index.message}
      closeButton={closeButton} onRetry={retry} />}
    {plan && !plan.scopes.length && <Alert color="gray" title="Нет данных для сборочных видов" role="status">
      В этой редакции нет деталей для сборочных видов.
    </Alert>}
    {!!plan?.unresolvedB3dFasteners && <Alert color="yellow" role="status">
      {unresolvedFastenersNote(plan.unresolvedB3dFasteners)}
    </Alert>}
    {!!plan?.geometryNotes?.length && <Alert color="yellow" title="Неполная геометрия B3D" role="status">
      {plan.geometryNotes.map(note => <Text key={note} size="sm">{note}</Text>)}
    </Alert>}
    {plan && scope && <>
      <div className="part-drawing-controls">
        <NativeSelect label="Узел сборки" value={scope.key} data={drawingOptions(plan.scopes, scopeLabel)} onChange={event => {
          const next = plan.scopes.find(item => item.key === event.currentTarget.value);
          if (next) choose(next.key, next.views[0]?.key ?? '');
        }} />
        {selection && <NativeSelect label="Вид сборки" value={selection.viewKey} data={drawingOptions(scope.views, item => item.title)}
          onChange={event => choose(scope.key, event.currentTarget.value)} />}
      </div>
      {plan.orderNote && <Text size="sm" className="muted">{plan.orderNote}</Text>}
    </>}
    {scope && !selection && <Alert color="gray" title="Нет видов для выбранного узла" />}
    {scope && selection && <>
      {scope.views.length > 1 && <Group gap="xs" role="group" aria-label="Листание видов">
        <Button type="button" variant="default" aria-label="Предыдущий вид" aria-disabled={viewIndex === 0 || undefined}
          data-disabled={viewIndex === 0 || undefined}
          leftSection={<ChevronLeft size={16} aria-hidden="true" />} onClick={() => go(-1)}>Назад</Button>
        <Button type="button" variant="default" aria-label="Следующий вид" aria-disabled={viewIndex === scope.views.length - 1 || undefined}
          data-disabled={viewIndex === scope.views.length - 1 || undefined}
          rightSection={<ChevronRight size={16} aria-hidden="true" />} onClick={() => go(1)}>Далее</Button>
        {view && <Text aria-live="polite" className="sr-only">Выбран вид {view.title}</Text>}
      </Group>}
      {!viewer.showing && <DrawingLoading>Подготавливаем сборочный вид…</DrawingLoading>}
      {viewer.showing?.error && <DrawingError title="Не удалось показать сборочный вид" message={viewer.showing.error}
        closeButton={closeButton} onRetry={viewer.retry} />}
      {viewer.showing?.url && <DrawingImage url={viewer.showing.url} alt="Сборочный вид" image={viewer.image} />}
      <DrawingFormatButtons busy={viewer.activeDownload} disabled={!viewer.showing?.url} formats={target.kind === 'offline' ? ['svg'] : undefined} onDownload={format => {
        void viewer.download(format, signal => readAssemblyDocumentsFile(target, { kind: 'view', ...selection, format }, signal));
      }} />
      {target.kind === 'offline' ? <Text size="sm" className="muted">PNG, PDF и комплект ZIP доступны при подключении к сети.</Text>
        : <Group gap="xs" role="group" aria-label="Комплект документов выбранного узла">
          {scope.pdfVolumesInZip && target.kind === 'owner'
            ? <Button component="a" variant="default" leftSection={<Download size={16} aria-hidden="true" />} download
              href={drawingUrl(target, `/assembly-documents/package?${new URLSearchParams({ scope: scope.key, format: 'zip' })}`)}>
              {volumeLabel}
            </Button>
            : (scope.pdfVolumesInZip ? ['zip'] as const : packages).map(format => <DrawingDownloadButton key={format}
            label={scope.pdfVolumesInZip ? volumeLabel : `Скачать комплект ${format.toUpperCase()}`}
            action={`package-${format}`} busy={viewer.activeDownload} onClick={() => {
              void viewer.download(`package-${format}`, signal => readAssemblyDocumentsFile(target, {
                kind: 'package', scopeKey: scope.key, revisionNumber: number, format,
              }, signal));
            }} />)}
        </Group>}
      {viewer.downloadError && <Text role="alert" size="sm" className="form-error">{viewer.downloadError}</Text>}
    </>}
  </DrawingDialog>;
}
