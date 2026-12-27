import type { ZodType } from 'zod';
import type { ApprovalScene } from './geometry.mjs';

type Vector = [number, number, number];
export type DimensionAnchor = { part: string; edge: 'min' | 'max' } | { seam: [string, string] };
export interface ControlDimension {
  id: string;
  label: string;
  source: 'drawing' | 'confirmed' | 'calculated';
  axis: 'x' | 'y' | 'z';
  from: DimensionAnchor;
  to: DimensionAnchor;
  mm: number;
}
export interface MeasuredControlDimension extends ControlDimension {
  actualMm: number;
  deltaMm: number;
  start: Vector;
  end: Vector;
}
export const controlDimensionsSchema: ZodType<ControlDimension[]>;
export function measureControlDimensions(
  scene: ApprovalScene, boundsById?: ReadonlyMap<string, { min: Vector; max: Vector }>
): MeasuredControlDimension[];
export function assertControlDimensionsPreserved(
  before: { controlDimensions?: unknown }, after: { controlDimensions?: unknown }
): void;
