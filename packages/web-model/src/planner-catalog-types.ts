export const legacyPlannerTemplateIds = ['base-door', 'base-drawers', 'sink-base', 'appliance-base',
  'wall-door', 'tall-pantry', 'corner-filler'] as const;
export type PlannerLegacyTemplateId = (typeof legacyPlannerTemplateIds)[number];

const storageTemplateIds = [
  'base-cargo', 'wall-top-flap', 'tall-oven-stack',
  'wardrobe-long-hang', 'wardrobe-double-hang', 'wardrobe-split', 'wardrobe-drawers', 'wardrobe-mirror',
  'wardrobe-loft', 'wardrobe-open-dressing',
  'chest-double', 'chest-drawer-door', 'chest-open-niche',
  'hall-flap-shoes', 'hall-open-shoes', 'hall-bench', 'hall-bench-drawer', 'hall-side-by-side',
] as const;

export type PlannerStorageTemplateId = (typeof storageTemplateIds)[number];
export type PlannerTemplateId = PlannerLegacyTemplateId | PlannerStorageTemplateId |
  'base-open' | 'base-cooktop' | 'base-deep-drawers' | 'wall-open' | 'wall-glazed' |
  'chest-four' | 'chest-five' | 'bookcase-closed-back' | 'shelves-grid' | 'shelves-staggered' |
  'shelves-open-divider' | 'shelves-wall-hollow';

export type PlannerTemplateGroup = 'lower' | 'upper' | 'tall' | 'filler' | 'wardrobes' | 'dressers' | 'shelves' | 'hallway';

export function isPlannerStorageTemplate(id: PlannerTemplateId): id is PlannerStorageTemplateId {
  return storageTemplateIds.some(candidate => candidate === id);
}

export interface PlannerDimensions {
  widthMm: number;
  heightMm: number;
  depthMm: number;
}

export interface PlannerBlockPose {
  x: number;
  y: number;
  z: number;
  yaw: 0 | 90 | 180 | 270;
}

export interface PlannerTemplate {
  readonly id: PlannerTemplateId;
  readonly version: 1;
  readonly name: string;
  readonly group: PlannerTemplateGroup;
  readonly defaults: Readonly<PlannerDimensions>;
  readonly min: Readonly<PlannerDimensions>;
  readonly max: Readonly<PlannerDimensions>;
  readonly aliases?: readonly string[];
  readonly defaultElevationMm?: number;
}
