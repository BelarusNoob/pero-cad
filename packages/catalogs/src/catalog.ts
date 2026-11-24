/* Каталог материалов/кромок/профилей: разрешённые IDs с версиями и статусами
 * проверки. AI выбирает существующий ID; несуществующий блокирует
 * технологический режим (ТЗ 6.6).
 */

export interface MaterialRecord {
  id: string;
  revision: number;
  displayName: string;
  nativeName: string;
  kind: 'board' | 'back' | 'glass' | 'metal' | 'rod';
  thicknessMm: number;
  sheetLimits?: { widthMm: number; heightMm: number };
  grainPolicy?: 'irrelevant' | 'twoWay' | 'oneWay';
  source: 'builtin' | 'imported' | 'user-confirmed';
  nativeMappingVerifiedAt?: string | null;
}

export interface EdgeRecord extends Omit<MaterialRecord, 'thicknessMm'> {
  thicknessMm: number;
  widthMm: number;
  /** Правило компенсации: уменьшать ли деталь в ядре на толщину кромки. */
  compensation: 'core-shrink' | 'clip-panel' | 'none-verified';
}

export interface RunnerProfile {
  id: string;
  displayName: string;
  sideGapMm: number; // зазор ящика по бокам проёма (на сторону)
  backReserveMm: number; // резерв сзади
  mountingLengthMm: number;
  bottomOffsetMm: number; // положение дна от низа ящика
  verified: boolean;
}

export interface FacadeProfile {
  id: string;
  displayName: string;
  frontGapMm: number; // зазор по контуру
  middleGapMm: number; // срединный зазор между створками
  overlayDepthMm: number; // наложение фасада на корпус по глубине
  minPanelThicknessMm: number;
  maxPanelThicknessMm: number;
  hingeSideDefault: 'left' | 'right' | 'double';
  verified: boolean;
}

export interface CatalogRevision {
  revision: number;
  materials: Record<string, MaterialRecord>;
  edges: Record<string, EdgeRecord>;
  runners: Record<string, RunnerProfile>;
  facades: Record<string, FacadeProfile>;
}

/** Стартовый каталог R1: только проверенные_builtin позиции. */
export function builtinCatalog(): CatalogRevision {
  return {
    revision: 1,
    materials: {
      'board-16': {
        id: 'board-16', revision: 1, displayName: 'ДСП 16 мм', nativeName: 'ДСП 16',
        kind: 'board', thicknessMm: 16, source: 'builtin',
      },
      'back-3': {
        id: 'back-3', revision: 1, displayName: 'ХДФ 3 мм', nativeName: 'ХДФ 3',
        kind: 'back', thicknessMm: 3, source: 'builtin',
      },
    },
    edges: {},
    runners: {},
    facades: {},
  };
}

export function catalogLookup(cat: CatalogRevision): {
  thicknessOf: (materialId: string) => number;
  exists: (materialId: string) => boolean;
} {
  return {
    thicknessOf: (id) => {
      const m = cat.materials[id];
      if (!m) throw new Error(`материал ${id} отсутствует в каталоге (ревизия ${cat.revision})`);
      return m.thicknessMm;
    },
    exists: (id) => Boolean(cat.materials[id]),
  };
}
