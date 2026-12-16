export type PlannerFurnitureFamily = 'oven' | 'sink' | 'drawers' | 'doors' | 'wardrobe' | 'shelves' | 'bench' | 'open' | 'glazed' | 'pantry';

export interface PlannerMeasuredFurnitureItem {
  name: string;
  family: PlannerFurnitureFamily;
  templateId?: string;
  widthMm: number;
  heightMm?: number;
  depthMm?: number;
}

export interface PlannerMeasuredFurnitureRow {
  wall: string;
  offsetMm: number;
  elevationMm?: number;
  items: PlannerMeasuredFurnitureItem[];
}

export interface PlannerReferenceStyle {
  category: 'wood' | 'plain' | 'stone' | 'concrete_metal';
  tone?: 'light' | 'medium' | 'dark';
  material?: string;
  color?: string;
}

export type PlannerFurnitureVisionAnswer =
  | { kind: 'layout'; rows: PlannerMeasuredFurnitureRow[]; style?: PlannerReferenceStyle }
  | import('./clarification.js').PlannerClarification;
