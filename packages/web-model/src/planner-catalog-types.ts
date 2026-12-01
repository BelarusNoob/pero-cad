export type PlannerTemplateId = 'base-door' | 'base-drawers' | 'sink-base' | 'appliance-base' |
  'wall-door' | 'tall-pantry' | 'corner-filler';

export interface PlannerDimensions {
  widthMm: number;
  heightMm: number;
  depthMm: number;
}

export interface PlannerTemplate {
  readonly id: PlannerTemplateId;
  readonly version: 1;
  readonly name: string;
  readonly group: 'lower' | 'upper' | 'tall' | 'filler';
  readonly defaults: Readonly<PlannerDimensions>;
  readonly min: Readonly<PlannerDimensions>;
  readonly max: Readonly<PlannerDimensions>;
}
