import type { ApprovalScene } from './geometry.mjs';

export interface ApprovalSpec {
  name: string;
  size: ApprovalScene['size'];
  dimensionSources?: Partial<ApprovalScene['dimensionSources']>;
  assumptions?: string[];
  questions?: string[];
  materials?: ApprovalScene['materials'];
  cabinets?: unknown[];
  parts?: unknown[];
  overrides?: Record<string, { material?: string; grain?: string; radius?: number }>;
}
export function parseSpec(input: unknown): ApprovalSpec;
export function sceneErrors(value: unknown): string[];
