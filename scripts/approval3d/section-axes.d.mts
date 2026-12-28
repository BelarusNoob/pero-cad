import type { ZodType } from 'zod';
import type { ApprovalScene } from './geometry.mjs';

export interface SectionAxis {
  kind: 'doors' | 'drawers' | 'open';
  row: number;
  xMm: number[];
}

export interface SectionAxisReport extends SectionAxis {
  status: 'proposed' | 'confirmed';
  leftMm: number;
  rightMm: number;
  linkedRows: number[];
  pairSeams: number[];
}

export const sectionAxesSchema: ZodType<SectionAxis[]>;
export function mergeSectionAxes(previous?: SectionAxis[], patch?: SectionAxis[]): SectionAxis[] | undefined;
export function checkSectionAxes(
  recipe: unknown, scene: ApprovalScene, confirmed?: SectionAxis[],
  bounds?: ReadonlyMap<string, { min: readonly number[]; max: readonly number[] }>
): SectionAxisReport[];
