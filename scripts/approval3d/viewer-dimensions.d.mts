import type { ApprovalScene } from './geometry.mjs';

export function sizeLabels(input: Pick<ApprovalScene, 'size' | 'dimensionSources'>):
  Array<{ assumed: boolean; value: string; label: string }>;
