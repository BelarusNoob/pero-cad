import { createHash } from 'node:crypto';
import { makeCatalogMeshB3dFixture } from './workshop-b3d.mjs';

const child = (node, key) => node.children.find(field => field.name === key);
function set(node, values) {
  for (const [name, value] of Object.entries(values)) child(node, name).value = value;
}

// Уменьшаем тетраэдр из общей фикстуры, меняя только координаты его вершин.
function scaledMesh(source) {
  const data = Buffer.from(source.value);
  let at = 4;
  for (let i = 0; i < data.readUInt32LE(); i++) {
    at += 4 + 2 * data.readUInt32LE(at) + 16 * 8 + 1;
    const count = data.readUInt32LE(at);
    at += 4;
    for (let j = 0; j < count; j++, at += 112) {
      for (let k = at; k < at + 36; k += 4) data.writeFloatLE(data.readFloatLE(k) / 40, k);
    }
  }
  return { ...source, value: data };
}

// Пласть в XY. У второй панели локальная ось Y направлена вниз по мировой Z.
export function makeJointFixture({ secondaryStart = 'edge', mesh = false, edit } = {}) {
  return makeCatalogMeshB3dFixture({ legacy: true, rectangular: true, edit(model, catalog) {
    const [face, owner] = model.children;
    const edge = structuredClone(face);
    child(edge, 'Contour').value = Buffer.from(child(face, 'Contour').value);
    set(edge, { ID: 401 });
    set(child(edge, 'Trans'), { Y: 31, Rx: -Math.SQRT1_2, Rw: Math.SQRT1_2 });
    set(child(owner, 'Trans'), { X: 52, Y: 40, Z: 18 });
    model.children = [face, edge, owner];

    const entry = catalog.children[1];
    if (mesh) entry.children.push(scaledMesh(child(catalog.children[0], 'TriData')));
    catalog.children = [entry];
    set(owner, { FastID: child(entry, 'FastID').value });
    set(entry, { MinZ: -40, ParamOffset: 0 });
    const holes = child(entry, 'Holes');
    const first = holes.children[0], second = structuredClone(first);
    set(first, { Depth: 18, DrillMode: 1 });
    set(second, { Radius: 1.75, Z: secondaryStart === 'edge' ? -18 : 0, Depth: secondaryStart === 'edge' ? 22 : 40 });
    holes.children.push(second);
    edit?.(model, catalog);
  } });
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export function jointJob(reference, candidate = reference) {
  const sample = { ownerUid: 702, faceUid: 400, edgeUid: 401 };
  return {
    version: 1, confirmed: true, referenceSha256: digest(reference), candidateSha256: digest(candidate),
    placements: [{ ...sample, sample, entry: [52, 40, 18] }],
  };
}
