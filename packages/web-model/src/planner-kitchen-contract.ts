import { z } from 'zod';
import type { PlannerBlockInstance } from './planner-layout-types.js';
import { walls, type Wall } from './planner-room-schema.js';

const length = z.number().finite().positive().max(30_000);
const kitchenRoleIds = ['base-door', 'base-drawers', 'sink-base', 'appliance-base', 'tall-pantry', 'corner-filler'] as const;
export const plannerKitchenTemplateIds: ReadonlySet<string> = new Set([...kitchenRoleIds, 'wall-door']);
const role = z.object({
  templateId: z.enum(kitchenRoleIds),
  widthMm: length.optional(),
}).strict();
const leg = z.object({
  wall: z.enum(walls),
  lengthMm: length,
  offsetMm: z.number().finite().min(0).max(30_000).optional(),
  roles: z.array(role).min(1).max(24),
  upperCount: z.number().int().min(0).max(6).optional(),
}).strict();
const lowerSize = {
  lowerHeightMm: z.number().finite().min(750).max(1000).optional(),
  lowerDepthMm: z.number().finite().min(450).max(750).optional(),
};

export const plannerKitchenIntentSchema = z.discriminatedUnion('shape', [
  z.object({ shape: z.literal('straight'), legs: z.tuple([leg]), ...lowerSize }).strict(),
  z.object({ shape: z.literal('corner'), legs: z.tuple([leg, leg]), ...lowerSize }).strict(),
]);

export type PlannerKitchenIntent = z.infer<typeof plannerKitchenIntentSchema>;
export type PlannerKitchenLegIntent = z.infer<typeof leg>;
export type PlannerKitchenLayout = {
  shape: PlannerKitchenIntent['shape'];
  legs: { wall: Wall; lengthMm: number; offsetMm: number; reservedMm: number }[];
  blocks: PlannerBlockInstance[];
};
