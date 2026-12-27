import type { ApprovalScene } from './geometry.mjs';

type Measurements = Pick<ApprovalScene, 'size' | 'dimensionSources'> & Partial<Pick<ApprovalScene, 'parts'>>;

export function sizeLabels(input: Measurements):
  Array<{ assumed: boolean; value: string; label: string; start: number; end: number; note?: string }>;
