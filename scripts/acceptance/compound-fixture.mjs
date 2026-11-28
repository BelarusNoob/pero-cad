import assert from 'node:assert/strict';
import { z } from 'zod';

const number = z.number().finite();
const name = z.string().min(1);
const count = z.number().int().nonnegative();
const positiveCount = count.min(1);
const point = z.tuple([number, number]);
const worldPoint = z.tuple([number, number, number]);
const cameraRow = z.tuple([number, number, number, number]);
const interval = point.refine(([min, max]) => min <= max);
const intervals = z.tuple([interval.nullable(), interval.nullable(), interval.nullable()]);
const box = z.object({ min: worldPoint, max: worldPoint }).strict()
  .refine(({ min, max }) => min.every((value, axis) => value < max[axis]));
const selector = z.object({ center: intervals.optional(), size: intervals.optional() }).strict();
const assembly = z.object({
  id: name, select: selector, count: z.tuple([count, positiveCount]),
  min: intervals.optional(), max: intervals.optional(), size: intervals.optional(),
}).strict();
const relation = z.object({
  id: name, from: name, to: name, kind: z.enum(['gap', 'overlap']),
  axis: z.union([z.literal(0), z.literal(1), z.literal(2)]), mm: interval,
}).strict();
const polygon = z.array(point).min(3);
const view = z.object({
  sourceSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  imageSize: z.object({ width: positiveCount, height: positiveCount }).strict(),
  camera: z.tuple([cameraRow, cameraRow, cameraRow]),
  fitLongSide: positiveCount, checkLongSide: positiveCount.min(256).max(2048),
  fitLandmarkIds: z.array(name).min(1),
  regions: z.array(z.object({
    id: name,
    assemblies: z.array(name).min(1).optional(),
    contours: z.array(polygon).min(1),
    ignored: z.array(polygon).optional(),
    heldOut: z.array(z.object({ id: name, imagePx: point }).strict()).min(1),
  }).strict()).min(1),
}).strict();

const unique = values => new Set(values).size === values.length;

export const compoundFixtureSchema = z.object({
  version: z.literal(1), assemblies: z.array(assembly).min(1),
  relations: z.array(relation).optional(),
  disjoint: z.array(z.tuple([name, name])).optional(),
  clearances: z.array(z.object({ id: name, box }).strict()).optional(),
  forbidden: z.array(z.object({ id: name, select: selector }).strict()).optional(),
  views: z.array(view).min(1).optional(),
}).strict().superRefine((fixture, ctx) => {
  const ids = fixture.assemblies.map(item => item.id);
  const views = fixture.views ?? [];
  function require(value, message) {
    if (!value) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  }
  require(unique([...ids, ...(fixture.relations ?? []).map(item => item.id),
    ...(fixture.clearances ?? []).map(item => item.id), ...(fixture.forbidden ?? []).map(item => item.id),
    ...views.flatMap(item => item.regions.map(region => region.id))]), 'Compound checks need distinct identities.');
  for (const item of fixture.assemblies)
    require(item.count[0] > 0 && item.count[0] <= item.count[1], 'A required component needs a positive number of parts.');
  for (const [from, to] of [...(fixture.relations ?? []).map(item => [item.from, item.to]), ...(fixture.disjoint ?? [])])
    require(from !== to && ids.includes(from) && ids.includes(to), 'A physical relation uses two different measured components.');
  for (const item of views) {
    require(item.fitLongSide !== item.checkLongSide &&
      unique(item.fitLandmarkIds), 'The photo must have a fixed camera and independent evaluation raster.');
    for (const region of item.regions) {
      require((region.assemblies ?? []).every(id => ids.includes(id)), 'The optical region refers to an unknown component.');
      require(unique(region.heldOut.map(landmark => landmark.id)) &&
        region.heldOut.every(landmark => !item.fitLandmarkIds.includes(landmark.id)), 'Hold back the control points used to test the export.');
      require([...region.contours.flat(), ...(region.ignored ?? []).flat(), ...region.heldOut.map(point => point.imagePx)]
        .every(([x, y]) => x >= 0 && x <= item.imageSize.width && y >= 0 && y <= item.imageSize.height),
      'The optical labels must be in the original raster.');
    }
  }
});

export function parseCompoundFixture(bytes, sourceHashes) {
  const fixture = compoundFixtureSchema.parse(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, '')));
  assert.ok((fixture.views ?? []).every(item => sourceHashes.includes(item.sourceSha256)),
    'A compound photo is not bound to one of the uploaded source files.');
  return fixture;
}

const constructionSchema = z.array(z.discriminatedUnion('type', [
  z.object({ id: name, type: z.literal('bearing-contact'), from: name, to: name,
    axis: z.enum(['x', 'y', 'z']).optional(), intermediate: z.boolean().optional() }).strict(),
  z.object({ id: name, type: z.literal('support-section'), assembly: name,
    fractions: z.array(number.gt(0).lt(1)).min(1), bands: positiveCount, minGapMm: number.positive() }).strict(),
  z.object({ id: name, type: z.literal('diagonal-brace'), from: name, to: z.array(name).min(1),
    spanMm: interval, minimumRiseMm: number.positive(), maximumSectionMm: number.positive(),
    jointToleranceMm: number.positive() }).strict(),
  z.object({ id: name, type: z.literal('desk-underframe'), worktop: name, rib: name,
    lower: name.optional(), upper: name.optional(), ribExtension: name.optional(), cabinet: name.optional(),
    hollowRib: z.boolean().optional(),
    ribCenterToleranceFraction: number.positive().max(.15),
    minimumContactAreaMm2: number.positive().default(1) }).strict(),
])).min(1);

export function parseCompoundConstruction(input, fixture) {
  if (input === undefined) return [];
  const criteria = constructionSchema.parse(input);
  const assemblies = new Set(fixture.assemblies.map(member => member.id));
  assert.ok(unique(criteria.map(check => check.id)), 'Compound construction checks need distinct identities.');
  for (const check of criteria) {
    const groups = check.type === 'desk-underframe' ?
      [check.worktop, check.rib, check.lower, check.upper, check.ribExtension, check.cabinet].filter(id => id !== undefined) :
      check.type === 'support-section' ? [check.assembly] : [check.from, ...(Array.isArray(check.to) ? check.to : [check.to])];
    assert.ok(unique(groups) && groups.every(id => assemblies.has(id)),
      'A compound construction check refers to an unknown assembly.');
  }
  return criteria;
}

// A scene can choose its horizontal origin and orientation. Register its
// complete inventory with one proper yaw and one translation, keeping scale.
const yaws = [
  [[0, 1], [1, 1], [2, 1]],
  [[2, 1], [1, 1], [0, -1]],
  [[0, -1], [1, 1], [2, -1]],
  [[2, -1], [1, 1], [0, 1]],
];
const axes = [0, 1, 2];
const bounds = parts => {
  const min = axes.map(axis => Math.min(...parts.map(part => part.min[axis])));
  const max = axes.map(axis => Math.max(...parts.map(part => part.max[axis])));
  return { min, max, size: axes.map(axis => max[axis] - min[axis]) };
};
const within = (values, ranges) => !ranges || ranges.every((range, i) =>
  range === null || values[i] >= range[0] && values[i] <= range[1]);

function matches(part, select) {
  return within(axes.map(axis => (part.min[axis] + part.max[axis]) / 2), select.center) &&
    within(axes.map(axis => part.max[axis] - part.min[axis]), select.size);
}

function overlap(a, b, axis) {
  return Math.min(a.max[axis], b.max[axis]) - Math.max(a.min[axis], b.min[axis]);
}

function alignedParts(inventory, yaw) {
  const boxes = inventory.map(part => {
    const min = yaw.map(([axis, sign]) => sign * (sign > 0 ? part.min[axis] : part.max[axis]));
    const max = yaw.map(([axis, sign]) => sign * (sign > 0 ? part.max[axis] : part.min[axis]));
    return { id: part.id, min, max };
  });
  const origin = bounds(boxes).min;
  for (const part of boxes) for (const axis of axes) {
    part.min[axis] -= origin[axis];
    part.max[axis] -= origin[axis];
  }
  return { boxes, origin };
}

function measure(boxes, fixture, checkBox) {
  const groups = new Map();
  const issues = [];
  for (const assembly of fixture.assemblies) {
    const parts = boxes.filter(part => matches(part, assembly.select));
    const count = parts.length;
    const measured = count ? bounds(parts) : undefined;
    groups.set(assembly.id, { partIds: parts.map(part => part.id), measured, parts });
    if (count < assembly.count[0] || count > assembly.count[1] ||
        measured && ['min', 'max', 'size'].some(field => !within(measured[field], assembly[field])))
      issues.push({ id: assembly.id, count, measured, reason: 'Component parts or dimensions differ from the recorded source.' });
  }
  const relations = [];
  for (const relation of fixture.relations ?? []) {
    const { id, from, to, axis, kind, mm } = relation;
    const a = groups.get(from).measured, b = groups.get(to).measured;
    const value = a && b && (kind === 'gap' ? b.min[axis] - a.max[axis] : overlap(a, b, axis));
    if (value === undefined || value < mm[0] || value > mm[1])
      issues.push({ id, measured: value, reason: 'The independently recorded spacing or intersection is absent.' });
    relations.push({ id, mm: value });
  }
  const occupants = (parts, box) => parts.filter(part => axes.every(axis => overlap(part, box, axis) > .1)).map(part => part.id);
  for (const [from, to] of fixture.disjoint ?? []) {
    const collisions = groups.get(from).parts.flatMap(part => occupants(groups.get(to).parts, part));
    if (collisions.length) issues.push({ id: from + ' / ' + to, partIds: collisions, reason: 'Two physically separate components intersect.' });
  }
  for (const { id, box } of fixture.clearances ?? []) {
    const candidates = occupants(boxes, box);
    const partIds = checkBox ? checkBox(box, candidates) : candidates;
    if (partIds.length) issues.push({ id, partIds, reason: 'A measured free opening contains stock.' });
  }
  for (const { id, select } of fixture.forbidden ?? []) {
    const partIds = boxes.filter(part => matches(part, select)).map(part => part.id);
    if (partIds.length) issues.push({ id, partIds, reason: 'The explicitly excluded component is present.' });
  }
  const assemblies = Array.from(groups, ([id, { measured, partIds }]) => ({ id, measured, partIds }));
  return { assemblies, relations, issues, pass: issues.length === 0 };
}

export function measureCompound(scene, fixture, { occupiedBox, deferClearances = false } = {}) {
  const inventory = [...scene.panels, ...scene.solids ?? []];
  assert.ok(inventory.length > 0, 'The scene has no stock to verify.');
  return yaws.map(yaw => {
    const { boxes, origin } = alignedParts(inventory, yaw);
    const check = occupiedBox ? (box, ids) => occupiedBox(boxInScene({ yaw, origin }, box), ids) : deferClearances ? () => [] : undefined;
    return { ...measure(boxes, fixture, check), yaw, origin };
  });
}

function boxInScene({ yaw, origin }, { min, max }) {
  const low = [], high = [];
  for (const [i, [axis, sign]] of yaw.entries()) {
    low[axis] = sign * ((sign > 0 ? min : max)[i] + origin[i]);
    high[axis] = sign * ((sign > 0 ? max : min)[i] + origin[i]);
  }
  return { min: low, max: high };
}

export function cameraInScene({ yaw, origin }, camera) {
  return camera.map(row => {
    const result = [0, 0, 0, row[3]];
    yaw.forEach(([axis, sign], i) => {
      result[axis] = sign * row[i];
      result[3] -= row[i] * origin[i];
    });
    return result;
  });
}
