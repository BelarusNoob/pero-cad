import { Download, LoaderCircle, Paperclip, X } from 'lucide-react';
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
  return <div className="planner-ai-attachment" role="group" aria-label={labels.file} data-attachment-stage={value?.stage ?? 'empty'}>
    <input ref={input} hidden type="file" accept="image/jpeg,image/png,application/pdf,.jpg,.jpeg,.png,.pdf" disabled={disabled}
      onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (file) void attach(file);
      }} />
    {filename && <div className="planner-ai-attachment-file">
      {preview && <img className="planner-ai-attachment-thumb" src={preview} alt={`Предпросмотр файла ${filename}`} loading="lazy" decoding="async" />}
      <span className="planner-ai-attachment-name" title={filename}>
        {compact && <span className="planner-ai-attachment-role" aria-hidden="true">{labels.file}</span>}{filename}
      </span>
      <button type="button" className="icon-button" aria-label={labels.remove} disabled={disabled}
        onClick={() => { stop(); onChange(undefined); }}><X size={15} /></button>
    </div>}
    <div className="planner-ai-attachment-actions">
      <button type="button" className="button small secondary" aria-label={attachLabel} title={compact ? attachLabel : undefined}
        disabled={disabled} onClick={() => input.current?.click()}>
        <Paperclip size={15} />{compact && !value ? labels.short : attachLabel}
      </button>
      {original && <a className="button small text-action" href={original} download={source?.name}><Download size={14} />Скачать исходник</a>}
    </div>
    {source && source.mimeType === 'application/pdf' && source.pageCount > 1 && source.pageCount <= 50 &&
      <label className="planner-ai-attachment-page">Страница
        <select value={value?.page ?? ''} disabled={disabled} onChange={event => select(source, event.target.value)}>
          <option value="">Выберите страницу</option>
          {Array.from({ length: source.pageCount }, (_, index) => <option value={index + 1} key={index + 1}>{index + 1}</option>)}
        </select>
      </label>}
    {value?.pending && <div className="planner-ai-attachment-actions">
      <span className="planner-ai-attachment-progress" role="status"><LoaderCircle size={14} className="spin" />
        {value.stage === 'uploading' ? 'Загружаем файл…' : 'Готовим страницу…'}</span>
      <button type="button" className="button small text-action" disabled={disabled} onClick={() => onChange(stop()?.restore)}>Отменить подготовку</button>
    </div>}
    {value?.stage === 'error' && <p className="form-error" role="alert">{value.error}</p>}
    {source && value?.stage === 'error' && value.page !== undefined &&
      <button type="button" className="button small secondary" disabled={disabled} onClick={() => select(source, String(value.page))}>Повторить подготовку</button>}
    {source?.pageCount === 1 && value?.stage === 'choosing-page' &&
      <button type="button" className="button small secondary" disabled={disabled} onClick={() => select(source, '1')}>Подготовить страницу</button>}
  </div>;
}
