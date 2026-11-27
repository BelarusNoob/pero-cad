import type { DimensionedView } from './fast-drawing.js';
import type { CaseworkDepthDatum } from './dimensions.js';
import type { FastPerception } from './fast-perception.js';
import type { PhotoDimensionPerception } from './photo-dimension-perception.js';
import type { SourceNote } from './reference-context.js';
import type { Vec3, WebSpec } from './spec.js';
import type { ReviewRecipeSnapshot } from './dimension-recipe.js';
import type { CompoundPhotoPlan } from './compound-design.js';

export type DimensionSource = 'measured' | 'estimated' | 'assumed' | 'user';

export interface DimensionValue {
  id: string;
  label: string;
  valueMm: number;
  source: DimensionSource;
  basis: string;
  /** Stored on the server so replacing an anchor recalculates its dependent dimensions. */
  scale?: { anchorId: string; factor: number; optical?: { scope: 'visible-width'; sourceImage: number } };
}

export function visiblePhotoWidthBasis(heightMm: number, sourceImage: number) {
  return `По высоте ${heightMm} мм и видимому участку фасада на фото №${sourceImage}. ` +
    'Боковой край обрезан. Для эскиза предложена ширина показанной части, за границей кадра изделие может продолжаться.';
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
type PixelBox = [number, number, number, number];
export type MeasuredHandleSide = 'left' | 'right';
export interface MeasuredHandleReview {
  image: number;
  pixelSize: { width: number; height: number };
  unit: string;
  location?: string;
  kind: 'bar' | 'edge' | 'knob';
  sameFinish?: boolean;
  hint: PixelBox;
  leaves: { side: MeasuredHandleSide; faceIndex: number; bbox: PixelBox }[];
  choices: { side: MeasuredHandleSide; faceIndex: number; bbox: PixelBox }[];
  resolution?: { method: 'reply' | 'closeup'; side: MeasuredHandleSide; image: number };
}
export type DimensionReviewSnapshot = Context & (
  | { kind:'partition'; perception:PhotoDimensionPerception }
  | { kind:'casework'; layout:FastPerception; views:DimensionedView[]; bindings:DimensionBinding[]; depthDatum?:CaseworkDepthDatum;
      closurePlacement?:'measured-slots'; requestText?:string; measuredHandle?:MeasuredHandleReview;
      perception?:Extract<PhotoDimensionPerception,{kind:'cabinet'}> }
  | { kind:'component'; spec:WebSpec; bindings:{row:string;partId:string;axis:'uSize'|'vSize'|'thickness'}[] }
  | { kind:'compound'; plan:CompoundPhotoPlan }
  | { kind:'recipe'; recipe:ReviewRecipeSnapshot; perception?:PhotoDimensionPerception }
  | { kind:'general'; spec:WebSpec; extents:Vec3; perception?:PhotoDimensionPerception }
);
export interface DimensionReviewDraft {
  groups: DimensionGroup[];
  snapshot: DimensionReviewSnapshot;
  /** Original attachment digests in the order of the saved source IDs. Older proposals have IDs only. */
  sourceHashes?: string[];
}
export interface DimensionReviewCommand {
  action: 'prepare' | 'confirm' | 'decline' | 'revise';
  draft?: DimensionReviewDraft;
}
