import { ActionIcon, Alert, Button, Group, Loader, NativeSelect, Paper, Stack, Text } from '@mantine/core';
import { Download, Paperclip, X } from 'lucide-react';
import { useEffect, useRef } from 'react';
import type { PlannerAiRendition, PlannerAiSource, PlannerAiSourceKind } from '../../../packages/web-model/src/planner-ai-source-types';
import { ApiError, errorText } from './api';
import type { SessionExpired } from './use-cad-read';
import './planner-ai-attachment.css';

type AttachmentInfo = { name: string; source?: PlannerAiSource; page?: number; rendition?: PlannerAiRendition; error?: string };

export type PlannerAiAttachmentState = AttachmentInfo & (
  | { stage: 'uploading'; pending: true }
  | { stage: 'choosing-page'; pending: false; source: PlannerAiSource }
  | { stage: 'rendering'; pending: true; source: PlannerAiSource; page: number }
  | { stage: 'ready'; pending: false; source: PlannerAiSource; rendition: PlannerAiRendition; page: number }
  | { stage: 'error'; pending: false; error: string }
);

export interface PlannerAiAttachmentProps {
  kind?: PlannerAiSourceKind;
  value?: PlannerAiAttachmentState;
  onChange(value: PlannerAiAttachmentState | undefined): void;
  upload(file: File, signal: AbortSignal): Promise<{ source: PlannerAiSource; rendition?: PlannerAiRendition }>;
  renderPage(sourceId: string, page: number, signal: AbortSignal): Promise<PlannerAiRendition>;
  disabled?: boolean;
  compact?: boolean;
  onExpired: SessionExpired;
}

const sourceLabels = {
  'room-plan': { file: 'План помещения', short: 'План', attach: 'Прикрепить план', replace: 'Заменить план', remove: 'Убрать план' },
  'furniture-diagram': { file: 'Схема мебели', short: 'Схема', attach: 'Прикрепить схему', replace: 'Заменить схему', remove: 'Убрать схему' },
  'reference': { file: 'Референс', short: 'Референс', attach: 'Прикрепить референс', replace: 'Заменить референс', remove: 'Убрать референс' },
} as const;
const mimeTypes = ['image/jpeg', 'image/png', 'application/pdf'];
const sha256 = /^[\da-f]{64}$/iu;
const assetOrigin = 'https://planner.local';

function localAssetPath(value: string | undefined) {
  if (typeof value !== 'string' || !value.startsWith('/api/web/')) return;
  try {
    const url = new URL(value, assetOrigin);
    if (url.origin === assetOrigin && url.pathname.startsWith('/api/web/')) return url.pathname + url.search;
  } catch { /* Ссылка на файл недоступна. */ }
}

function allowed(file: File) {
  return mimeTypes.includes(file.type) || ((!file.type || file.type === 'application/octet-stream') && /\.(jpe?g|png|pdf)$/iu.test(file.name));
}

function validSource(value: PlannerAiSource | undefined, kind: PlannerAiSourceKind): value is PlannerAiSource {
  return !!value && typeof value.id === 'string' && !!value.id && value.kind === kind &&
    typeof value.name === 'string' && !!value.name.trim() && mimeTypes.includes(value.mimeType) &&
    Number.isSafeInteger(value.byteLength) && value.byteLength > 0 && sha256.test(value.sha256) &&
    Number.isSafeInteger(value.pageCount) && value.pageCount >= 1 && value.pageCount <= 50 &&
    (value.mimeType === 'application/pdf' || value.pageCount === 1);
}

function validRendition(value: PlannerAiRendition | undefined, source: PlannerAiSource, page: number): value is PlannerAiRendition {
  return !!value && typeof value.id === 'string' && !!value.id && value.sourceId === source.id && value.page === page &&
    Number.isSafeInteger(value.widthPx) && value.widthPx > 0 && Number.isSafeInteger(value.heightPx) && value.heightPx > 0 &&
    sha256.test(value.sha256);
}

type PendingAttachment = Extract<PlannerAiAttachmentState, { pending: true }>;
type Flight = {
  controller: AbortController;
  kind: PlannerAiSourceKind;
  restore?: PlannerAiAttachmentState;
  stages: PendingAttachment[];
};

function choosePage(source: PlannerAiSource): PlannerAiAttachmentState {
  return { stage: 'choosing-page', name: source.name, source, pending: false };
}

export function PlannerAiAttachment(props: PlannerAiAttachmentProps) {
  const { kind = 'room-plan', value, onChange, upload, renderPage, disabled, compact } = props;
  const labels = sourceLabels[kind];
  const input = useRef<HTMLInputElement>(null);
  const operation = useRef<Flight>(undefined);
  const current = useRef(props);
  current.current = props;

  function stop() {
    const flight = operation.current;
    operation.current = undefined;
    flight?.controller.abort();
    return flight;
  }

  useEffect(() => {
    const saved = current.current.value;
    if (saved?.pending) current.current.onChange(saved.source ? choosePage(saved.source) : undefined);
    return () => { stop(); };
  }, []);
  useEffect(() => {
    const flight = operation.current;
    if (flight && (flight.kind !== kind || !flight.stages.some(stage => value?.stage === stage.stage && value.name === stage.name &&
        value.source?.id === stage.source?.id && value.page === stage.page))) stop();
  }, [value, kind]);

  function begin(stage: PendingAttachment) {
    const prior = stop();
    const restore = prior ? prior.restore : value?.pending ? undefined : value;
    const flight: Flight = { controller: new AbortController(), kind, restore, stages: [stage] };
    operation.current = flight;
    onChange(stage);
    return flight;
  }

  const stillPending = (flight: Flight) => operation.current === flight && !flight.controller.signal.aborted &&
    (current.current.kind ?? 'room-plan') === flight.kind;

  function finish(flight: Flight, next: PlannerAiAttachmentState | undefined) {
    if (!stillPending(flight)) return;
    operation.current = undefined;
    current.current.onChange(next);
  }

  function fail(flight: Flight, failure: unknown, name: string, source?: PlannerAiSource, page?: number) {
    if (!stillPending(flight)) return;
    if (failure instanceof ApiError && failure.status === 401) {
      finish(flight, flight.restore);
      current.current.onExpired(failure);
    } else finish(flight, { stage: 'error', pending: false, name, source, page, error: errorText(failure) });
  }

  async function preparePage(flight: Flight, source: PlannerAiSource, page: number) {
    try {
      const rendition = await renderPage(source.id, page, flight.controller.signal);
      if (!validRendition(rendition, source, page)) throw new Error('Получены неполные данные страницы.');
      finish(flight, { stage: 'ready', pending: false, name: source.name, source, rendition, page });
    } catch (failure) { fail(flight, failure, source.name, source, page); }
  }

  async function attach(file: File) {
    if (disabled) return;
    if (!file.size || !allowed(file)) {
      stop();
      onChange({ stage: 'error', pending: false, name: file.name,
        error: file.size ? 'Выберите файл JPEG, PNG или PDF.' : 'Файл пуст.' });
      return;
    }
    const flight = begin({ stage: 'uploading', name: file.name, pending: true });
    try {
      const result = await upload(file, flight.controller.signal);
      if (!stillPending(flight)) return;
      const source = result?.source;
      if (!validSource(source, kind)) throw new Error('Получены неполные данные файла.');
      if (source.pageCount > 1) {
        finish(flight, choosePage(source));
        return;
      }
      if (result.rendition) {
        if (!validRendition(result.rendition, source, 1)) {
          fail(flight, new Error('Получены неполные данные страницы.'), source.name, source, 1);
          return;
        }
        finish(flight, { stage: 'ready', pending: false, name: source.name, source, rendition: result.rendition, page: 1 });
        return;
      }
      const stage = { stage: 'rendering', pending: true, source, name: source.name, page: 1 } as const;
      flight.restore = choosePage(source);
      flight.stages.push(stage);
      current.current.onChange(stage);
      await preparePage(flight, source, 1);
    } catch (failure) { fail(flight, failure, file.name); }
  }

  function select(source: PlannerAiSource, selection: string) {
    if (disabled) return;
    if (!selection) {
      stop();
      onChange(choosePage(source));
      return;
    }
    const page = Number(selection);
    if (!Number.isSafeInteger(page) || page < 1 || page > source.pageCount) return;
    if (value?.page === page && (value.pending || value.stage === 'ready')) return;
    const flight = begin({ stage: 'rendering', name: source.name, source, page, pending: true });
    void preparePage(flight, source, page);
  }

  const source = value?.source;
  const original = localAssetPath(source?.originalUrl);
  const preview = value?.stage === 'ready' ? localAssetPath(value.rendition.previewUrl) : undefined;
  const filename = value?.name;
  const attachLabel = value ? labels.replace : labels.attach;
  return <Stack className="planner-ai-attachment" align="start" gap={5} role="group" aria-label={labels.file}
    data-attachment-stage={value?.stage ?? 'empty'}>
    <input ref={input} hidden type="file" accept="image/jpeg,image/png,application/pdf,.jpg,.jpeg,.png,.pdf" disabled={disabled}
      onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (file) void attach(file);
      }} />
    {filename && <Paper className="planner-ai-attachment-file" radius="sm" withBorder bg="var(--raised)" px={6} py={3}>
      <Group gap={7} wrap="nowrap">
        {preview && <img className="planner-ai-attachment-thumb" src={preview} alt={`Предпросмотр файла ${filename}`} loading="lazy" decoding="async" />}
        <Text component="span" size="sm" truncate className="planner-ai-attachment-name" title={filename}>
          {compact && <Text component="span" size="xs" c="dimmed" display="block" aria-hidden="true">{labels.file}</Text>}{filename}
        </Text>
        <ActionIcon type="button" variant="subtle" size={28} aria-label={labels.remove} disabled={disabled}
          onClick={() => { stop(); onChange(undefined); }}><X size={15} aria-hidden="true" /></ActionIcon>
      </Group>
    </Paper>}
    <Group gap={6} className="planner-ai-attachment-actions">
      <Button type="button" variant="default" size="compact-sm" aria-label={attachLabel} title={compact ? attachLabel : undefined}
        leftSection={<Paperclip size={15} aria-hidden="true" />} disabled={disabled} onClick={() => input.current?.click()}>
        {compact && !value ? labels.short : attachLabel}
      </Button>
      {original && <Button component="a" variant="subtle" size="compact-sm" href={original} download={source?.name}
        leftSection={<Download size={14} aria-hidden="true" />}>Скачать исходник</Button>}
    </Group>
    {source && source.mimeType === 'application/pdf' && source.pageCount > 1 && source.pageCount <= 50 &&
      <NativeSelect className="planner-ai-attachment-page" label="Страница" size="sm" value={String(value?.page ?? '')} disabled={disabled}
        data={[{ value: '', label: 'Выберите страницу' }, ...Array.from({ length: source.pageCount }, (_, index) => String(index + 1))]}
        onChange={event => select(source, event.currentTarget.value)} />}
    {value?.pending && <Group gap={6} className="planner-ai-attachment-actions">
      <Group gap={5} role="status"><Loader size="xs" aria-hidden="true" />
        <Text size="xs" c="dimmed">{value.stage === 'uploading' ? 'Загружаем файл…' : 'Готовим страницу…'}</Text>
      </Group>
      <Button type="button" variant="subtle" size="compact-sm" disabled={disabled} onClick={() => onChange(stop()?.restore)}>
        Отменить подготовку
      </Button>
    </Group>}
    {value?.stage === 'error' && <Alert color="red" role="alert">{value.error}</Alert>}
    {source && value?.stage === 'error' && value.page !== undefined &&
      <Button type="button" variant="default" size="compact-sm" disabled={disabled} onClick={() => select(source, String(value.page))}>
        Повторить подготовку
      </Button>}
    {source?.pageCount === 1 && value?.stage === 'choosing-page' &&
      <Button type="button" variant="default" size="compact-sm" disabled={disabled} onClick={() => select(source, '1')}>
        Подготовить страницу
      </Button>}
  </Stack>;
}
