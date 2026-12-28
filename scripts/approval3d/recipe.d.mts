import type { ApprovalSpec } from './geometry-schema.mjs';
import type { CarcassMember } from './geometry.mjs';

export function recipeSpec(input: unknown): ApprovalSpec;
export function recipeSpec(input: unknown, carcass?: CarcassMember[]): ApprovalSpec;
