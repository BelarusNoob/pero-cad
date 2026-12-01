import { formatProposalDimension, PlannerAssistantDialog } from './PlannerAssistantDialog';
import { revisionNumber } from './format';
import { blockDimensionFields } from './planner-blocks';
import { plannerApi } from './planner-api';
import type { PlannerProject, PlannerResizeCandidate } from './planner-api';
import type { SessionExpired } from './use-cad-read';
import type { PlannerBlockInstance } from '../../../packages/web-model/src/planner-layout-types';
import type { PlannerDimensions } from '../../../packages/web-model/src/planner-catalog-types';

function sameDimensions(a: PlannerDimensions, b: PlannerDimensions) {
  return !!a && !!b && blockDimensionFields.every(({ id }) => a[id] === b[id]);
}

export function validResizeCandidate(candidate: PlannerResizeCandidate, project: PlannerProject, chosen: PlannerBlockInstance) {
  const saved = project.revision.snapshot.blocks;
  if (candidate.kind !== 'resize' || candidate.baseRevisionId !== project.revision.id || candidate.blockId !== chosen.id ||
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
  const baseRevisionId = project.revision.id;
  return <PlannerAssistantDialog title="Изменить шкаф с ИИ" instructionLabel="Команда для ИИ"
    placeholder="Например, увеличь ширину до 800 мм"
    context={<p className="muted">{label} · Редакция {revisionNumber(project.revision.number)}</p>}
    baseRevisionId={baseRevisionId} applying={applying} invalidMessage="Предложение не соответствует выбранному шкафу."
    request={(instruction, signal) => plannerApi.resizeProposal(project.id, { baseRevisionId, blockId: block.id, instruction }, signal)}
    validate={proposal => validResizeCandidate(proposal, project, block)}
    renderPreview={candidate => <ul aria-label="Предлагаемые размеры" className="planner-resize-changes">
      {blockDimensionFields.filter(({ id }) => candidate.before[id] !== candidate.after[id]).map(({ id, label }) => <li key={id}>
        <span>{label}</span>
        <strong>{formatProposalDimension(candidate.before[id])} → {formatProposalDimension(candidate.after[id])} мм</strong>
      </li>)}
    </ul>}
    onApply={onApply} onClose={onClose} onStale={onStale} onExpired={onExpired} />;
}
