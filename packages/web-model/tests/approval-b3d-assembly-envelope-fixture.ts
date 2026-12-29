import { makeAssemblyFixture } from '../../../scripts/acceptance/fixtures/approval-assembly.mjs';
import { encodeTree } from '../src/approval-b3d-assembly-codec.js';
import { field } from '../src/approval-b3d-assembly-layout.js';
import { readNativeApprovalModel, type NativeNode } from '../src/native-artifact.js';

export const envelopeSample = { ownerUid: 8503, faceUid: 8501, edgeUid: 8502 };
export const envelopeFastId = 5812;
export const manualEnvelope = { diameterMm: 10.5, projectionMm: 0, insertionMm: 35.25, confirmed: true } as const;

// Берём только две учебные плиты. Обе установки и определения собираем
// с нуля, в разных точках одной пары и с разными диаметрами каналов.
export function makeEnvelopeFixture(thickness: 16 | 18 = 16) {
  const tags = new WeakMap<NativeNode, number>(), sections: NativeNode[] = [];
  const { model, furnitureList } = readNativeApprovalModel(makeAssemblyFixture({ thickness, mesh: false }),
    section => sections.push(section), true, tags);
  const [face, edge] = model.children;
  field(face, 'ID').value = envelopeSample.faceUid;
  field(edge, 'ID').value = envelopeSample.edgeUid;
  for (const [i, panel] of [face, edge].entries()) {
    field(panel, 'Name').value = 'Board' + i;
    field(panel, 'Mat').value = 'MDF';
  }
  function node(name: string, type: number, value: NativeNode['value'], children: NativeNode[] = []) {
    const n = { name, value, children };
    tags.set(n, type);
    return n;
  }
  const group = (name: string, children: NativeNode[]) => node(name, 0, undefined, children);
  const numbers = (values: Record<string, number>) => Object.entries(values).map(([k, v]) => node(k, 5, v));
  function hole(x: number, radius: number, depth: number, mode: number) {
    return group('Hole', [
      ...numbers({ X: x, Y: 0, Z: 0, DirX: 1, DirY: 0, DirZ: 0, Radius: radius, Depth: depth }),
      node('DrillMode', 3, mode),
    ]);
  }
  model.children = [face, edge];
  furnitureList!.children = [];
  for (const i of [0, 1]) {
    const fastId = envelopeFastId + i, name = 'Screw X' + fastId;
    const r = 3.25 + i / 4, depth = 24.5 + i;
    model.children.push(group('Obj', [
      node('Type', 4, 3001), node('Name', 6, name), node('ID', 4, envelopeSample.ownerUid + i),
      group('Trans', numbers({ X: 35 + 55 * i, Y: 40, Z: thickness, Rx: 0, Ry: Math.SQRT1_2, Rz: 0, Rw: Math.SQRT1_2 })),
      group('Params', [group('User', [])]), node('FastID', 4, fastId), node('SalonType', 3, 0),
    ]));
    furnitureList!.children.push(group('F' + fastId, [
      node('Name', 6, name), node('FastID', 4, fastId), node('DatumMode', 3, 3), node('ParamType', 3, 1),
      ...numbers({ ParamOffset: thickness, MinX: 0, MinY: -r, MinZ: -r, MaxX: thickness + depth, MaxY: r, MaxZ: r }),
      group('Holes', [hole(0, r, thickness + (1 - i) * 1e-12, 1), hole(thickness, 2, depth, 2)]),
      node('RotHoleIndex', 4, -1), node('RotEdgeIndex', 4, -1),
    ]));
  }
  return encodeTree({ header: sections[0], document: sections[1], tags });
}
