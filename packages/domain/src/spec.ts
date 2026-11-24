/* FurnitureSpec v1 — намерение и параметры изделия (ТЗ раздел 13).
 *
 * Инварианты, проверяемые схемой + семантикой (packages/validation):
 *  - dimensions.depthMm — ПОЛНЫЙ глубинный габарит, включая фасад и накладную
 *    спинку; carcassDepth = overallDepth − F − B выводится, а не хранится.
 *  - полки: either count (even) either bottomsMm (explicit); even → bottoms
 *    пуст; explicit → длины совпадают.
 *  - back.mode none → thicknessMm = 0, recessMm = 0, materialId нет.
 *  - фасады: mode none → count = 0; остальные — count > 0, materialId,
 *    profileId обязательны.
 *  - материал каждого элемента — ID из pinned catalog revision.
 */

import type { ModuleId, ProjectId } from '@bazis/contracts';

export interface ModuleDimensions {
  widthMm: number; // полный габарит по X
  heightMm: number; // полный габарит корпуса по Y
  depthMm: number; // ПОЛНЫЙ габарит по Z (корпус + фасад + спинка)
}

export type PlacementYaw = 0 | 90 | 180 | 270;

export interface ModulePlacement {
  /** Смещение начала канонических координат модуля в координатах проекта. */
  translation: [number, number, number];
  yaw: PlacementYaw;
}

export interface CarcassSpec {
  materialId: string;
  thicknessMm: number; // сверяется с каталогом
}

/** Раскладка полок. */
export interface ShelvesSpec {
  layout: 'even' | 'explicit';
  /** even: количество полок. explicit: обязано совпадать с bottomsMm.length */
  count: number;
  /** Координаты нижних поверхностей полок от нуля Y корпуса (explicit). */
  bottomsMm: number[];
  materialId?: string; // нет → наследует carcass
  /** Отступ переднего края полки от передней плоскости корпуса. */
  frontRecessMm: number;
}

/** Вертикальная перегородка. */
export interface PartitionSpec {
  id: string;
  /** Левая грань по X (внутренней системе модуля). */
  xMm: number;
  yStartMm: number;
  yEndMm: number;
  zStartMm: number;
  zEndMm: number;
  materialId?: string;
}

export type BackMode = 'none' | 'overlay' | 'inset';

export interface BackSpec {
  mode: BackMode;
  materialId?: string;
  thicknessMm: number;
  /** Отступ накладной спинки от задней плоскости корпуса (внутрь/наружу). */
  recessMm: number;
}

export type FacadeMode = 'none' | 'overlay' | 'inset';

export interface FacadeSpec {
  mode: FacadeMode;
  count: number; // 0 при mode=none
  materialId?: string;
  /** Профиль: зазоры и наложение; ID из каталога. */
  profileId?: string;
  /** Рамочный фасад: рама + стекло. */
  frame?: {
    glassMaterialId: string;
    frameWidthMm: number;
    frameMaterialId: string;
  };
  /** Сторона петель: выводится из профиля, не угадывается моделью. */
  hingeSide?: 'left' | 'right' | 'double';
}

export interface DrawersSpec {
  /** Привязка к bay: без partitions bay один. */
  bayId: string;
  count: number;
  /** Область ящиков внутри bay, от низа корпуса. */
  positionFromBottomMm: number;
  heightMm: number;
  runnerProfileId: string; // только из каталога, подтверждённый
  materialId: string;
  facadeMaterialId?: string;
}

/** Пользовательская прямоугольная панель (расширяемость без кода). */
export interface CustomPanelSpec {
  id: string;
  name: string;
  role: 'shelf' | 'side' | 'top' | 'bottom' | 'back' | 'front' | 'divider' | 'loose';
  materialId: string;
  /** box в канонических координатах модуля; ровно одна ось = толщина. */
  box: { min: [number, number, number]; max: [number, number, number] };
  edges?: { side: 'x-' | 'x+' | 'y-' | 'y+' | 'z-' | 'z+'; materialId: string; t: number; w: number }[];
}

/** Штанга круглого сечения (R2). */
export interface RodSpec {
  id: string;
  name: string;
  diameterMm: number;
  materialId: string;
  axis: 'x' | 'y' | 'z';
  /** Отрезок оси: min/max по выбранной оси; остальные координаты — центр. */
  span: { axisMin: number; axisMax: number; center: [number, number, number] };
}

/** Защищённый объём: в него не попадают детали (коммуникации/техника). */
export interface ProtectedVolume {
  id: string;
  label: string;
  min: [number, number, number];
  max: [number, number, number];
}

export type ModuleTemplate = 'cabinet' | 'panel-set';

export interface FurnitureModule {
  id: ModuleId;
  name: string;
  category: string;
  template: ModuleTemplate;
  placement: ModulePlacement;
  dimensions: ModuleDimensions;
  carcass: CarcassSpec;
  shelves?: ShelvesSpec;
  partitions?: PartitionSpec[];
  back: BackSpec;
  facade?: FacadeSpec;
  drawers?: DrawersSpec[];
  customPanels?: CustomPanelSpec[];
  rods?: RodSpec[];
  protectedVolumes?: ProtectedVolume[];
}

export type Provenance = 'user' | 'workshop-default' | 'image-inferred' | 'derived';

export interface DecisionRecord {
  key: string;
  value: string;
  provenance: Provenance;
  note?: string;
}

export interface FurnitureSpec {
  schemaVersion: 1;
  projectId: ProjectId;
  revision: number;
  units: 'mm';
  workshopProfileId: string;
  catalogRevision: number;
  modules: FurnitureModule[];
  decisions: DecisionRecord[];
}

/** Пул ID, выданный backend'ом для addModule (furniture_context). */
export interface IdPool {
  moduleIds: ModuleId[];
}
