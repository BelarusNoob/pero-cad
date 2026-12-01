import { LoaderCircle, Sparkles } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError, errorText } from './api';
import { Dialog } from './Dialog';
import { revisionNumber } from './format';
import { blockDimensionFields } from './planner-blocks';
import { plannerApi } from './planner-api';
import type { PlannerProject, PlannerResizeCandidate } from './planner-api';
import type { SessionExpired } from './use-cad-read';
import type { PlannerBlockInstance } from '../../../packages/web-model/src/planner-layout-types';
import type { PlannerDimensions } from '../../../packages/web-model/src/planner-catalog-types';

const title = 'Изменить шкаф с ИИ';
const dimensionFormat = new Intl.NumberFormat('ru-BY', { maximumFractionDigits: 20 });

function sameDimensions(a: PlannerDimensions, b: PlannerDimensions) {
  return !!a && !!b && blockDimensionFields.every(({ id }) => a[id] === b[id]);
}

export function validResizeCandidate(candidate: PlannerResizeCandidate, project: PlannerProject, chosen: PlannerBlockInstance) {
  const saved = project.revision.snapshot.blocks;
  if (candidate.baseRevisionId !== project.revision.id || candidate.blockId !== chosen.id ||
      !sameDimensions(candidate.before, chosen.dimensions) || !candidate.after ||
      sameDimensions(candidate.before, candidate.after) || !Array.isArray(candidate.blocks) ||
      !saved || candidate.blocks.length !== saved.length ||
      !blockDimensionFields.every(({ id }) => Number.isFinite(candidate.after[id]) && candidate.after[id] > 0)) return false;
  return saved.every((block, index) => {
    const next = candidate.blocks[index];
    return !!next && next.id === block.id && next.templateId === block.templateId && next.templateVersion === block.templateVersion &&
      next.wall === block.wall && next.offsetMm === block.offsetMm && next.elevationMm === block.elevationMm &&
      sameDimensions(next.dimensions, block.id === chosen.id ? candidate.after : block.dimensions);
  });
}

export function PlannerResizeAssistant({ project, block, label, applying, onApply, onClose, onStale, onExpired }: {
  project: PlannerProject;
  block: PlannerBlockInstance;
  label: string;
  applying: boolean;
  onApply: (proposal: PlannerResizeCandidate) => Promise<void>;
  onClose: () => void;
  onStale: () => void;
  onExpired: SessionExpired;
}) {
  const instructionId = useId();
  const [instruction, setInstruction] = useState('');
  const [candidate, setCandidate] = useState<PlannerResizeCandidate>();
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

  async function ask(event: FormEvent) {
    event.preventDefault();
    const text = instruction.trim();
    if (!text || text.length > 1000 || pending.current || applying) return;
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setCandidate(undefined);
    setClarification('');
    setError('');
    try {
      const { proposal } = await plannerApi.resizeProposal(project.id, {
        baseRevisionId: project.revision.id, blockId: block.id, instruction: text,
      }, controller.signal);
      if (controller.signal.aborted) return;
      if (proposal?.baseRevisionId !== project.revision.id) throw new ApiError(502, 'Получено предложение для другой редакции.');
      if (proposal.kind === 'clarify') {
        setClarification(proposal.message);
      } else if (proposal.kind === 'resize' && validResizeCandidate(proposal, project, block)) {
        setCandidate(proposal);
      } else {
        throw new ApiError(502, 'Предложение не соответствует выбранному шкафу.');
      }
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

  return <Dialog title={title} onClose={() => { if (!applying) onClose(); }}>
    <div className="planner-resize-assistant">
      <p className="muted">{label} · Редакция {revisionNumber(project.revision.number)}</p>
      <form className="stack-form" onSubmit={ask}>
        <div className="planner-resize-field">
          <label htmlFor={instructionId}>Команда для ИИ</label>
          <textarea id={instructionId} value={instruction} rows={3} maxLength={1000} disabled={loading || applying}
            placeholder="Например, увеличь ширину до 800 мм"
            onChange={event => {
              setInstruction(event.target.value);
              setCandidate(undefined);
              setClarification('');
              setError('');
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
      {clarification && <p className="planner-resize-clarification" role="status">{clarification}</p>}
      {error && <p role="alert" className="form-error">{error}</p>}
      {candidate && <div className="planner-resize-result">
        <ul aria-label="Предлагаемые размеры" className="planner-resize-changes">
          {blockDimensionFields.filter(({ id }) => candidate.before[id] !== candidate.after[id]).map(({ id, label }) => <li key={id}>
            <span>{label}</span>
            <strong>{dimensionFormat.format(candidate.before[id])} → {dimensionFormat.format(candidate.after[id])} мм</strong>
          </li>)}
        </ul>
        <button type="button" className="button primary" disabled={applying} onClick={() => void apply()}>
          {applying && <LoaderCircle size={16} className="spin" />}Применить предложение
        </button>
      </div>}
    </div>
  </Dialog>;
}
