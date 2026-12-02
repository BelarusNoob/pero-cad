import { plannerRoomSchema } from '../../../packages/web-model/src/planner-room-schema';
import type { PlannerRoom } from '../../../packages/web-model/src/planner-room-schema';
import type { PlannerWallSpan } from '../../../packages/web-model/src/planner-wall-graph';
import { actionKey } from './api';

export type Opening = PlannerRoom['openings'][number];
export type Wall = Opening['wall'];
export type OpeningKind = Opening['kind'];
const roomFieldNames = ['widthMm', 'depthMm', 'heightMm', 'wallThicknessMm'] as const;
const openingFieldNames = ['offsetMm', 'widthMm', 'bottomMm', 'heightMm'] as const;
export type RoomField = (typeof roomFieldNames)[number];
export type OpeningField = (typeof openingFieldNames)[number];
export type OpeningDraft = Pick<Opening, 'id' | 'kind' | 'wall'> & Record<OpeningField, string>;
export type RoomDraft = Record<RoomField, string> & { openings: OpeningDraft[]; wallGraph?: PlannerRoom['wallGraph'] };

export const defaultRoom: PlannerRoom = { widthMm: 3600, depthMm: 2800, heightMm: 2600, wallThicknessMm: 100, openings: [] };

export const wallNames: Record<Wall, string> = { back: 'Задняя', left: 'Левая', right: 'Правая', front: 'Передняя' };
const offsetOrigins: Record<Wall, string> = {
  back: 'От левого угла задней стены',
  left: 'От переднего угла левой стены',
  right: 'От заднего угла правой стены',
  front: 'От правого угла передней стены',
};

export function offsetOrigin(wall: string) {
  return Object.hasOwn(offsetOrigins, wall) ? offsetOrigins[wall] : 'От начала выбранной стены';
}

export type WallOption = { id: string; label: string };

export function wallOptions(spans: readonly PlannerWallSpan[]): WallOption[] {
  return spans.map(({ id }, index) => ({ id,
    label: Object.hasOwn(wallNames, id) ? wallNames[id as Wall] : `Стена ${index + 1}` }));
}

export function toOpeningDraft({ id, kind, wall, offsetMm, widthMm, bottomMm, heightMm }: Opening): OpeningDraft {
  return { id, kind, wall, offsetMm: String(offsetMm), widthMm: String(widthMm), bottomMm: String(bottomMm), heightMm: String(heightMm) };
}

export function toRoomDraft(room: PlannerRoom): RoomDraft {
  return {
    widthMm: String(room.widthMm), depthMm: String(room.depthMm), heightMm: String(room.heightMm),
    wallThicknessMm: String(room.wallThicknessMm), openings: room.openings.map(toOpeningDraft), wallGraph: room.wallGraph,
  };
}

function millimetreInput(value: string) { return value.trim() ? Number(value) : NaN; }

export function readRoom(draft: RoomDraft) {
  return plannerRoomSchema.safeParse({
    widthMm: millimetreInput(draft.widthMm), depthMm: millimetreInput(draft.depthMm),
    heightMm: millimetreInput(draft.heightMm), wallThicknessMm: millimetreInput(draft.wallThicknessMm),
    wallGraph: draft.wallGraph,
    openings: draft.openings.map(opening => ({
      id: opening.id, kind: opening.kind, wall: opening.wall,
      offsetMm: millimetreInput(opening.offsetMm), widthMm: millimetreInput(opening.widthMm),
      bottomMm: millimetreInput(opening.bottomMm), heightMm: millimetreInput(opening.heightMm),
    })),
  });
}

export function newOpening(kind: OpeningKind, draft: RoomDraft, span?: PlannerWallSpan): OpeningDraft {
  const horizontal = span?.lengthMm ?? Math.max(100, millimetreInput(draft.widthMm) || defaultRoom.widthMm);
  const height = Math.max(100, millimetreInput(draft.heightMm) || defaultRoom.heightMm);
  const window = kind === 'window';
  const widthMm = Math.min(horizontal, window ? 1200 : 800);
  const bottomMm = window ? Math.min(900, height * .45) : 0;
  return toOpeningDraft({
    id: actionKey(), kind, wall: (span?.id ?? (window ? 'back' : 'front')) as Wall,
    offsetMm: Math.min(300, horizontal - widthMm), widthMm, bottomMm,
    heightMm: Math.min(window ? 1200 : 2050, height - bottomMm),
  });
}

export const dimensionFields: { id: RoomField; label: string; min: number; max: number }[] = [
  { id: 'widthMm', label: 'Ширина помещения', min: 100, max: 100_000 },
  { id: 'depthMm', label: 'Глубина помещения', min: 100, max: 100_000 },
  { id: 'heightMm', label: 'Высота помещения', min: 100, max: 100_000 },
  { id: 'wallThicknessMm', label: 'Толщина стен', min: 1, max: 1000 },
];

export const openingFields: { id: OpeningField; label: string; min: number }[] = [
  { id: 'offsetMm', label: 'Отступ от угла', min: 0 },
  { id: 'widthMm', label: 'Ширина проёма', min: 1 },
  { id: 'bottomMm', label: 'Высота от пола', min: 0 },
  { id: 'heightMm', label: 'Высота проёма', min: 1 },
];

export function openingLabels(openings: Pick<Opening, 'id' | 'kind'>[]) {
  const numbers = { door: 0, window: 0 };
  return new Map(openings.map(opening => [
    opening.id, `${opening.kind === 'door' ? 'Дверь' : 'Окно'} ${++numbers[opening.kind]}`,
  ]));
}
