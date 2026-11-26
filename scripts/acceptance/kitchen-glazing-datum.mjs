import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const midpoint = (a, b) => (a + b) / 2;
const width = (box, axis) => box.max[axis] - box.min[axis];
const stock = new Set(['side-l', 'side-r', 'top', 'bottom', 'back', 'plinth']);

export function sourceHomography([[x0, y0], [x1, y1], [x2, y2], [x3, y3]]) {
  const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
  const det = dx1 * dy2 - dx2 * dy1;
  assert.ok(Math.abs(det) > 1e-5, 'The signed reference plane is degenerate.');
  const g = (dx3 * dy2 - dx2 * dy3) / det, h = (dx1 * dy3 - dx3 * dy1) / det;
  return [[x1 - x0 + g * x1, x3 - x0 + h * x3, x0], [y1 - y0 + g * y1, y3 - y0 + h * y3, y0], [g, h, 1]];
}

/** Invert the plane map at a pixel rather than treating pixels as CAD ratios. */
export function rectifyPlanePoint(matrix, [x, y]) {
  const [[a, b, c], [d, e, f], [g, h]] = matrix;
  const p = a - x * g, q = b - x * h, r = d - y * g, s = e - y * h;
  const det = p * s - q * r;
  assert.ok(Math.abs(det) > 1e-7, 'The sampled point cannot be rectified.');
  return [((x - c) * s - (y - f) * q) / det, (p * (y - f) - r * (x - c)) / det];
}

function projectedAtY(matrix, u, y) {
  const [[a, b, c], [d, e, f], [g, h]] = matrix;
  const denominator = y * h - e;
  assert.ok(Math.abs(denominator) > 1e-7, 'The signed image row cannot cross the physical mullion.');
  const v = (d * u + f - y * (g * u + 1)) / denominator;
  const w = 1 + g * u + h * v;
  assert.ok(w > 0 && v >= 0 && v <= 1, 'The position is outside the measured front plane.');
  return [(a * u + b * v + c) / w, y];
}

export function kitchenGlassHost(scene, selected) {
  const all = [...scene.panels, ...(scene.solids ?? [])], materials = new Map(scene.materials.map(item => [item.id, item]));
  const panes = all.filter(part => part.role === 'front' &&
    (materials.get(part.materialId)?.baseMaterialId ?? part.materialId) === 'front-glass-graphite-6');
  assert.equal(panes.length, 3, 'The photographed front plane requires three real graphite glass panes.');
  if (selected) assert.deepEqual(selected.map(part => part.id).sort(), panes.map(part => part.id).sort(),
    'The panes selected by the engineering rules must be the same physical glass measured in the photo.');
  const owners = new Set(panes.map(part => part.moduleId));
  const host = all.filter(part => owners.has(part.moduleId) && stock.has(part.role));
  const bowls = all.filter(part => part.role === 'appliance-envelope' && /стенки чаши|sink walls/iu.test(part.name));
  assert.ok(host.length && bowls.length, 'No outer cabinet frame or sink-side orientation datum.');
  const bounds = parts => ({
    min: [0, 1, 2].map(i => Math.min(...parts.map(part => part.min[i]))),
    max: [0, 1, 2].map(i => Math.max(...parts.map(part => part.max[i]))),
  });
  const envelope = bounds(host), sink = bounds(bowls);
  const axis = width(envelope, 0) >= width(envelope, 2) ? 0 : 2;
  const minIsLeft = midpoint(sink.min[axis], sink.max[axis]) < midpoint(envelope.min[axis], envelope.max[axis]);
  return { axis, left: envelope[minIsLeft ? 'min' : 'max'][axis], right: envelope[minIsLeft ? 'max' : 'min'][axis],
    bottom: envelope.min[1], top: envelope.max[1], datums: [...host, ...bowls], parts: panes };
}

export function mullionDatumSha256({ version, sourceSha256, frontQuad, legacyQuad, markersPx }) {
  return createHash('sha256').update(JSON.stringify([version, sourceSha256, frontQuad, legacyQuad, markersPx])).digest('hex');
}

export function measureRegisteredMullions({ sourceDatum, datumSha256, fractions, tolerance }, sample) {
  assert.equal(mullionDatumSha256(sourceDatum), datumSha256, 'The mullion calibration does not have its signed identity.');
  const front = sourceHomography(sourceDatum.frontQuad), old = sourceHomography(sourceDatum.legacyQuad);
  assert.equal(sourceDatum.markersPx.length, fractions.length, 'The signed mullion count changed.');
  const marks = sourceDatum.markersPx.map((referencePx, index) => {
    const expected = fractions[index];
    assert.ok(Math.abs(rectifyPlanePoint(old, referencePx)[0] - expected) <= .000001,
      'A fixed legacy coordinate is inconsistent with the original marked pixel.');
    const { from, to, direct } = sample(front, referencePx[1], index);
    assert.ok(from >= 0 && from < to && to <= 1 && Number.isFinite(direct), 'A positive separation between physical panes is missing.');
    const imagePx = projectedAtY(front, midpoint(from, to), referencePx[1]);
    const observed = rectifyPlanePoint(old, imagePx)[0];
    return { referencePx, imagePx, expected, observed, error: Math.abs(observed - expected), legacyDirect: direct };
  });
  return { method: 'registered-mullions', sourceSha256: sourceDatum.sourceSha256,
    datumSha256, tolerance, marks, pass: marks.every(mark => mark.error <= tolerance) };
}

export function measureSceneMullions(scene, parts, config) {
  const frame = kitchenGlassHost(scene, parts);
  const unit = mm => (mm - frame.left) / (frame.right - frame.left);
  const intervals = parts.map(part => [unit(part.min[frame.axis]), unit(part.max[frame.axis])].sort((a, b) => a - b))
    .sort((a, b) => a[0] - b[0]);
  const legacy = [...parts].sort((a, b) => a.min[frame.axis] - b.min[frame.axis]);
  const origin = legacy[0].min[frame.axis], end = legacy.at(-1).max[frame.axis];
  return measureRegisteredMullions(config, (_front, _y, i) => ({
    from: intervals[i][1], to: intervals[i + 1][0],
    direct: (midpoint(legacy[i].max[frame.axis], legacy[i + 1].min[frame.axis]) - origin) / (end - origin),
  }));
}
