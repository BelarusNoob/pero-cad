import type { ApprovalSpec } from './geometry-schema.mjs';
import type { CarcassMember } from './geometry.mjs';
import type { SectionAxis } from './section-axes.mjs';

export function recipeSpec(input: unknown): ApprovalSpec;
export function recipeSpec(input: unknown, carcass?: CarcassMember[]): ApprovalSpec;
export function recipeSections(input: unknown): {
  spec: ApprovalSpec;
  members: CarcassMember[];
  rows: Array<{
    cabinetId: string;
    kind: SectionAxis['kind'];
    linkedRows: number[];
    pairSeams: number[];
    seamCount: number;
    gap: number;
    xMm?: number[];
  }>;
};
