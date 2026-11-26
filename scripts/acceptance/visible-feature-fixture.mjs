import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { mullionDatumSha256 } from './kitchen-glazing-datum.mjs';

const value = z.number().finite();
const positive = value.positive();
const count = z.number().int().min(1);
const name = z.string().min(1);
const point = z.tuple([value, value]);
const quad = z.tuple([point, point, point, point]);
const dimensions = z.tuple([value, value, value]);
const interval = point.refine(([min, max]) => min < max, 'Expected a non-empty interval.');
const polygon = z.array(point).min(3);
const matrixRow = z.tuple([value, value, value, value]);
const camera = z.tuple([matrixRow, matrixRow, matrixRow]);
const sourceHash = z.string().regex(/^[a-f0-9]{64}$/u);
const imageSize = z.object({ width: count, height: count }).strict();
const projection = z.object({
  imageSize,
  fitLongSide: count, checkLongSide: count.min(256).max(2048),
  fitLandmarkIds: z.array(name).min(1), contours: z.array(polygon).min(1), ignored: z.array(polygon).optional(),
  exteriorOnly: z.boolean().optional(),
  heldOut: z.array(z.object({ id: name, imagePx: point, partRole: name.optional(), edge: z.literal('crease').optional() }).strict()).min(1),
}).strict();
const fixedProjection = projection.extend({ camera });
const type = { version: z.literal(1), sourceSha256: sourceHash, scope: name };
const surface = z.object({ id: name, roles: z.array(name).min(1).optional(), name: name.optional(),
  axis: z.enum(['x', 'y']), face: z.enum(['min', 'max']), pixel: value }).strict()
  .refine(mark => mark.name || mark.roles, 'A visible mark must identify a part.');

const parcel = {
  kind: z.literal('casework-parcel'), index: z.number().int().nonnegative(), count: count.min(2),
  minSeparationMm: positive, originPx: point, referenceSpanPx: z.tuple([positive, positive]),
  referenceSpanMm: z.tuple([positive, positive]),
};
const frame = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('fixed'), camera, partRoles: z.array(name).min(1).optional() }).strict(),
  z.object({ ...parcel, parts: z.enum(['stock', 'front-envelope', 'mirrors']) }).strict(),
  z.object({ kind: z.literal('kitchen-plane'), parts: z.enum(['upper-glass', 'sink-fronts']),
    quad, ignoreUnit: z.array(polygon).optional() }).strict(),
]);
const stamp = {
  id: name, sourceSha256: sourceHash, required: z.boolean(),
};
const regionStamps = z.array(z.object({ ...stamp, measurement: z.enum(['projection', 'horizontal-line']) }).strict()).min(2);
const region = { ...stamp, scope: name };
const calibratedMullions = z.object({
  sourceDatum: z.object({ version: z.literal(1), sourceSha256: sourceHash, frontQuad: quad, legacyQuad: quad,
    markersPx: z.tuple([point, point]) }).strict(),
  datumSha256: sourceHash, fractions: z.tuple([positive.max(1), positive.max(1)]),
  tolerance: positive.max(.02),
}).strict();
const visibleRegion = z.discriminatedUnion('measurement', [
  z.object({ ...region, measurement: z.literal('projection'), frame,
    projection: projection.extend({ partExteriorsOnly: z.boolean().optional() }),
    horizontalExtentPx: positive.optional(), verticalExtentPx: positive.optional(),
    calibratedMullions: calibratedMullions.optional() }).strict(),
  z.object({ ...region, measurement: z.literal('horizontal-line'), frame: z.object(parcel).strict(),
    imageSize, feature: z.enum(['flap-joint', 'top-edge']), pointsXPx: z.array(value).min(2), levelYPx: value,
    verticalExtentPx: positive }).strict(),
]);

export const describeVisibleRegions = fixture =>
  fixture.regions.map(({ id, sourceSha256, required, measurement }) => ({ id, sourceSha256, required, measurement }));

export function verifyVisibleRegionDeclaration(fixture, advertised, sourceHashes, features = []) {
  const engineeringMullions = features.filter(feature => feature.type === 'seams' && feature.sourceDatum);
  if (fixture.kind !== 'multi-region') {
    assert.equal(advertised, undefined, 'A legacy visible proof cannot declare multi-region coverage.');
    assert.equal(engineeringMullions.length, 0, 'The physical mullion criterion needs a registered optical proof.');
    return;
  }
  assert.deepEqual(describeVisibleRegions(fixture), regionStamps.parse(advertised),
    'The multiregion proof does not cover exactly the signed regions.');
  assert.ok(fixture.regions.every(region => sourceHashes.includes(region.sourceSha256)),
    'A visible region does not refer to an original attachment.');
  assert.deepEqual(fixture.regions.flatMap(region => region.calibratedMullions ?? []),
    engineeringMullions.map(({ sourceDatum, datumSha256, fractions, tolerance }) => ({ sourceDatum, datumSha256, fractions, tolerance })),
    'The optical and engineering records use different mullion datums.');
}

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
  z.object({ ...type, kind: z.literal('multi-region'), regions: z.array(visibleRegion).min(2) }).strict(),
]).superRefine((fixture, context) => {
  if (fixture.kind !== 'multi-region') return;
  const { sourceSha256, regions } = fixture;
  if (new Set(regions.map(region => region.id)).size !== regions.length ||
      !regions.some(region => region.required && region.measurement === 'projection') ||
      !regions.some(region => region.sourceSha256 === sourceSha256))
    context.addIssue({ code: 'custom', message: 'Expected unique regions, a required projection and a referenced primary source.' });
  for (const region of regions) {
    const { frame, calibratedMullions: measure } = region;
    if (frame.kind === 'casework-parcel' && frame.index >= frame.count)
      context.addIssue({ code: 'custom', message: 'The selected parcel is outside the signed section count.' });
    if (measure && (!region.required || frame.kind !== 'kitchen-plane' || frame.parts !== 'upper-glass' ||
        measure.sourceDatum.sourceSha256 !== region.sourceSha256 ||
        JSON.stringify(measure.sourceDatum.frontQuad) !== JSON.stringify(frame.quad) ||
        mullionDatumSha256(measure.sourceDatum) !== measure.datumSha256))
      context.addIssue({ code: 'custom', message: 'The calibrated mullions need the same signed outer frame and original source.' });
  }
});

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
