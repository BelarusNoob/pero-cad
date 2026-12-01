import { actionKey } from './api';
import { millimetres } from './format';
import type { PlannerDimensions, PlannerTemplate } from '../../../packages/web-model/src/planner-catalog-types';
import type { PlannerBlockInstance } from '../../../packages/web-model/src/planner-layout-types';
import type { PlannerRoom } from '../../../packages/web-model/src/planner-room-schema';
import type { PlannerCatalogChoice } from './PlannerCatalog';
import type { Wall } from './planner-room-form';

export const maxPlannerBlocks = 80;
export type BlockDraft = Omit<PlannerBlockInstance, 'dimensions' | 'offsetMm' | 'elevationMm'> & {
  dimensions: Record<keyof PlannerDimensions, string>;
  offsetMm: string;
  elevationMm: string;
};

export const blockDimensionFields: { id: keyof PlannerDimensions; label: string }[] = [
  { id: 'widthMm', label: 'Ширина блока' },
  { id: 'heightMm', label: 'Высота блока' },
  { id: 'depthMm', label: 'Глубина блока' },
];

export function blockRange(min: number, max: number) {
  return min === max ? `${millimetres(min)} мм` : `${millimetres(min)}–${millimetres(max)} мм`;
}

export function blockTemplate(block: Pick<PlannerBlockInstance, 'templateId' | 'templateVersion'>, templates?: readonly PlannerTemplate[]) {
  return templates?.find(template => template.id === block.templateId && template.version === block.templateVersion);
}

export function toBlockDraft(block: PlannerBlockInstance): BlockDraft {
  const { widthMm, heightMm, depthMm } = block.dimensions;
  return { ...block, dimensions: { widthMm: String(widthMm), heightMm: String(heightMm), depthMm: String(depthMm) },
    offsetMm: String(block.offsetMm), elevationMm: String(block.elevationMm) };
}

function mm(value: string) { return value.trim() ? Number(value) : NaN; }

export function readBlockDraft(draft: BlockDraft): PlannerBlockInstance | undefined {
  const dimensions = { widthMm: mm(draft.dimensions.widthMm), heightMm: mm(draft.dimensions.heightMm), depthMm: mm(draft.dimensions.depthMm) };
  const offsetMm = mm(draft.offsetMm), elevationMm = mm(draft.elevationMm);
  if (!Object.values(dimensions).every(value => Number.isFinite(value) && value > 0) || !Number.isFinite(offsetMm) || !Number.isFinite(elevationMm)) return;
  return { id: draft.id, templateId: draft.templateId, templateVersion: draft.templateVersion,
    dimensions, wall: draft.wall, offsetMm, elevationMm };
}

export function horizontalWall(wall: Wall) {
  return wall === 'back' || wall === 'front';
}

export function blockFitsRoom(room: PlannerRoom | undefined, block: PlannerBlockInstance | undefined,
  templates?: readonly PlannerTemplate[]) {
  if (!block) return 'Укажите размеры блока и его положение.';
  const template = blockTemplate(block, templates);
  if (templates && !template) return 'Шаблон этого блока недоступен в каталоге.';
  if (template && blockDimensionFields.some(({ id }) => block.dimensions[id] < template.min[id] || block.dimensions[id] > template.max[id])) {
    return 'Размер блока выходит за диапазон шаблона.';
  }
  if (block.offsetMm < 0 || block.elevationMm < 0) return 'Укажите неотрицательный отступ и высоту от пола.';
  if (!room) return '';
  const along = horizontalWall(block.wall) ? room.widthMm : room.depthMm;
  const inside = horizontalWall(block.wall) ? room.depthMm : room.widthMm;
  const { widthMm, depthMm, heightMm } = block.dimensions;
  if (block.offsetMm + widthMm > along + 1e-8) return 'Блок выходит за длину стены.';
  if (depthMm > inside) return 'Глубина блока превышает размер помещения.';
  if (block.elevationMm + heightMm > room.heightMm + 1e-8) return 'Блок выходит за высоту помещения.';
  return '';
}

export function newBlock(choice: PlannerCatalogChoice, templates: readonly PlannerTemplate[], blocks: readonly (PlannerBlockInstance | undefined)[],
  room?: PlannerRoom): BlockDraft {
  const elevationMm = blockTemplate(choice, templates)?.group === 'upper' ? 1450 : 0;
  const top = elevationMm + choice.dimensions.heightMm;
  const ranges = blocks.flatMap(block => block?.wall === 'back' && block.elevationMm < top &&
    block.elevationMm + block.dimensions.heightMm > elevationMm ?
      [{ start: block.offsetMm, end: block.offsetMm + block.dimensions.widthMm }] : []);
  for (const opening of room?.openings ?? []) {
    if (opening.wall === 'back' && opening.bottomMm < top && opening.bottomMm + opening.heightMm > elevationMm) {
      ranges.push({ start: opening.offsetMm, end: opening.offsetMm + opening.widthMm });
    }
  }
  let offsetMm = 0;
  for (const { start, end } of ranges.sort((left, right) => left.start - right.start)) {
    if (start - offsetMm >= choice.dimensions.widthMm) break;
    offsetMm = Math.max(offsetMm, end);
  }
  return toBlockDraft({ ...choice, id: `b-${actionKey().slice(0, 16)}`, wall: 'back', offsetMm, elevationMm });
}
