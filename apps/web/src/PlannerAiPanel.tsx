import { LoaderCircle, Sparkles, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type { PlannerAiProposal, PlannerAiReply } from '../../../packages/web-model/src/planner-ai-types';
import { ApiError, errorText } from './api';
import type { SessionExpired } from './use-cad-read';
import './planner-ai-panel.css';

export interface PlannerAiPanelProps {
  proposal?: PlannerAiProposal;
  baseRevisionId: string;
  request(instruction: string, signal: AbortSignal): Promise<PlannerAiReply>;
  onPreview(proposal: PlannerAiProposal | undefined): void;
  onApply(proposal: PlannerAiProposal): Promise<boolean | void>;
  onClose(): void;
  onStale(): void;
  onExpired: SessionExpired;
  blockedReason?: string;
  selectedLabel?: string;
  applying?: boolean;
  previewReady?: boolean;
  attachmentSlot?: ReactNode;
}

const previewExpired = 'Срок предложения истёк. Запросите новое.';
const maxInstructionLength = 8000;

function wellFormedProposal(proposal: PlannerAiProposal) {
  return typeof proposal.id === 'string' && !!proposal.id && typeof proposal.expiresAt === 'string' &&
    Number.isFinite(Date.parse(proposal.expiresAt)) && Array.isArray(proposal.summary) && proposal.summary.length > 0 &&
    proposal.summary.every(line => typeof line === 'string' && line.trim().length > 0);
}

function sameProposal(current: PlannerAiProposal | undefined, target: PlannerAiProposal) {
  return current?.id === target.id && current.baseRevisionId === target.baseRevisionId && current.expiresAt === target.expiresAt;
}

export function PlannerAiPanel(props: PlannerAiPanelProps) {
  const { proposal, baseRevisionId, request, onPreview, onApply, onClose, blockedReason, selectedLabel, applying,
    previewReady = true, attachmentSlot } = props;
  const titleId = useId(), instructionId = useId(), summaryId = useId();
  const [instruction, setInstruction] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [clarification, setClarification] = useState('');
  const [error, setError] = useState('');
  const pending = useRef<{ controller: AbortController; baseRevisionId: string }>(undefined);
  const committing = useRef<PlannerAiProposal>(undefined);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const previousRevision = useRef(baseRevisionId);
  const latest = useRef(props);
  latest.current = props;
  const busy = applying || saving;
  const active = proposal?.baseRevisionId === baseRevisionId && wellFormedProposal(proposal) &&
    (busy || Date.parse(proposal.expiresAt) > Date.now()) ? proposal : undefined;

  function cancelRequest() {
    const request = pending.current;
    if (!request) return;
    pending.current = undefined;
    request.controller.abort();
    setLoading(false);
  }

  useEffect(() => () => {
    pending.current?.controller.abort();
    pending.current = undefined;
    committing.current = undefined;
  }, []);

  useEffect(() => {
    if (previousRevision.current === baseRevisionId) return;
    previousRevision.current = baseRevisionId;
    if (pending.current?.baseRevisionId !== baseRevisionId) cancelRequest();
    setClarification('');
    setError('');
  }, [baseRevisionId]);

  useEffect(() => {
    if (blockedReason) cancelRequest();
  }, [blockedReason]);

  useEffect(() => {
    if (loading) cancelButton.current?.focus({ preventScroll: true });
  }, [loading]);

  useEffect(() => {
    const current = latest.current;
    if (current.proposal && current.proposal.baseRevisionId !== baseRevisionId) current.onPreview(undefined);
  }, [proposal?.id, proposal?.baseRevisionId, baseRevisionId]);

  useEffect(() => {
    if (!proposal || proposal.baseRevisionId !== baseRevisionId || busy || !wellFormedProposal(proposal)) return;
    const watched = proposal;
    function expire() {
      const current = latest.current;
      if (current.applying || committing.current || pending.current || !sameProposal(current.proposal, watched)) return;
      current.onPreview(undefined);
      setError(previewExpired);
    }
    const delay = Date.parse(proposal.expiresAt) - Date.now();
    if (delay <= 0) { expire(); return; }
    if (delay > 2_147_483_647) return;
    const timer = window.setTimeout(expire, delay);
    return () => window.clearTimeout(timer);
  }, [proposal, baseRevisionId, busy]);

  function report(failure: unknown, applyingProposal = false) {
    const current = latest.current;
    if (failure instanceof ApiError && failure.status === 401) current.onExpired(failure);
    else if (failure instanceof ApiError && failure.status === 409) {
      current.onPreview(undefined);
      setError(failure.message);
      current.onStale();
    } else if (failure instanceof ApiError && (failure.status === 410 || applyingProposal && failure.status === 404)) {
      current.onPreview(undefined);
      setError(previewExpired);
    } else setError(errorText(failure));
  }

  async function ask(event: FormEvent) {
    event.preventDefault();
    const text = instruction.trim();
    if (!text || text.length > maxInstructionLength || pending.current || committing.current || blockedReason || applying) return;
    const flight = { controller: new AbortController(), baseRevisionId };
    pending.current = flight;
    setLoading(true);
    setError('');
    setClarification('');
    onPreview(undefined);
    try {
      const reply = await request(text, flight.controller.signal);
      if (pending.current !== flight || flight.controller.signal.aborted || latest.current.baseRevisionId !== baseRevisionId ||
          latest.current.blockedReason || latest.current.applying) return;
      if (!reply || typeof reply !== 'object') throw new Error('ИИ вернул неполное предложение.');
      if (reply.baseRevisionId !== baseRevisionId) throw new ApiError(409, 'Предложение относится к другой редакции.');
      if (reply.kind === 'clarify' && typeof reply.message === 'string' && reply.message.trim()) setClarification(reply.message);
      else if (reply.kind === 'proposal' && wellFormedProposal(reply)) {
        if (Date.parse(reply.expiresAt) <= Date.now()) setError(previewExpired);
        else latest.current.onPreview(reply);
      } else throw new Error('ИИ вернул неполное предложение.');
    } catch (failure) {
      if (pending.current === flight && !flight.controller.signal.aborted && latest.current.baseRevisionId === baseRevisionId) report(failure);
    } finally {
      if (pending.current === flight) {
        pending.current = undefined;
        setLoading(false);
      }
    }
  }

  async function apply() {
    if (!active || !previewReady || pending.current || committing.current || applying || blockedReason) return;
    if (Date.parse(active.expiresAt) <= Date.now()) {
      onPreview(undefined);
      setError(previewExpired);
      return;
    }
    committing.current = active;
    setSaving(true);
    setError('');
    try {
      const applied = await onApply(active);
      if (applied !== false && committing.current === active && latest.current.baseRevisionId === baseRevisionId &&
          sameProposal(latest.current.proposal, active))
        latest.current.onPreview(undefined);
    } catch (failure) {
      if (committing.current === active && latest.current.baseRevisionId === baseRevisionId) report(failure, true);
    } finally {
      if (committing.current === active) {
        committing.current = undefined;
        setSaving(false);
      }
    }
  }

  function discard() {
    if (applying || committing.current) return;
    onPreview(undefined);
    setError('');
  }

  function close() {
    if (applying || committing.current) return;
    cancelRequest();
    discard();
    onClose();
  }

  return <aside className="planner-floating planner-ai-panel scrollable" aria-labelledby={titleId}
    data-ai-state={busy ? 'applying' : loading ? 'loading' : active ? 'preview' : clarification ? 'clarify' : 'idle'}
    onKeyDown={event => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    }}>
    <div className="dialog-heading">
      <h2 id={titleId}><Sparkles size={17} aria-hidden="true" />ИИ‑помощник</h2>
      <button type="button" className="icon-button" aria-label="Закрыть ИИ‑помощник" disabled={busy} onClick={close}><X size={19} /></button>
    </div>
    {selectedLabel && <p className="muted planner-ai-note">Выбрано {selectedLabel}</p>}
    {blockedReason && <p className="planner-ai-note" role="status">{blockedReason}</p>}
    <form className="stack-form" onSubmit={ask}>
      <label htmlFor={instructionId}>Команда для ИИ</label>
      <textarea id={instructionId} rows={3} maxLength={maxInstructionLength} value={instruction} disabled={loading || busy}
        placeholder="Например, размести шкаф вдоль задней стены"
        onChange={event => { setInstruction(event.target.value); setError(''); setClarification(''); }}
        onKeyDown={event => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }} />
      {attachmentSlot}
      <div className="planner-ai-panel-actions">
        <button type="submit" className="button secondary" aria-label="Получить предложение"
          disabled={!instruction.trim() || loading || busy || !!blockedReason}>
          {loading ? <LoaderCircle size={16} className="spin" /> : <Sparkles size={16} />}
          {loading ? 'Готовим предложение…' : 'Получить предложение'}
        </button>
        {loading && <button ref={cancelButton} type="button" className="button small text-action" onClick={cancelRequest}>Отменить запрос</button>}
      </div>
    </form>
    {clarification && <p className="planner-ai-clarification" role="status">{clarification}</p>}
    {error && <p role="alert" className="form-error">{error}</p>}
    {active && <section className="planner-ai-panel-proposal" aria-labelledby={summaryId}>
      <h3 id={summaryId}>Предлагаемые изменения</h3>
      <ul aria-labelledby={summaryId}>
        {active.summary.map((line, index) => <li key={`${active.id}-${index}`}>{line}</li>)}
      </ul>
      <div className="planner-ai-panel-actions">
        <button type="button" className="button primary" disabled={busy || loading || !!blockedReason || !previewReady}
          title={!previewReady ? 'Дождитесь загрузки 3D' : undefined} onClick={() => void apply()}>
          {busy && <LoaderCircle size={16} className="spin" />}Применить предложение
        </button>
        <button type="button" className="button small secondary" disabled={busy} onClick={discard}>Отменить предложение</button>
      </div>
    </section>}
  </aside>;
}
