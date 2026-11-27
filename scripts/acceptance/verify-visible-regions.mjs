import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { readGlbTriangles } from '../../packages/web-model/src/glb-artifact.ts';
import { appearanceLimits, verifyPhotoProjection } from '../../packages/web-model/src/verify-photo-projection.ts';
import { kitchenGlassHost, measureRegisteredMullions, rectifyPlanePoint, sourceHomography } from './kitchen-glazing-datum.mjs';
import { describeVisibleRegions } from './visible-feature-fixture.mjs';
import { localProjectionChecks } from './reference-projection.mjs';

const axes = [0, 1, 2];
const sides = ['side-l', 'side-r'];
const stock = new Set([...sides, 'top', 'bottom', 'back', 'plinth']);
const fronts = new Set(['front', 'drawer-front']);
const partsOf = scene => [...scene.panels, ...(scene.solids ?? [])];
const center = (box, axis) => (box.min[axis] + box.max[axis]) / 2;
const span = (box, axis) => box.max[axis] - box.min[axis];
const ids = parts => parts.map(part => part.id);
const hull = parts => {
  assert.ok(parts.length, 'A physical registration datum is missing.');
  return {
    min: axes.map(axis => Math.min(...parts.map(part => part.min[axis]))),
    max: axes.map(axis => Math.max(...parts.map(part => part.max[axis]))),
  };
};

export async function verifyRegionSources(fixture, sources) {
  const dimensions = new Map();
  for (const { sourceSha256 } of fixture.regions) {
    if (dimensions.has(sourceSha256)) continue;
    const bytes = sources?.get(sourceSha256);
    assert.ok(Buffer.isBuffer(bytes) && createHash('sha256').update(bytes).digest('hex') === sourceSha256,
      'A visible region does not use its original signed image bytes.');
    const { width, height } = await sharp(bytes).metadata();
    dimensions.set(sourceSha256, { width, height });
  }
  for (const region of fixture.regions)
    assert.deepEqual(dimensions.get(region.sourceSha256), region.projection?.imageSize ?? region.imageSize,
      'The visible region was defined on a different image raster.');
}

function cabinetParcel(scene, frame) {
  const parcels = [];
  for (const part of partsOf(scene).sort((a, b) => a.min[0] - b.min[0])) {
    const previous = parcels.at(-1);
    if (previous && part.min[0] - previous.right < frame.minSeparationMm) {
      previous.parts.push(part);
      previous.right = Math.max(previous.right, part.max[0]);
    } else {
      parcels.push({ right: part.max[0], parts: [part] });
    }
  }
  assert.equal(parcels.length, frame.count, 'The signed, physically separated cabinet parcels were not found.');
  const selected = parcels[frame.index].parts;
  const plinth = selected.filter(part => part.role === 'plinth');
  const base = hull(plinth);
  assert.ok(Math.abs(base.min[1]) < .1, 'The signed floor datum is missing.');
  const [x, y] = frame.originPx, [sx, sy] = frame.referenceSpanPx.map((pixels, i) => pixels / frame.referenceSpanMm[i]);
  const camera = [[sx, 0, 0, x - sx * base.min[0]], [0, -sy, 0, y], [0, 0, 0, 1]];
  return { camera, selected, datumPartIds: ids(plinth) };
}

function cabinetFrame(scene, frame) {
  const { camera, selected, datumPartIds } = cabinetParcel(scene, frame);
  const materials = new Map(scene.materials.map(material => [material.id, material]));
  const closestFront = Math.min(...selected.filter(part => fronts.has(part.role)).map(part => part.min[2]));
  const parts = selected.filter(part => {
    if (frame.parts === 'stock') return stock.has(part.role);
    if (frame.parts === 'front-envelope') return stock.has(part.role) || fronts.has(part.role) ||
      (part.role === 'fixed-fascia' && Math.abs(part.min[2] - closestFront) <= 4);
    return part.role === 'front' && /mirror|зеркало/iu.test([part.materialId, materials.get(part.materialId)?.name].join(' '));
  });
  if (frame.parts === 'mirrors') assert.equal(parts.length, 2, 'Two recorded mirror surfaces must be present.');
  return { camera, partIds: ids(parts), datumPartIds };
}

function project(matrix, point) {
  const [x, y, w] = matrix.map(row => point.reduce((sum, value, i) => sum + value * row[i], row.at(-1)));
  assert.ok(w > 0, 'A measured plane goes behind the camera.');
  return [x / w, y / w];
}

// The exterior of an associated host sets the local frame. This can measure
// visible relative seams but cannot certify any absolute millimetres in a photo.
function relativeFrame(frame, { axis, left, right, bottom, top, datums, parts }) {
  assert.ok(Math.abs(right - left) > 10 && top - bottom > 10, 'The physical host frame is degenerate.');
  const homography = sourceHomography(frame.quad);
  const uv = [Array(4).fill(0), [0, -1 / (top - bottom), 0, top / (top - bottom)], [0, 0, 0, 1]];
  uv[0][axis] = 1 / (right - left);
  uv[0][3] = -left / (right - left);
  const camera = homography.map(row => [0, 1, 2, 3].map(column =>
    row.reduce((sum, coefficient, index) => sum + coefficient * uv[index][column], 0)));
  return { camera, partIds: ids(parts), datumPartIds: ids(datums),
    ignored: (frame.ignoreUnit ?? []).map(loop => loop.map(point => project(homography, point))) };
}

function kitchenFrame(scene, frame) {
  if (frame.parts === 'upper-glass') return relativeFrame(frame, kitchenGlassHost(scene));
  const parts = partsOf(scene);
  const bowls = parts.filter(part => part.role === 'appliance-envelope' && /стенки чаши|sink walls/iu.test(part.name));
  const tops = parts.filter(part => part.role === 'countertop' && !/^(?:подоконник|window sill)$/iu.test(part.name) &&
    bowls.some(bowl => [0, 2].every(axis => Math.min(bowl.max[axis], part.max[axis]) > Math.max(bowl.min[axis], part.min[axis])) &&
      Math.abs(bowl.max[1] - part.max[1]) < 55));
  assert.equal(tops.length, 1, 'The worktop with the integrated sink must be unambiguous.');
  const [top] = tops, axis = span(top, 0) >= span(top, 2) ? 0 : 2, normal = axis === 0 ? 2 : 0;
  const min = top.min[axis], max = top.max[axis];
  const uprights = parts.filter(part => sides.includes(part.role) && part.min[1] <= 2400 && part.max[1] >= 925);
  assert.ok(uprights.length, 'No independent cabinet upright determines the direction of the row.');
  const distance = value => Math.min(...uprights.map(part => Math.max(0, part.min[axis] - value, value - part.max[axis])));
  assert.notEqual(distance(min), distance(max), 'The direction of the lower row is ambiguous.');
  const reverse = distance(min) < distance(max);
  const frontParts = parts.filter(part => fronts.has(part.role) && part.max[1] <= top.max[1] + 1 &&
    span(part, normal) <= 45 && part.min[axis] >= min - 20 && part.max[axis] <= max + 20 &&
    center(part, normal) >= top.min[normal] - 28 && center(part, normal) <= top.max[normal] + 28);
  const owners = new Set(frontParts.map(part => part.moduleId));
  const plinths = parts.filter(part => owners.has(part.moduleId) && part.role === 'plinth');
  return relativeFrame(frame, { axis, left: reverse ? max : min, right: reverse ? min : max,
    bottom: hull(plinths).max[1], top: top.min[1], datums: [...bowls, top, ...plinths, ...uprights], parts: frontParts });
}

// The polygon fill uses parity. Make intersecting occlusion loops disjoint on
// the very same sample grid, so intersections remain masked.
function unionMasks(loops, { imageSize, checkLongSide }) {
  if (loops.length < 2) return loops;
  const scale = checkLongSide / Math.max(imageSize.width, imageSize.height);
  const width = Math.round(imageSize.width * scale), height = Math.round(imageSize.height * scale);
  const rectangles = [];
  let previous = new Map();
  for (let row = 0; row < height; row++) {
    const y = (row + .5) / scale;
    const ranges = loops.flatMap(loop => {
      const edges = [];
      for (const [i, [x1, y1]] of loop.entries()) {
        const [x2, y2] = loop[(i + 1) % loop.length];
        if ((y1 > y) !== (y2 > y)) edges.push(x1 + (x2 - x1) * (y - y1) / (y2 - y1));
      }
      edges.sort((a, b) => a - b);
      const intervals = [];
      for (let i = 0; i + 1 < edges.length; i += 2) {
        const a = Math.max(0, Math.ceil(edges[i] * scale - .5));
        const b = Math.min(width, Math.ceil(edges[i + 1] * scale - .5));
        if (a < b) intervals.push([a, b]);
      }
      return intervals;
    }).sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const range of ranges) {
      const last = merged.at(-1);
      if (last && last[1] >= range[0]) last[1] = Math.max(last[1], range[1]);
      else merged.push(range);
    }
    const next = new Map();
    for (const [a, b] of merged) {
      const key = a + ':' + b, seen = previous.get(key), rectangle = seen ?? [a, row, b, row + 1];
      rectangle[3] = row + 1;
      if (!seen) rectangles.push(rectangle);
      next.set(key, rectangle);
    }
    previous = next;
  }
  return rectangles.map(([x, y, r, b]) => [[x, y], [r, y], [r, b], [x, b]].map(point => point.map(value => value / scale)));
}

function slicedMeshes(glb, scene, camera, partIds) {
  const selected = new Set(partIds), mesh = new Map();
  for (const { partId, triangle } of readGlbTriangles(glb, scene)) {
    if (!selected.has(partId)) continue;
    const triangles = mesh.get(partId) ?? [];
    triangles.push(triangle.map(vertex => project(camera, vertex)));
    mesh.set(partId, triangles);
  }
  return (dimension, at) => [...mesh].flatMap(([id, triangles]) => {
    const along = dimension === 'x' ? 0 : 1, cross = 1 - along;
    let min = Infinity, max = -Infinity;
    for (const triangle of triangles) for (const [index, a] of triangle.entries()) {
      const b = triangle[(index + 1) % triangle.length];
      if ((a[cross] > at) === (b[cross] > at)) continue;
      const value = a[along] + (b[along] - a[along]) * (at - a[cross]) / (b[cross] - a[cross]);
      min = Math.min(min, value); max = Math.max(max, value);
    }
    return min < max ? [{ id, min, max }] : [];
  }).sort((a, b) => a.min - b.min);
}

function observedLine(scene, glb, region) {
  const { camera, selected, datumPartIds } = cabinetParcel(scene, region.frame);
  const flaps = new Map(scene.motions?.flatMap(motion => motion.kind === 'door' ? motion.tracks.flatMap(track =>
    track.type === 'hinge' && Math.abs(track.axis[1]) < .001 ? track.partIds.map(id => [id, motion.id]) : []) : []) ?? []);
  const partIds = ids(selected.filter(part => region.feature === 'top-edge' ? part.role === 'top' :
    part.role === 'front' && flaps.has(part.id)));
  const slice = slicedMeshes(glb, scene, camera, partIds);
  const samples = region.pointsXPx.map(x => {
    const faces = slice('y', x);
    if (region.feature === 'flap-joint') {
      assert.ok(faces.length === 2 && flaps.get(faces[0].id) !== flaps.get(faces[1].id) && faces[0].max < faces[1].min,
        'The observed joint needs two independently moving flap bodies with an open seam.');
    } else assert.equal(faces.length, 1, 'The optical sample does not cross a unique physical top.');
    const actualYPx = region.feature === 'flap-joint' ? (faces[0].max + faces[1].min) / 2 : faces[0].min;
    return { x, expectedYPx: region.levelYPx, actualYPx, partIds: ids(faces),
      boundaryFraction: Math.abs(actualYPx - region.levelYPx) / region.verticalExtentPx };
  });
  const boundaryFraction = Math.max(...samples.map(sample => sample.boundaryFraction));
  const pass = boundaryFraction <= appearanceLimits.boundaryFraction;
  return { pass, construction: { pass }, boundaryFraction, samples,
    verticalExtentPx: region.verticalExtentPx, datumPartIds };
}

function frameFor(scene, frame) {
  if (frame.kind === 'casework-parcel') return cabinetFrame(scene, frame);
  if (frame.kind === 'kitchen-plane') return kitchenFrame(scene, frame);
  const partIds = ids(partsOf(scene).filter(part => !frame.partRoles || frame.partRoles.includes(part.role)));
  return { camera: frame.camera, partIds, datumPartIds: [] };
}

function measureAxes(scene, region, slice) {
  const { horizontalExtentPx: width, verticalExtentPx: height } = region;
  if (!width && !height) return [];
  assert.equal(region.frame.kind, 'kitchen-plane', 'An axis measurement needs a registered front plane.');
  const roles = new Map(partsOf(scene).map(part => [part.id, part.role]));
  const rims = [[0, 'max'], [1, 'min'], [1, 'max'], [2, 'min']];
  return region.projection.heldOut.map(({ id, imagePx: [x, y], partRole }, i) => {
    const isGlass = region.frame.parts === 'upper-glass';
    const alongY = !isGlass && partRole === 'drawer-front';
    const expectedPx = alongY ? y : x, slices = slice(alongY ? 'y' : 'x', alongY ? x : y)
      .filter(part => !partRole || roles.get(part.id) === partRole);
    let actualPx;
    if (isGlass) {
      assert.ok(slices.length === 3 && rims[i], 'A separately visible glass edge is missing.');
      const [index, field] = rims[i];
      actualPx = slices[index][field];
    } else {
      const seams = slices.slice(1).flatMap(({ min }, j) => {
        const gap = min - slices[j].max;
        return gap >= 0 && gap < 10 ? [(min + slices[j].max) / 2] : [];
      });
      actualPx = seams.sort((a, b) => Math.abs(a - expectedPx) - Math.abs(b - expectedPx))[0];
    }
    const extentPx = alongY ? height : width;
    assert.ok(extentPx && Number.isFinite(actualPx), 'A physical panel joint is missing at ' + id);
    return { id, axis: alongY ? 'y' : 'x', expectedPx, actualPx, extentPx,
      boundaryFraction: Math.abs(actualPx - expectedPx) / extentPx };
  });
}

function exportedMullions(measure, slice) {
  return measureRegisteredMullions(measure, (front, y, index) => {
    const slices = slice('x', y);
    assert.equal(slices.length, 3, 'The signed image row does not cross three separate exported glass panels.');
    const unit = x => rectifyPlanePoint(front, [x, y])[0];
    const from = unit(slices[index].max), to = unit(slices[index + 1].min);
    const left = unit(slices[0].min), right = unit(slices.at(-1).max);
    return { from, to, direct: ((from + to) / 2 - left) / (right - left) };
  });
}

function observedProjection(scene, glb, region, source) {
  const registration = frameFor(scene, region.frame), { partIds, camera, datumPartIds } = registration;
  assert.ok(partIds.length, 'There are no exported parts in the selected optical plane.');
  const { projection } = region, ignored = unionMasks([...(projection.ignored ?? []), ...(registration.ignored ?? [])], projection);
  const reference = { ...projection, camera, partIds, ignored, matchEdgesAcrossMask: true, imageSha256: region.sourceSha256 };
  const measured = verifyPhotoProjection(glb, reference, source, scene);
  const wholeSurface = projection.partExteriorsOnly
    ? verifyPhotoProjection(glb, { ...reference, partExteriorsOnly: false }, source, scene) : undefined;
  const slice = region.horizontalExtentPx || region.verticalExtentPx || region.calibratedMullions
    ? slicedMeshes(glb, scene, camera, partIds) : undefined;
  const axes = measureAxes(scene, region, slice);
  const mullions = region.calibratedMullions && exportedMullions(region.calibratedMullions, slice);
  const controls = localProjectionChecks(measured);
  // Only the footprint of the two selected mirror panels is a local component check.
  const mirrors = region.frame.kind === 'casework-parcel' && region.frame.parts === 'mirrors';
  const positions = axes.every(mark => mark.boundaryFraction <= appearanceLimits.boundaryFraction) && (mullions?.pass ?? true);
  const construction = { ...controls, pass: controls.pass && positions && (!mirrors || measured.pass),
    ...(mirrors && { panelFootprint: measured.pass }) };
  return { ...measured, pass: measured.pass && positions, construction, axes, partIds, datumPartIds,
    ...(wholeSurface && { wholeSurface }), ...(mullions && { mullions }) };
}

export function verifyVisibleRegions({ scene, glb, sources, fixture }) {
  const stamps = describeVisibleRegions(fixture);
  const regions = fixture.regions.map((region, i) => {
    const source = sources.get(region.sourceSha256);
    const identity = { ...stamps[i], scope: region.scope, measurement: region.measurement };
    try {
      const proof = region.measurement === 'horizontal-line' ? observedLine(scene, glb, region)
        : observedProjection(scene, glb, region, source);
      return { ...identity, ...proof };
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).split(/\r?\n/u, 1)[0];
      return { ...identity, pass: false, construction: { pass: false }, reason };
    }
  });
  const required = regions.filter(region => region.required);
  const projected = required.filter(region => region.measurement === 'projection');
  return { pass: required.every(region => region.pass), construction: { pass: required.every(region => region.construction.pass) }, regions,
    sourceHashes: [...new Set(stamps.map(region => region.sourceSha256))],
    silhouetteIoU: projected.length ? Math.min(...projected.map(region => region.silhouetteIoU ?? 0)) : null,
    boundaryFraction: Math.max(...required.map(region => region.boundaryFraction ?? 1)) };
}
