import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { decodePng } from './fixtures.mjs';

export const hashBytes = bytes => createHash('sha256').update(bytes).digest('hex');
const allParts = scene => [...scene.panels, ...(scene.solids ?? [])];
const dimensions = bounds => bounds.max.map((value, axis) => value - bounds.min[axis]);
const close = (actual, expected, tolerance = .1) => actual.length === expected.length && actual.every((value, i) =>
  Number.isFinite(value) && Math.abs(value - expected[i]) <= tolerance);
const unique = names => [...new Set(names)].sort();
const box = () => ({ min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] });
function include(bounds, vertex) {
  for (let axis = 0; axis < 3; axis++) {
    bounds.min[axis] = Math.min(bounds.min[axis], vertex[axis]);
    bounds.max[axis] = Math.max(bounds.max[axis], vertex[axis]);
  }
}
function compareBounds(bounds, reference, label) {
  assert.ok(close(bounds.min, reference.min) && close(bounds.max, reference.max), label);
}
function rotate(point, [x, y, z, w]) {
  const [a, b, c] = point;
  const dx = 2 * (y * c - z * b), dy = 2 * (z * a - x * c), dz = 2 * (x * b - y * a);
  return [a + w * dx + y * dz - z * dy, b + w * dy + z * dx - x * dz, c + w * dz + x * dy - y * dx];
}

const stock = {
  carcass: { id: 'board-white', kind: 'board', color: '#e7e3da', thickness: 16 },
  back: { id: 'back-white', kind: 'back', color: '#eeebe2', thickness: 3 },
  front: { id: 'front-graphite', kind: 'front', color: '#515756', thickness: 18 },
};
const thicknessAxis = { xy: 2, xz: 1, yz: 0 };
const carcassRoles = new Set(['side-l', 'side-r', 'bottom', 'top', 'partition', 'shelf']);

function verifyPanelStock(panels, materials, expected, label) {
  for (const panel of panels) {
    const material = materials.get(panel.materialId);
    const axis = thicknessAxis[panel.plane];
    const exactStock = material?.id === expected.id && material.kind === expected.kind &&
      material.thickness === expected.thickness && material.color?.toLowerCase() === expected.color;
    const actualThickness = dimensions(panel)[axis];
    assert.ok(exactStock && Number.isFinite(actualThickness) && Math.abs(actualThickness - expected.thickness) <= .1,
      `${label} (${panel.id}, material ${panel.materialId}, physical thickness ${actualThickness ?? 'unknown'} mm).`);
  }
}

export function verifyScene(scene, estimate, expected) {
  assert.equal(scene.units, 'mm');
  assert.equal(scene.modules.length, 1, 'The test fixture is one cabinet.');
  const parts = allParts(scene);
  const globalBounds = box();
  for (const part of parts) {
    assert.ok(part.min.length === 3 && part.max.length === 3 && part.min.every((min, axis) =>
      Number.isFinite(min) && Number.isFinite(part.max[axis]) && min <= part.max[axis]), 'Invalid world-space part bounds.');
    include(globalBounds, part.min);
    include(globalBounds, part.max);
  }
  compareBounds(globalBounds, scene.bounds, 'The declared global cabinet bounds do not match its actual parts.');
  assert.ok(close(dimensions(globalBounds), [expected.width, 720, 400]), 'Wrong cabinet dimensions.');
  const fronts = scene.panels.filter(panel => panel.role === 'front');
  const shelves = scene.panels.filter(panel => panel.role === 'shelf');
  const carcass = scene.panels.filter(panel => carcassRoles.has(panel.role));
  const backs = scene.panels.filter(panel => panel.role === 'back');
  assert.equal(fronts.length, expected.doors, 'The modeled leaf count disagrees with the image.');
  assert.equal(shelves.length, expected.shelves, 'Wrong number of shelves.');
  assert.ok(['side-l', 'side-r', 'bottom', 'top'].every(role => carcass.some(panel => panel.role === role)),
    'The cabinet has missing carcass panels.');
  assert.equal(backs.length, 1, 'The cabinet must have its specified back panel.');
  const materials = new Map(scene.materials.map(material => [material.id, material]));
  verifyPanelStock(fronts, materials, stock.front, 'The doors do not use the 18 mm anthracite MDF shown on the finish sample');
  verifyPanelStock(carcass, materials, stock.carcass, 'The carcass and shelves must use 16 mm white laminated particleboard');
  verifyPanelStock(backs, materials, stock.back, 'The back panel must use 3 mm white HDF');
  assert.equal(scene.motions?.filter(motion => motion.kind === 'door').length, expected.doors, 'Each leaf must be operable.');
  assert.equal(estimate.currency, 'BYN');
  assert.equal(estimate.partCount, parts.length);
  assert.ok(estimate.boardAreaM2 > 0 && Number.isFinite(estimate.boardAreaM2), 'Board quantities are missing.');
  assert.deepEqual(unique(estimate.groups.map(group => group.id)), ['board', 'edge', 'fastener', 'hardware']);
  assert.ok(estimate.groups.find(group => group.id === 'board').items.some(item => item.quantity > 0));
  return { dimensions: dimensions(globalBounds).map(value => Math.round(value * 1000) / 1000), leaves: fronts.length,
    shelves: shelves.length, parts: parts.length, materials: unique(scene.panels.map(panel => panel.materialId)),
    estimate: { currency: estimate.currency, partCount: estimate.partCount, boardAreaM2: estimate.boardAreaM2,
      groups: estimate.groups.map(group => ({ id: group.id, items: group.items.length })) } };
}

export function inspectGlb(bytes, scene) {
  assert.ok(bytes.length >= 32 && bytes.toString('ascii', 0, 4) === 'glTF' &&
    bytes.readUInt32LE(4) === 2 && bytes.readUInt32LE(8) === bytes.length, 'Invalid GLB header.');
  const chunks = new Map();
  let at = 12;
  while (at < bytes.length) {
    assert.ok(at + 8 <= bytes.length);
    const length = bytes.readUInt32LE(at), id = bytes.toString('latin1', at + 4, at + 8);
    assert.ok(length % 4 === 0 && at + 8 + length <= bytes.length && !chunks.has(id), 'Invalid GLB chunk.');
    chunks.set(id, bytes.subarray(at + 8, at + 8 + length));
    at += 8 + length;
  }
  assert.ok(chunks.has('JSON') && chunks.has('BIN\0'));
  const glb = JSON.parse(chunks.get('JSON').toString('utf8')), binary = chunks.get('BIN\0');
  assert.equal(glb.asset.version, '2.0');
  assert.ok(glb.buffers.length === 1 && !glb.buffers[0].uri && glb.buffers[0].byteLength <= binary.length);
  const expected = new Map(allParts(scene).map(part => [part.id, part]));
  const matched = new Set();
  const visit = (index, parentTransform) => {
    const node = glb.nodes[index];
    assert.ok(node, 'Unknown GLB node.');
    const transform = point => {
      if (node.matrix) {
        const m = node.matrix, [x, y, z] = point;
        return parentTransform([m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13],
          m[2] * x + m[6] * y + m[10] * z + m[14]]);
      }
      const turned = rotate(point.map((value, axis) => value * (node.scale?.[axis] ?? 1)), node.rotation ?? [0, 0, 0, 1]);
      return parentTransform(turned.map((value, axis) => value + (node.translation?.[axis] ?? 0)));
    };
    if (node.extras?.partId && node.mesh !== undefined) {
      const id = node.extras.partId;
      assert.ok(expected.has(id) && !matched.has(id), 'GLB contains an unexpected or duplicated part.');
      const actual = box();
      for (const primitive of glb.meshes[node.mesh].primitives) {
        const accessor = glb.accessors[primitive.attributes.POSITION], view = glb.bufferViews[accessor.bufferView];
        assert.ok(accessor.type === 'VEC3' && accessor.componentType === 5126 && accessor.count >= 3 && view.buffer === 0);
        const initial = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0), step = view.byteStride ?? 12;
        assert.ok(initial + (accessor.count - 1) * step + 12 <= (view.byteOffset ?? 0) + view.byteLength);
        for (let i = 0; i < accessor.count; i++) {
          const offset = initial + i * step;
          include(actual, transform([binary.readFloatLE(offset), binary.readFloatLE(offset + 4), binary.readFloatLE(offset + 8)])
            .map(value => value * 1000));
        }
      }
      compareBounds(actual, expected.get(id), 'A GLB part does not match its CAD bounds.');
      matched.add(id);
    }
    for (const child of node.children ?? []) visit(child, transform);
  };
  for (const root of glb.scenes[glb.scene ?? 0].nodes) visit(root, point => point);
  assert.equal(matched.size, expected.size, 'Some CAD parts are absent from GLB.');
  return { version: 2, parts: matched.size, bytes: bytes.length, sha256: hashBytes(bytes) };
}

const slot = (node, name) => node?.children.find(child => child.name === name);
const value = (node, name) => slot(node, name)?.value;

function nativeSection(bytes, start) {
  let at = start;
  const take = size => {
    assert.ok(Number.isInteger(size) && size >= 0 && at + size <= bytes.length, 'Truncated B3D tree.');
    const data = bytes.subarray(at, at + size); at += size; return data;
  };
  const uint = () => take(4).readUInt32LE();
  const count = uint();
  assert.ok(count > 0 && count <= 100_000 && count * 4 <= bytes.length - at, 'Invalid B3D property table.');
  const names = Array.from({ length: count }, () => take(uint()).toString('latin1'));
  function node(depth = 0) {
    const id = take(4).readInt32LE(), count = uint(), type = take(1)[0];
    assert.ok(depth <= 160 && id >= -1 && id < names.length && count * 9 <= bytes.length - at, 'Invalid B3D object tree.');
    let contents;
    if (type === 3) contents = take(1)[0];
    else if (type === 4) contents = take(4).readInt32LE();
    else if (type === 5 || type === 9) contents = take(8).readDoubleLE();
    else if (type === 6) contents = take(uint() * 2).toString('utf16le');
    else if (type === 7) contents = take(uint());
    else assert.ok([0, 1, 2, 8].includes(type), 'Unknown B3D value type.');
    return { name: names[id], value: contents, children: Array.from({ length: count }, () => node(depth + 1)) };
  }
  return { root: node(), offset: at };
}

function panelBounds(object, transform) {
  const contour = value(object, 'Contour'), thick = value(object, 'Thick');
  assert.ok(Buffer.isBuffer(contour) && contour.length > 4 && Number.isFinite(thick) && thick > 0);
  assert.ok(!slot(object, 'Bent'), 'The flat acceptance cabinet must not contain bent panels.');
  const segments = contour.readUInt32LE();
  const actual = box();
  let at = 4;
  for (let i = 0; i < segments; i++) {
    assert.ok(at + 33 <= contour.length && contour[at] === 0x10, 'The simple cabinet must have straight native panel contour segments.');
    for (const point of [at + 1, at + 17]) {
      const x = contour.readDoubleLE(point), y = contour.readDoubleLE(point + 8);
      include(actual, transform([x, y, 0]));
      include(actual, transform([x, y, thick]));
    }
    at += 33;
  }
  assert.equal(at, contour.length);
  return actual;
}

export function inspectB3d(bytes, scene, { complex = false } = {}) {
  const prefix = Buffer.from([0x42, 0x5a, 0x38, 0x35, 1, 0, 0, 255, 0]);
  const marker = Buffer.from([1, 0, 0, 255, 1]);
  assert.ok(bytes.subarray(0, 9).equals(prefix), 'Invalid BZ85 signature.');
  const header = nativeSection(bytes, prefix.length);
  assert.equal(header.root.name, 'Header');
  assert.equal(value(header.root, 'Version'), 13);
  assert.ok(bytes.subarray(header.offset, header.offset + 5).equals(marker), 'Missing B3D document marker.');
  const packed = inflateSync(bytes.subarray(header.offset + 5), { maxOutputLength: 32 * 1024 * 1024 });
  const document = nativeSection(packed, 0);
  assert.ok(document.root.name === 'Document' && document.offset === packed.length);
  assert.equal(value(document.root, 'VersionMajor'), 10);
  assert.equal(value(document.root, 'VersionMinor'), 13);
  const expected = new Map(allParts(scene).map(part => [part.id, part]));
  const found = new Set();
  let nativePanels = 0;
  function visit(object, parent) {
    assert.equal(object.name, 'Obj');
    const mat = Object.fromEntries((slot(slot(object, 'Params'), 'User')?.children ?? []).map(child =>
      [value(child, 'Name'), value(child, 'Value')]));
    const trans = slot(object, 'Trans');
    const translation = ['X', 'Y', 'Z'].map(name => value(trans, name) ?? 0);
    const quaternion = ['Rx', 'Ry', 'Rz', 'Rw'].map((name, index) => value(trans, name) ?? (index === 3 ? 1 : 0));
    const transform = point => parent(rotate(point, quaternion).map((coordinate, index) => coordinate + translation[index]));
    const id = mat.PERO_PANEL_ID ?? mat.PERO_SOLID_ID;
    if (id) {
      assert.ok(expected.has(id) && !found.has(id), 'Unexpected or repeated B3D part.');
      assert.equal(mat.PERO_MATERIAL_ID, expected.get(id).materialId, 'Native material identity differs from the scene.');
      if (mat.PERO_PANEL_ID) {
        nativePanels++;
        assert.equal(value(object, 'Type'), 4002);
        const panel = expected.get(id);
        if (!complex || (!panel.bend && !panel.contours && !panel.frame))
          compareBounds(panelBounds(object, transform), panel, 'Native panel geometry differs from the CAD part.');
        if (complex) {
          const cuts = (slot(object, 'Cuts')?.children ?? []).filter(cut => String(value(cut, 'Sign')).startsWith('PERO_MILLING_V1:'));
          assert.deepEqual(cuts.map(cut => value(cut, 'Sign')).sort(), (panel.milling ?? []).map(cut => 'PERO_MILLING_V1:' + cut.id).sort(),
            'The downloaded B3D lost a milling operation on ' + id);
          for (const cut of cuts) assert.ok(['Trajectory','Contour'].every(key => Buffer.isBuffer(value(cut,key)) && value(cut,key).length > 4));
        }
      }
      found.add(id);
    }
    for (const child of slot(object, 'Objs')?.children ?? []) visit(child, transform);
  }
  const model = slot(document.root, 'Model');
  assert.ok(model?.children.length, 'B3D has no model objects.');
  for (const hierarchy of model.children) visit(hierarchy, point => point);
  assert.equal(found.size, expected.size, 'Some CAD parts are absent from B3D.');
  assert.equal(nativePanels, scene.panels.length);
  return { version: '10.13', bytes: bytes.length, panels: nativePanels, parts: found.size, sha256: hashBytes(bytes) };
}

export function inspectStudioPng(bytes) {
  const { width, height, channels, pixels } = decodePng(bytes);
  assert.ok((width === 2048 && height === 1536) || (width === 1280 && height === 960), 'Unexpected studio output size.');
  const samples = new Map();
  let count = 0;
  for (let y = 8; y < height; y += 13) for (let x = 8; x < width; x += 13) {
    const i = (y * width + x) * channels;
    const color = pixels[i] * 65536 + pixels[i + 1] * 256 + pixels[i + 2];
    samples.set(color, (samples.get(color) ?? 0) + 1);
    count++;
  }
  const [dominant, frequency] = [...samples.entries()].reduce((best, entry) => entry[1] > best[1] ? entry : best, [0, 0]);
  const channelsOf = color => [color >>> 16, (color >>> 8) & 255, color & 255];
  const background = channelsOf(dominant);
  const contrasted = [...samples.entries()].reduce((total, [color, occurrences]) => {
    const distance = channelsOf(color).reduce((sum, value, channel) => sum + Math.abs(value - background[channel]), 0);
    return distance >= 24 ? total + occurrences : total;
  }, 0);
  assert.ok(samples.size >= 4 && frequency < .95 * count && contrasted >= .035 * count,
    'Studio PNG is blank or missing the model (' + samples.size + ' colors, ' + contrasted + ' contrasting samples).');
  return { width, height, bytes: bytes.length, sampledColors: samples.size, sha256: hashBytes(bytes) };
}
