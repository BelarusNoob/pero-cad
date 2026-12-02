import { formatProposalDimension, PlannerAssistantDialog } from './PlannerAssistantDialog';
import { count, revisionNumber } from './format';
import { blockFitsRoom, blockTemplate, horizontalWall, maxPlannerBlocks } from './planner-blocks';
import { plannerApi } from './planner-api';
import type { PlannerKitchenCandidate, PlannerProject } from './planner-api';
import { wallNames } from './planner-room-form';
import { RoomPlan } from './RoomPlan';
import type { SessionExpired } from './use-cad-read';
import type { PlannerLegacyTemplateId, PlannerTemplate } from '../../../packages/web-model/src/planner-catalog-types';
import { isCardinalWall } from '../../../packages/web-model/src/planner-room-schema';

const knownTemplateNames: Record<PlannerLegacyTemplateId, string> = {
  'base-door': 'Нижний шкаф с дверцами',
  'base-drawers': 'Нижний шкаф с ящиками',
  'sink-base': 'Тумба под мойку',
  'appliance-base': 'Модуль под технику',
  'wall-door': 'Навесной шкаф',
  'tall-pantry': 'Пенал',
  'corner-filler': 'Угловой добор',
};

function kitchenTemplateName(id: string) {
  return Object.hasOwn(knownTemplateNames, id) ? knownTemplateNames[id as PlannerLegacyTemplateId] : undefined;
}

export function validKitchenCandidate(candidate: PlannerKitchenCandidate, project: PlannerProject) {
  if (candidate.kind !== 'kitchen' || candidate.baseRevisionId !== project.revision.id ||
      !['straight', 'corner'].includes(candidate.shape) || !Array.isArray(candidate.legs) ||
      candidate.legs.length !== (candidate.shape === 'straight' ? 1 : 2) ||
      !Array.isArray(candidate.blocks) || !candidate.blocks.length || candidate.blocks.length > maxPlannerBlocks) return false;

  if (candidate.legs.some(leg => !leg || !Object.hasOwn(wallNames, leg.wall) ||
      ![leg.lengthMm, leg.offsetMm, leg.reservedMm].every(Number.isFinite) ||
      leg.lengthMm <= 0 || leg.offsetMm < 0 || leg.reservedMm < 0 || leg.reservedMm > leg.lengthMm)) return false;

  const walls = new Set(candidate.legs.map(leg => leg.wall));
  if (walls.size !== candidate.legs.length || candidate.shape === 'corner' &&
      horizontalWall(candidate.legs[0].wall) === horizontalWall(candidate.legs[1].wall)) return false;
  const occupied = new Set<PlannerKitchenCandidate['legs'][number]['wall']>();
  const ids = new Set<string>();
  for (const block of candidate.blocks) {
    if (!block || typeof block.id !== 'string' || !block.id || ids.has(block.id) || !isCardinalWall(block.wall) || !walls.has(block.wall) ||
        typeof block.templateId !== 'string' || !kitchenTemplateName(block.templateId) ||
        !Number.isInteger(block.templateVersion) || block.templateVersion < 1 ||
        !block.dimensions || ![block.offsetMm, block.elevationMm, block.dimensions.widthMm, block.dimensions.heightMm, block.dimensions.depthMm]
          .every(Number.isFinite) || Math.min(block.dimensions.widthMm, block.dimensions.heightMm, block.dimensions.depthMm) <= 0 ||
        blockFitsRoom(project.revision.snapshot.room, block)) return false;
    ids.add(block.id);
    occupied.add(block.wall);
  }
  return occupied.size === walls.size;
}

function KitchenPreview({ project, candidate, templates }: {
  project: PlannerProject;
  candidate: PlannerKitchenCandidate;
  templates?: readonly PlannerTemplate[];
}) {
  const format = formatProposalDimension;
  return <section className="planner-kitchen-preview" aria-label="Предложение кухни">
    <h3>{candidate.shape === 'straight' ? 'Прямая кухня' : 'Г-образная кухня'}</h3>
    <ul className="planner-kitchen-list" aria-label="Предлагаемые ряды">
      {candidate.legs.map(leg => {
        const blocks = candidate.blocks.filter(block => block.wall === leg.wall);
        const start = Math.min(...blocks.map(block => block.offsetMm));
        const end = Math.max(...blocks.map(block => block.offsetMm + block.dimensions.widthMm));
        return <li key={leg.wall}>
          <strong>{wallNames[leg.wall]} стена</strong>
          <span>
            Блоки от {format(start)} до {format(end)} мм · длина ряда {format(leg.lengthMm)} мм
            {leg.reservedMm > 0 && ` · место под стык ${format(leg.reservedMm)} мм`}
          </span>
        </li>;
      })}
    </ul>
    <div className="planner-kitchen-preview-layout">
      <div className="planner-kitchen-diagram">
        <RoomPlan room={project.revision.snapshot.room}
          blocks={candidate.blocks.map((block, index) => ({ block, number: index + 1, invalid: false }))} />
      </div>
      <ul className="planner-kitchen-list planner-kitchen-modules scrollable" aria-label="Предлагаемые блоки">
        {candidate.blocks.map((block, index) => <li key={block.id}>
          <strong>Блок {index + 1} · {blockTemplate(block, templates)?.name ?? kitchenTemplateName(block.templateId) ?? 'Модуль'}</strong>
          <span>
            {wallNames[block.wall]} стена · отступ {format(block.offsetMm)} мм
            {block.elevationMm > 0 && ` · высота от пола ${format(block.elevationMm)} мм`}
          </span>
          <span>Ш × В × Г {format(block.dimensions.widthMm)} × {format(block.dimensions.heightMm)} × {format(block.dimensions.depthMm)} мм</span>
        </li>)}
      </ul>
    </div>
  </section>;
}

export function PlannerKitchenAssistant({ project, templates, applying, onApply, onClose, onStale, onExpired }: {
  project: PlannerProject;
  templates?: readonly PlannerTemplate[];
  applying: boolean;
  onApply: (proposal: PlannerKitchenCandidate) => Promise<void>;
  onClose: () => void;
  onStale: () => void;
  onExpired: SessionExpired;
}) {
  const { revision } = project;
  const existing = revision.snapshot.blocks?.length ?? 0;
  return <PlannerAssistantDialog wide title="Спроектировать кухню с ИИ" instructionLabel="Задание для кухни"
    placeholder="Например, прямая кухня вдоль задней стены, 3 200 мм, с мойкой и навесными шкафами"
    context={<div className="planner-kitchen-context">
      <p className="muted">{project.name} · Редакция {revisionNumber(revision.number)}</p>
      <p>{existing > 0 ?
        `Применение заменит ${count(existing, 'текущий блок', 'текущих блока', 'текущих блоков')} и создаст новую редакцию.` :
        'Применение создаст новую редакцию.'}</p>
    </div>}
    baseRevisionId={revision.id} applying={applying} invalidMessage="Предложение кухни не соответствует сохранённому помещению."
    request={(instruction, signal) => plannerApi.kitchenProposal(project.id, { baseRevisionId: revision.id, instruction }, signal)}
    validate={proposal => validKitchenCandidate(proposal, project)}
    renderPreview={candidate => <KitchenPreview project={project} candidate={candidate} templates={templates} />}
    onApply={onApply} onClose={onClose} onStale={onStale} onExpired={onExpired} />;
}
