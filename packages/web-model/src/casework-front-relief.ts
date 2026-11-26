import { z } from 'zod';
import type { Module } from './spec.js';

const fraction = z.number().positive().max(.45);
const frontObservation = z.object({
  kind: z.enum(['drawers', 'doors']),
  count: z.number().int().min(1).max(12),
  arrangement: z.enum(['x', 'y']),
  relief: z.object({
    rings: z.number().int().min(1).max(8),
    style: z.enum(['stepped', 'v-groove', 'cove']),
    corners: z.enum(['square', 'rounded']),
    insetRatio: fraction.optional(),
    stepRatio: fraction.optional(),
    widthRatio: fraction.optional(),
  }).strict(),
  pull: z.object({
    kind: z.enum(['bar', 'knob']),
    section: z.enum(['round', 'rectangular']),
    orientation: z.enum(['horizontal', 'vertical']),
    lengthRatio: z.number().positive().max(.9),
    finish: z.enum(['brass', 'steel', 'black', 'wood', 'unclear']),
  }).strict().optional(),
  basis: z.string().trim().min(8).max(220),
}).strict();
export const profiledFrontSchema = frontObservation.refine(front => front.kind !== 'doors' || front.arrangement === 'x');
export const profiledFrontPartsSchema = frontObservation.partial();

export type ProfiledFront = z.infer<typeof profiledFrontSchema>;
const point = z.tuple([z.number(), z.number()]);
export const facadeQuadSchema = z.tuple([point, point, point, point]);
const sourceCoordinate = z.number().int().min(0).max(1000);
const sourceFaceBox = z.tuple([sourceCoordinate, sourceCoordinate, sourceCoordinate, sourceCoordinate])
  .refine(([left,top,right,bottom])=>left<right&&top<bottom);
export const locatedProfiledFrontSchema = z.object({
  image: z.number().int().positive(),
  regions: z.array(z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()])).min(1).max(3),
  features: profiledFrontSchema,
  facadeQuad: facadeQuadSchema.optional(),
  targetFaces: z.array(sourceFaceBox).min(1).max(12).optional(),
  ringEvidence: z.enum(['visual-reading', 'rectified-image', 'brief']).optional(),
}).strict();
export type LocatedProfiledFront = z.infer<typeof locatedProfiledFrontSchema>;

export const decorativeFacadeRequested = (text: string) => text.split(/[.;!?\n]/u).some(line =>
  /фрез[еи]р|резн\p{L}*\s+(?:фасад|фронт)|\b(?:milled|routed|carved)\s+(?:front|facade)/iu.test(line) &&
  /фасад|пояс|фронт|front|facade/iu.test(line) &&
  !/без\s+фрез|не\s+фрез|фрез[еи]р\p{L}*\s+(?:закрыт\p{L}*\s+|скрыт\p{L}*\s+)?(?:ручк|захват)|(?:ручк|захват)\p{L}*\s+фрез[еи]р/iu.test(line));

/** Convert visible face proportions to a machinable draft while leaving the section as an estimate. */
export function facadeMilling(observation: ProfiledFront['relief'], width: number, height: number, stock: number): NonNullable<Module['frontMilling']> {
  const shorter = Math.min(width, height);
  const pitch = Math.min(shorter * (observation.stepRatio ?? .12), shorter * .36 / observation.rings);
  const half = Math.max(1, Math.min(shorter * (observation.widthRatio ?? .076) / 2, (pitch - .5) / 2));
  const inset = Math.max(half + 2, Math.min(shorter * (observation.insetRatio ?? .13), shorter * .43 - (observation.rings - 1) * pitch - half));
  const depth = Math.min(stock * .24, half * .48);
  const profile: NonNullable<Module['frontMilling']>['profile'] = observation.style === 'stepped'
    ? [[-half, 0], [-half * .72, depth * .22], [-half * .43, depth * .22], [-half * .40, depth],
        [half * .42, depth], [half * .64, depth * .4], [half, 0]]
    : observation.style === 'v-groove' ? [[-half, 0], [0, depth], [half, 0]] :
      [[-half, 0], [-half * .55, depth * .8], [0, depth], [half * .55, depth * .8], [half, 0]];
  const spacing=Math.max(half*2+.3,pitch);
  // The inner edge of the tool must still trace a positive-radius arc at the corner.
  const cornerRadius=observation.corners==='square'?0:Math.max(half+1,Math.min(pitch*.5,shorter*.048));
  return { count:observation.rings, inset, spacing, cornerRadius, face:'min', profile };
}
