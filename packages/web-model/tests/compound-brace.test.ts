import { Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { makeCompoundBrace } from '../src/compound-brace.js';
import { compileCompoundAssembly } from '../src/compound-geometry.js';
import { estimateScene } from '../src/estimate.js';
import { glbParts, readGlbArtifact, readGlbTriangles } from '../src/glb-artifact.js';
import { makeGlb } from '../src/glb.js';
import { nativeContour, nativeValue, readNativeArtifact } from '../src/native-artifact.js';
import { material } from '../src/spec.js';
import { verifyB3dParts } from '../src/verify-b3d.js';
import { verifyGlbParts } from '../src/verify-glb.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

const member: Parameters<typeof makeCompoundBrace>[0] = {
  id: 'diagonal', name: 'Diagonal', from: [0, 50, 10], to: [480, 410, 10],
  widthMm: 16, stockDepthMm: 8, planeNormal: [0, 0, 1], color: '#262224',
};

describe('compound metal brace stock', () => {
  it('uses a true diagonal with a rectangular cross section and seats to the apron face', () => {
    const result = compileCompoundAssembly({ name: 'Apron and diagonal', nodes: [makeCompoundBrace(member), {
      id: 'apron', name: 'Apron', kind: 'panel', panel: {
        plane: 'xy', x: -12, z: 14, uSize: 510, vSize: 430, thickness: 16, materialId: 'board-graphite-16-sketch',
      },
    }], relations: [{ kind: 'contact', lowerId: 'diagonal', upperId: 'apron', axis: 'z' }] });
    expect(result.relations[0].areaMm2).toBeCloseTo(600 * 16, 1);
    expect(result.scene.solids?.[0].role).toBe('brace');
    const glb = makeGlb(result.scene);
    verifyGlbParts(glb, result.scene);
    const vertices = [...readGlbTriangles(glb, result.scene, new Map(), new Set(['diagonal/solid']))]
      .flatMap(({ triangle }) => triangle).map(point => new Vector3(...point).sub(new Vector3(...member.from)));
    const along = new Vector3(.8, .6, 0), depth = new Vector3(...member.planeNormal), across = depth.clone().cross(along);
    for (const [axis, low, high] of [[along, 0, 600], [across, -8, 8], [depth, -4, 4]] as const) {
      const projected = vertices.map(point => point.dot(axis));
      expect(Math.min(...projected)).toBeCloseTo(low, 3);
      expect(Math.max(...projected)).toBeCloseTo(high, 3);
    }
  });

  it.skipIf(!hasB3dExporter)('preserves arbitrary planar 3D cap locations in the saved native extrusion', () => {
    const brace: typeof member = { ...member, from: [500, 20, 300], to: [100, 340, 700], planeNormal: [1, 0, 1] };
    const { scene } = compileCompoundAssembly({ name: 'Slanted metal stock', nodes: [makeCompoundBrace(brace)] });
    const bytes = exportB3dBytesForTest(scene);
    verifyB3dParts(bytes, scene);
    const native = readNativeArtifact(bytes).get('diagonal/solid')!;
    const contour = nativeContour(native.node, 'Contour');
    const center = contour.reduce((sum, edge) => {
      if (edge.type !== 'line') throw Error('Expected rectangular section.');
      return sum.add(new Vector3(...edge.start, 0));
    }, new Vector3()).multiplyScalar(1 / contour.length);
    const start = center.clone().applyMatrix4(native.world), length = Number(nativeValue(native.node, 'Thickness'));
    const end = center.clone().setZ(length).applyMatrix4(native.world);
    expect(start.distanceTo(new Vector3(...brace.from))).toBeLessThan(.001);
    expect(end.distanceTo(new Vector3(...brace.to))).toBeLessThan(.001);
  });

  it('rejects degenerate or out-of-plane members before generating stock', () => {
    expect(() => makeCompoundBrace({ ...member, to: member.from })).toThrow(/длину/u);
    expect(() => makeCompoundBrace({ ...member, stockDepthMm: 0 })).toThrow(/сечение/u);
    expect(() => makeCompoundBrace({ ...member, planeNormal: [0, 0, 0] })).toThrow(/нормаль/u);
    expect(() => makeCompoundBrace({ ...member, to: [480, 410, 100] })).toThrow(/одной плоскости/u);
  });

  it('uses measured top area and supplied panel thickness with an estimated grained finish', () => {
    const id = 'worktop-wood-finish-sketch';
    const { scene, spec } = compileCompoundAssembly({ name: 'Thin top with a wood finish', nodes: [{
      id: 'top', name: 'Top', kind: 'panel', appearance: { color: '#554136' }, panel: {
        plane: 'xz', uSize: 1575, vSize: 790, thickness: 11, role: 'countertop', materialId: id,
      },
    }] });
    const estimate = estimateScene(scene, spec);
    const line = estimate.groups.find(group => group.id === 'board')?.items[0];
    expect(line).toMatchObject({ id, quantity: 1575 * 790 / 1_000_000, unit: 'м²', priceStatus: 'missing' });
    expect(line?.note).toMatch(/подлежат подтверждению/u);
    expect(scene.panels[0].max[1] - scene.panels[0].min[1]).toBe(11);
    expect(material(id).stockWidth).toBeUndefined();
    expect(material('worktop-oak')).toMatchObject({ thickness: 38, stockWidth: 650, unit: 'м' });
    const glb = makeGlb(scene), asset = readGlbArtifact(glb);
    verifyGlbParts(glb, scene);
    const top = [...glbParts(asset)].find(part => part.id === 'top/panel')!;
    expect(asset.doc.materials[top.primitives[0].material].pbrMetallicRoughness?.baseColorTexture).toBeDefined();
  });
});
