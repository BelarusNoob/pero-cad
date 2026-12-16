import type { callModel } from '../../../../packages/web-model/src/go.js';
import { applyPlannerCommands } from '../../../../packages/web-model/src/planner-ai-commands.js';
import type { PlannerAiSelection } from '../../../../packages/web-model/src/planner-ai-types.js';
import { inferPlannerFurniture } from '../../../../packages/web-model/src/planner-furniture-vision.js';
import { matchPlannerReferenceStyle, placeMeasuredFurniture } from '../../../../packages/web-model/src/planner-furniture-match.js';
import { buildPlannerScene } from '../../../../packages/web-model/src/planner-layout.js';
import type { PlannerSnapshot } from '../../../../packages/web-model/src/planner-room-schema.js';
import { inferPlannerRoomPlan } from '../../../../packages/web-model/src/planner-room-vision.js';
import type { CadPlannerSources } from './cad-planner-sources.js';
import { WebError } from './types.js';

type PreparedPage = Awaited<ReturnType<CadPlannerSources['rendered']>>;
type Edited = ReturnType<typeof applyPlannerCommands>;

function image(page: PreparedPage) {
  const { widthPx, heightPx } = page.rendition;
  return { png: page.png, widthPx, heightPx, labels: page.labels, page: page.rendition.page };
}

const furnishingWords = /мебел|модул|шкаф|тумб|ящик|духовк|мойк|техник|фасад|декор|референс|столешниц/iu;
const roomWords = /помещен|комнат|потол|контур|масштаб|про[её]м|окн|двер[аьяю]|длин[аы]\s+[^,.]{0,20}стен/iu;

function visionBriefs(instruction: string) {
  const clauses = instruction.trim().split(/(?<=[.!?;])\s+|\r?\n+/u).filter(Boolean);
  const room = clauses.filter(clause => roomWords.test(clause) || !furnishingWords.test(clause));
  const furniture = clauses.filter(clause => furnishingWords.test(clause) || !roomWords.test(clause));
  return {
    room: ['Прочитай план помещения, его стены, проёмы и размеры.', ...room].join(' '),
    furniture: ['Сверь расстановку и отделку с выбранными исходниками.', ...furniture].join(' '),
  };
}

async function readEvidence<T>(result: Promise<T>, purpose: string) {
  try { return await result; }
  catch (failure) {
    if (failure instanceof Error && 'code' in failure && failure.code === 'PROVIDER_TIMEOUT')
      throw new WebError(504, `ИИ не успел прочитать ${purpose}. Повторите запрос.`);
    throw failure;
  }
}

export async function composePlannerVision({ name, snapshot, pages, instruction, selection, signal }: {
  name: string; snapshot: PlannerSnapshot; pages: readonly PreparedPage[]; instruction: string;
  selection: PlannerAiSelection; signal: AbortSignal;
}, invoke: typeof callModel): Promise<{ kind: 'edited'; edit: Edited } | import('../../../../packages/web-model/src/clarification.js').PlannerClarification> {
  const plan = pages.find(page => page.receipt.kind === 'room-plan');
  const diagram = pages.find(page => page.receipt.kind === 'furniture-diagram');
  const reference = pages.find(page => page.receipt.kind === 'reference');
  const briefs = plan && (diagram || reference) ? visionBriefs(instruction) : { room: instruction, furniture: instruction };
  let edit: Edited | undefined;
  if (plan) {
    const observed = await readEvidence(inferPlannerRoomPlan({ ...image(plan), instruction: briefs.room, snapshot, signal }, invoke), 'план помещения');
    if (observed.kind === 'clarify') return observed;
    edit = applyPlannerCommands(name, snapshot, observed.commands, selection);
  }
  if (diagram || reference) {
    const current = edit?.snapshot ?? snapshot;
    const observed = await readEvidence(inferPlannerFurniture({ snapshot: current, instruction: briefs.furniture, diagram: diagram && image(diagram),
      reference: reference && image(reference), signal }, invoke), diagram ? 'схему мебели' : 'референс');
    if (observed.kind === 'clarify') return observed;
    if (diagram && !observed.rows.length) return { kind: 'clarify', message: 'Укажите размеры и положение первого модуля на схеме мебели.' };
    if (!diagram && observed.rows.length) return { kind: 'clarify', message: 'Для расстановки приложите схему мебели с размерами.' };
    const placed = observed.rows.length ? placeMeasuredFurniture(name, current, observed.rows) : undefined;
    const scene = placed?.scene ?? edit?.scene ?? buildPlannerScene(name, current);
    const summary = [...(edit?.summary ?? []), ...(placed?.summary ?? [])];
    const appearanceChanges = [...(edit?.appearanceChanges ?? [])];
    if (reference) {
      if (!observed.style) return { kind: 'clarify', message: 'Уточните материал и оттенок фасадов на референсе.' };
      const pointedPart = selection.partId && !placed ? scene.panels.find(part => part.id === selection.partId) : undefined;
      const selected = current.blocks?.find(block => block.id === (selection.blockId ?? pointedPart?.moduleId));
      if (!placed && (selection.openingId || (selection.blockId || selection.partId) && !selected ||
        selection.partId && pointedPart?.moduleId !== selected?.id))
        return { kind: 'clarify', message: 'Выберите шкаф или его фасад для отделки по референсу.' };
      const blockIds = placed?.blockIds ?? (selected ? [selected.id] : (current.blocks ?? []).map(block => block.id));
      if (!blockIds.length) return { kind: 'clarify', message: 'Укажите габариты мебели или приложите схему, чтобы подобрать блоки под референс.' };
      const finish = await matchPlannerReferenceStyle(scene, blockIds, observed.style, pointedPart?.id);
      if (!finish.changes.length) return { kind: 'clarify', message: 'Выберите фасад мебели для отделки по референсу.' };
      appearanceChanges.push(...finish.changes);
      summary.push(finish.summary);
    }
    edit = { snapshot: placed?.snapshot ?? current, scene, summary, appearanceChanges };
  }
  if (!edit) return { kind: 'clarify', message: 'Выберите план помещения, схему мебели или референс.' };
  const kinds = new Set(pages.map(page => page.receipt.kind));
  edit.snapshot = { ...edit.snapshot, sourceInputs: [...(snapshot.sourceInputs ?? []).filter(source => !kinds.has(source.kind)),
    ...pages.map(page => page.receipt)] };
  return { kind: 'edited', edit };
}
