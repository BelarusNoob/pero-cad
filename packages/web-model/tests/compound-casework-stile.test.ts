import { describe, expect, it } from 'vitest';
import { integrateCaseworkStile, verifyCaseworkStile } from '../src/compound-casework-stile.js';
import { compileCompoundAssembly, type CompoundAssemblyInput } from '../src/compound-geometry.js';
import { makeGlb } from '../src/glb.js';
import type { Vec3 } from '../src/spec.js';
import { verifyB3dParts } from '../src/verify-b3d.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

type Casework = Extract<CompoundAssemblyInput['nodes'][number], { kind: 'casework' }>;

function cabinet(): Casework {
  return {
    id: 'cabinet', name: 'Cabinet', kind: 'casework',
    block: {
      x: 1320, z: 460, yaw: 90, width: 1100, height: 500, depth: 560, flushFacades: true,
      finishes: { boardMaterial: 'board-graphite-16-sketch', edgeMaterial: 'edge-graphite-sketch' },
      bays: [
        { id: 'drawers', name: 'Drawers', width: 360, zones: [{ id: 'bank', name: 'Drawers', height: 500,
          front: { kind: 'drawers', count: 3, travel: 380 } }] },
        { id: 'niche', name: 'Niche', width: 320, zones: [{ id: 'opening', name: 'Niche', height: 500, shelves: [308] }] },
        { id: 'door', name: 'Door', width: 420, zones: [{ id: 'leaf', name: 'Door', height: 500, front: { kind: 'doors' } }] },
      ],
    },
  };
}

const patch: { min: Vec3; max: Vec3 } = { min: [1320, 340, -325], max: [1320, 500, -250] };

describe('fixed casework joint', () => {
  it('connects the incoming member to the stationary divider and preserves the other cabinet parts', () => {
    const node = cabinet();
    const baseline = compileCompoundAssembly({ name: node.name, nodes: [node] });
    const before = baseline.scene;
    const fit = integrateCaseworkStile(node, { frontOverlap: patch })!;
    expect(fit.stile).toMatchObject({ bayId: 'door', side: 'left', width: 105,
      worldBounds: { min: [1320, 0, -325], max: [1336, 500, -220] } });
    const updated = { ...node, block: fit.block };
    const { scene, relations, nodes } = compileCompoundAssembly({ name: 'Joint', nodes: [updated, {
      id: 'member', name: 'Incoming member', kind: 'panel',
      panel: { plane: 'yz', x: 1230, y: 340, z: -325, thickness: 90, uSize: 160, vSize: 75,
        materialId: 'board-graphite-16-sketch' },
    }], relations: [{ kind: 'contact', lowerId: 'member', upperId: node.id, axis: 'x', upperPartIds: [fit.stile.partId] }] });
    expect(relations[0].areaMm2).toBeCloseTo(160 * 75, 1);
    expect(nodes[node.id].bounds).toEqual(baseline.nodes[node.id].bounds);
    const proof = verifyCaseworkStile(updated, scene, makeGlb(scene));
    expect(proof?.dividerPartId).toBe('cabinet-bay-divider-niche/panel');
    expect(proof?.dividerContactAreaMm2).toBeCloseTo(8 * (500 - 32), 1);
    expect(scene.motionWarnings ?? []).toEqual([]);

    const beforeDoor = before.motions!.find(motion => motion.kind === 'door')!;
    const door = scene.motions!.filter(motion => motion.kind === 'door');
    expect(door).toHaveLength(1);
    expect(door[0]).toMatchObject({ id: beforeDoor.id, tracks: [{ type: 'hinge', angleDegrees: 90,
      pivot: [1320, 2, -327], partIds: beforeDoor.tracks[0].partIds }] });
    const omitted = new Set([fit.stile.partId, ...beforeDoor.tracks[0].partIds]);
    expect(scene.panels.filter(part => part.moduleId === node.id && !omitted.has(part.id)))
      .toEqual(before.panels.filter(part => !omitted.has(part.id)));
    const drawerMotions = before.motions!.filter(motion => motion.kind === 'drawer');
    expect(drawerMotions).toHaveLength(3);
    expect(scene.motions!.filter(motion => motion.kind === 'drawer')).toEqual(drawerMotions);
    if (hasB3dExporter) verifyB3dParts(exportB3dBytesForTest(scene), scene);
  });

  it('accepts an allocated receiver next to the other side of a door after rotation', () => {
    const node = cabinet();
    node.block.yaw = 270;
    node.block.bays.reverse();
    const allocated = { bayId: 'door', side: 'right', width: 95 } as const;
    const fit = integrateCaseworkStile(node, { allocated });
    expect(fit?.block.frontStile).toEqual(allocated);
    expect(fit?.stile.worldBounds).toEqual({ min: [1304, 0, 785], max: [1320, 500, 880] });
    expect(fit?.stile.dividerContactAreaMm2).toBeCloseTo(8 * (500 - 32), 1);
  });

  it('rejects a misplaced or unrelated footprint and a cabinet without a single adjacent door', () => {
    const node = cabinet();
    expect(integrateCaseworkStile(node, { frontOverlap: patch, bayId: 'drawers' })).toBeUndefined();
    expect(integrateCaseworkStile(node, { frontOverlap: { ...patch, max: [1328, 500, -250] } })).toBeUndefined();
    expect(integrateCaseworkStile(node, { allocated: { bayId: 'door', side: 'left', width: 400 } })).toBeUndefined();
    node.block.bays[2].zones[0].front!.count = 2;
    expect(integrateCaseworkStile(node, { frontOverlap: patch })).toBeUndefined();
  });

  it('rejects a persisted receiver if the serialized cabinet divider leaves a gap', () => {
    const node = cabinet();
    const fit = integrateCaseworkStile(node, { frontOverlap: patch })!;
    const updated = { ...node, block: fit.block };
    const { scene } = compileCompoundAssembly({ name: node.name, nodes: [updated] });
    const divider = scene.panels.find(part => part.id === fit.stile.dividerPartId)!;
    divider.min[0] += 1;
    divider.max[0] += 1;
    expect(() => verifyCaseworkStile(updated, scene, makeGlb(scene))).toThrow(/не стыкуется/u);
  });
});
