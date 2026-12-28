import type { ApprovalScene } from './geometry.mjs';

export const minPolarAngle: number;
export function initialView(scene: Pick<ApprovalScene, 'size' | 'view'>): NonNullable<ApprovalScene['view']>;
