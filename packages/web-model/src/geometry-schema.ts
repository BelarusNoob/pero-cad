import { z } from 'zod';

export const vec2 = z.tuple([z.number().finite(), z.number().finite()]);
export const scalar = z.number().finite();
export const vec3 = z.tuple([scalar, scalar, scalar]);
export const quaternion = z.tuple([scalar, scalar, scalar, scalar]);
export const coordinate = z.number().finite().min(-30000).max(30000);
export const size = z.number().finite().positive().max(12000);
export const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
export const title = z.string().trim().min(1).max(140);
export const segment = z.discriminatedUnion('type', [
  z.object({ type: z.literal('line'), start: vec2, end: vec2 }).strict(),
  z.object({
    type: z.literal('arc'), start: vec2, end: vec2, center: vec2, clockwise: z.boolean(),
  }).strict(),
  z.object({ type: z.literal('circle'), center: vec2, radius: size }).strict(),
]);
export const planeSchema = z.enum(['xy', 'xz', 'yz']);
export const face = z.enum(['min', 'max']);
export const millingSchema = z.object({
  id, name: title, face,
  boundary: z.literal('edge-open').optional().describe('Выборка с преднамеренным выходом через один прямой наружный торец.'),
  path: z.array(segment).min(1).max(120),
  profile: z.array(vec2).min(3).max(32),
}).strict();
export const hole = z.object({
  center: vec2,
  diameter: z.number().finite().positive().max(1000),
  depth: size,
  face,
}).strict();
