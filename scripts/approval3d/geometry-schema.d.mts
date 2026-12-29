import type { ApprovalScene } from './geometry.mjs';
export { controlDimensionsSchema } from './geometry-controls.mjs';

export interface ApprovalSpec {
  name: string;
  size: ApprovalScene['size'];
  view?: ApprovalScene['view'];
  dimensionSources?: Partial<ApprovalScene['dimensionSources']>;
  controlDimensions?: ApprovalScene['controlDimensions'];
  assumptions?: string[];
  questions?: string[];
  materials?: ApprovalScene['materials'];
  cabinets?: unknown[];
  parts?: unknown[];
  motions?: ApprovalScene['motions'];
  overrides?: Record<string, { material?: string; grain?: string; radius?: number }>;
}
export function parseSpec(input: unknown): ApprovalSpec;
export function sceneErrors(value: unknown): string[];
