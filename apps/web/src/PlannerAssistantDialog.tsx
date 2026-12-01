import { LoaderCircle, Sparkles } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ApiError, errorText } from './api';
import { Dialog } from './Dialog';
import type { PlannerClarification, PlannerKitchenCandidate, PlannerResizeCandidate } from './planner-api';
import type { SessionExpired } from './use-cad-read';

const dimensionFormat = new Intl.NumberFormat('ru-BY', { maximumFractionDigits: 20 });
export const formatProposalDimension = (value: number) => dimensionFormat.format(value);

type Candidate = PlannerResizeCandidate | PlannerKitchenCandidate;

export function PlannerAssistantDialog<T extends Candidate>({
  title, instructionLabel, placeholder, context, baseRevisionId, applying, wide, invalidMessage,
  request, validate, renderPreview, onApply, onClose, onStale, onExpired,
}: {
  title: string;
  instructionLabel: string;
  placeholder: string;
  context: ReactNode;
  baseRevisionId: string;
  applying: boolean;
  wide?: boolean;
  invalidMessage: string;
  request: (instruction: string, signal: AbortSignal) => Promise<{ proposal: T | PlannerClarification }>;
  validate: (proposal: T) => boolean;
  renderPreview: (proposal: T) => ReactNode;
  onApply: (proposal: T) => Promise<void>;
  onClose: () => void;
  onStale: () => void;
  onExpired: SessionExpired;
}) {
  const instructionId = useId();
  const [instruction, setInstruction] = useState('');
  const [candidate, setCandidate] = useState<T>();
  const [clarification, setClarification] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  function report(failure: unknown) {
    if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
    else if (failure instanceof ApiError && failure.status === 409) onStale();
    else setError(errorText(failure));
  }

  function clearReply() {
    setCandidate(undefined);
    setClarification('');
    setError('');
  }

  async function ask(event: FormEvent) {
    event.preventDefault();
    const text = instruction.trim();
    if (!text || text.length > 1000 || pending.current || applying) return;
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    clearReply();
    try {
      const { proposal } = await request(text, controller.signal);
      if (controller.signal.aborted) return;
      if (proposal?.baseRevisionId !== baseRevisionId) throw new ApiError(502, 'Получено предложение для другой редакции.');
      if (proposal.kind === 'clarify') setClarification(proposal.message);
      else if (validate(proposal)) setCandidate(proposal);
      else throw new ApiError(502, invalidMessage);
    } catch (failure) {
      if (!controller.signal.aborted) report(failure);
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  async function apply() {
    if (!candidate || applying || loading) return;
    setError('');
    try {
      await onApply(candidate);
    } catch (failure) {
      report(failure);
    }
  }

  return <Dialog wide={wide} title={title} onClose={() => { if (!applying) onClose(); }}>
    <div className={`planner-ai-assistant${wide ? ' planner-ai-wide' : ''}`}>
      {context}
      <form className="stack-form" onSubmit={ask}>
        <div className="planner-ai-field">
          <label htmlFor={instructionId}>{instructionLabel}</label>
          <textarea id={instructionId} value={instruction} rows={3} maxLength={1000} disabled={loading || applying}
            placeholder={placeholder} onChange={event => {
              setInstruction(event.target.value);
              clearReply();
            }} />
        </div>
        <div className="cad-actions">
          <button type="submit" className="button secondary" disabled={!instruction.trim() || loading || applying}
            aria-label="Получить предложение">
            {loading ? <LoaderCircle size={16} className="spin" /> : <Sparkles size={16} />}
            {loading ? 'Готовим предложение…' : 'Получить предложение'}
          </button>
        </div>
      </form>
      {clarification && <p className="planner-ai-clarification" role="status">{clarification}</p>}
      {error && <p role="alert" className="form-error">{error}</p>}
      {candidate && <div className="planner-ai-result">
        {renderPreview(candidate)}
        <button type="button" className="button primary" disabled={applying} onClick={() => void apply()}>
          {applying && <LoaderCircle size={16} className="spin" />}Применить предложение
        </button>
      </div>}
    </div>
  </Dialog>;
}
