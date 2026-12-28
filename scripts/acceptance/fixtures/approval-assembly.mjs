import { makeJointFixture } from './approval-joints.mjs';

export const assemblySample = Object.freeze({ ownerUid: 702, faceUid: 400, edgeUid: 401 });
const child = (node, name) => node.children.find(field => field.name === name);
function set(node, values) {
  for (const [name, value] of Object.entries(values)) child(node, name).value = value;
}

// Контрольный образец с замкнутой тетраэдрической головкой высотой 0,5 мм.
// Мировой вход в пласть остаётся на [52, 40, thickness] при смещении начала.
export function makeAssemblyFixture({ thickness = 18, secondaryStart = 'edge', mesh = true, originZ = 0, edit } = {}) {
  return makeJointFixture({ mesh, secondaryStart, edit(model, catalog) {
    const [face, edge, owner] = model.children;
    set(face, { Thick: thickness });
    set(edge, { Thick: thickness });
    set(child(edge, 'Trans'), { Y: 40 - thickness / 2 });
    set(child(owner, 'Trans'), { Z: thickness - originZ });
    const [entry] = catalog.children;
    set(entry, { MinZ: originZ - 40, MaxZ: originZ + 0.5 });
    const [first, second] = child(entry, 'Holes').children;
    const start = secondaryStart === 'edge' ? thickness : 0;
    set(first, { Z: originZ, Depth: thickness });
    set(second, { Z: originZ - start, Depth: 40 - start });
    if (mesh && originZ) {
      const data = child(entry, 'TriData').value;
      let at = 4;
      for (let i = 0; i < data.readUInt32LE(); i++) {
        at += 4 + 2 * data.readUInt32LE(at) + 16 * 8 + 1;
        const count = data.readUInt32LE(at);
        at += 4;
        for (let j = 0; j < count; j++, at += 112)
          for (let k = at + 8; k < at + 36; k += 12) data.writeFloatLE(data.readFloatLE(k) + originZ, k);
      }
    }
    edit?.(model, catalog);
  } });
}
