import type { DimensionedView } from './fast-drawing.js';
import type { FastPerception } from './fast-perception.js';
import type { PhotoDimensionPerception } from './photo-dimension-perception.js';
import type { SourceNote } from './reference-context.js';
import type { Vec3, WebSpec } from './spec.js';
import type { ReviewRecipeSnapshot } from './dimension-recipe.js';

export type DimensionSource = 'measured' | 'estimated' | 'assumed' | 'user';

export interface DimensionValue {
  id: string;
  label: string;
  valueMm: number;
  source: DimensionSource;
  basis: string;
  /** Stored on the server so replacing an anchor recalculates its dependent dimensions. */
  scale?: { anchorId: string; factor: number };
}

export interface DimensionGroup {
  id: string;
  label: string;
  dimensions: DimensionValue[];
}

type Context = { brief: string; notes: SourceNote[]; imageSizes: {width:number;height:number}[]; engineeringSkillVersion?:string };
export type DimensionBinding =
  | { row: string; kind: 'block'; id: string; axis: 'widthMm' | 'heightMm' | 'depthMm' | 'plinthMm' }
  | { row: string; kind: 'accessory'; id: string; axis: 'widthMm' | 'heightMm' | 'depthMm' | 'thicknessMm' | 'slatWidthMm' | 'slatPitchMm' };
export type DimensionReviewSnapshot = Context & (
  | { kind:'partition'; perception:PhotoDimensionPerception }
  | { kind:'casework'; layout:FastPerception; views:DimensionedView[]; bindings:DimensionBinding[]; depthDatum?:'closed-panels';
      perception?:Extract<PhotoDimensionPerception,{kind:'cabinet'}> }
  | { kind:'component'; spec:WebSpec; bindings:{row:string;partId:string;axis:'uSize'|'vSize'|'thickness'}[] }
  | { kind:'recipe'; recipe:ReviewRecipeSnapshot; perception?:PhotoDimensionPerception }
  | { kind:'general'; spec:WebSpec; extents:Vec3; perception?:PhotoDimensionPerception }
);
export interface DimensionReviewDraft {
  groups: DimensionGroup[];
  snapshot: DimensionReviewSnapshot;
}
export interface DimensionReviewCommand {
  action: 'prepare' | 'confirm' | 'decline' | 'revise';
  draft?: DimensionReviewDraft;
}
