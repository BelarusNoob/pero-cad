import type { ApprovalSpec } from './geometry-schema.mjs';

export interface RoundCaseOptions {
  drawerCount: number;
  base: 'legs' | 'plinth' | 'none';
  baseHeight: number;
  tips: boolean;
  handle: 'knob' | 'none';
  pullProjection: number;
  rim: boolean;
  frontAngle: number;
  gap: number;
  wood: boolean;
  bodyColor: string;
  topColor: string;
  frontColor: string;
  legColor: string;
  hardwareColor: string;
}

export interface RoundCaseRecipe extends RoundCaseOptions {
  kind: 'round';
  name: string;
  size: ApprovalSpec['size'];
  depthToBody: true;
  dimensionSources: NonNullable<ApprovalSpec['dimensionSources']>;
  confirmedBodyDepth?: number;
  confirmedFrontDepth?: number;
  confirmedOverallDepth?: number;
  view: NonNullable<ApprovalSpec['view']>;
  assumptions: string[];
  questions: string[];
}

export function isRoundCase(value: unknown): value is { kind: 'round' };
export function normalizeRoundCase(value: unknown): RoundCaseRecipe;
export function roundCaseSpec(recipe: unknown): ApprovalSpec;
