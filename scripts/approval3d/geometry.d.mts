import type { ControlDimension, MeasuredControlDimension } from './geometry-controls.mjs';

type Vector = [number, number, number];
export type Sources = Record<'width' | 'height' | 'depth', 'assumed' | 'confirmed' | 'calculated'>;
export interface ApprovalScene {
  name: string;
  size: Vector;
  view?: { azimuth: number; elevation: number };
  dimensionSources: Sources;
  controlDimensions?: ControlDimension[];
  assumptions: string[];
  questions: string[];
  parts: Array<{
    id: string;
    name: string;
    size: Vector;
    center: Vector;
    material: string;
    grain?: 'x' | 'y' | 'z';
    motion?: string;
    rotation?: Vector;
    shape?: 'box' | 'sphere' | 'cylinder' | 'prism';
    radius?: number;
    outline?: Array<[number, number]>;
    role?: 'handle';
  }>;
  motions: Array<{ id: string; name: string } & (
    { kind: 'slide'; delta: Vector } | { kind: 'hinge'; pivot: Vector; angle: number }
  )>;
  materials: Record<string, {
    color: string;
    name?: string;
    texture?: 'wood' | 'plain' | 'metal' | 'glass' | 'stone';
    roughness?: number;
  }>;
}
export interface CarcassMember {
  cabinetId: string;
  partId: string;
  role: 'left' | 'right' | 'top' | 'base' | 'divider' | 'horizontal' | 'shelf';
  axis: 0 | 1;
}
export function compile(spec: unknown): ApprovalScene;
export function compile(spec: unknown, carcass?: CarcassMember[]): ApprovalScene;
export function overallSize(scene: ApprovalScene): Vector;
export function inspect(scene: ApprovalScene): {
  ok: boolean;
  errors: string[];
  warnings: string[];
  controlDimensions?: MeasuredControlDimension[];
  bodySize?: Vector;
  overallSize?: Vector;
};
