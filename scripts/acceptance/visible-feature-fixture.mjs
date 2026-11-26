import { readFile } from 'node:fs/promises';
import { z } from 'zod';

const value = z.number().finite();
const positive = value.positive();
const count = z.number().int().min(1);
const name = z.string().min(1);
const point = z.tuple([value, value]);
const dimensions = z.tuple([value, value, value]);
const interval = point.refine(([min, max]) => min < max, 'Expected a non-empty interval.');
const polygon = z.array(point).min(3);
const matrixRow = z.tuple([value, value, value, value]);
const camera = z.tuple([matrixRow, matrixRow, matrixRow]);
const projection = z.object({
  imageSize: z.object({ width: count, height: count }).strict(),
  fitLongSide: count, checkLongSide: count.min(256).max(2048),
  fitLandmarkIds: z.array(name).min(1), contours: z.array(polygon).min(1), ignored: z.array(polygon).optional(),
  exteriorOnly: z.boolean().optional(),
  heldOut: z.array(z.object({ id: name, imagePx: point, partRole: name.optional(), edge: z.literal('crease').optional() }).strict()).min(1),
}).strict();
const fixedProjection = projection.extend({ camera });
const type = { version: z.literal(1), sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u), scope: name };
const surface = z.object({ id: name, roles: z.array(name).min(1).optional(), name: name.optional(),
  axis: z.enum(['x', 'y']), face: z.enum(['min', 'max']), pixel: value }).strict()
  .refine(mark => mark.name || mark.roles, 'A visible mark must identify a part.');

export const visibleFeatureFixtureSchema = z.discriminatedUnion('kind', [
  z.object({ ...type, kind: z.literal('projection'), projection: fixedProjection }).strict(),
  z.object({ ...type, kind: z.literal('partition'), horizontalReferencePx: interval, verticalReferencePx: interval,
    marks: z.array(z.tuple([z.enum(['slat', 'bead']), value])).min(3), lightingPx: z.array(z.array(value).min(1)).min(1),
    counts: z.object({ slats: count, axes: count, inserts: count, led: count, perColumn: count }).strict(),
    kelvin: count }).strict(),
  z.object({ ...type, kind: z.literal('seated-cabinet'), projection: fixedProjection,
    surfaceMarks: z.array(surface).min(1), hookLandmarksPx: z.array(z.array(point).min(1)).min(1),
    datumExtentPx: positive, frontRoles: z.array(name).min(1),
    motions: z.object({ door: count, drawer: count }).strict() }).strict(),
  z.object({ ...type, kind: z.literal('rounded-drawers'), projection,
    frontDatumPx: z.object({ left: value, right: value, bottom: value }).strict(),
    drawerBankX: interval, drawerGapBandsPx: z.array(interval).min(2),
    scaleReference: z.object({ label: name, heightMm: positive, widthMm: positive,
      observedHeightPx: interval, observedBodyWidthPx: interval, enclosingHandleWidthPx: interval,
      basis: name }).strict().optional() }).strict(),
]);

export async function readVisibleFeatureFixture(path) {
  return visibleFeatureFixtureSchema.parse(JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/u, '')));
}

const acceptedCard = z.object({ width: positive, height: positive, depth: positive, originMm: dimensions.optional() });
export function readAcceptedDimensions(card) {
  const rows = card?.groups?.find(group => group.id === 'product')?.dimensions;
  const fromCard = Object.fromEntries(['width', 'height', 'depth'].map(axis =>
    [axis, rows?.find(row => row.id === axis)?.valueMm ?? card?.[axis]]));
  return acceptedCard.parse({ ...fromCard, originMm: card?.originMm });
}
