import { describe, expect, it } from 'vitest';
import { compileCompoundAssembly, verifyCompoundAssemblyGeometry, type CompoundAssemblyInput } from '../src/compound-geometry.js';
import { line, rectangle, transformPath } from '../src/contours.js';
import { readGlbTriangles } from '../src/glb-artifact.js';
import { makeGlb } from '../src/glb.js';
import { applySceneEdits } from '../src/scene-edits.js';
import type { Vec2 } from '../src/spec.js';
import { verifyB3dParts } from '../src/verify-b3d.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

type Node = CompoundAssemblyInput['nodes'][number];
type Casework = Extract<Node, { kind: 'casework' }>;
const outline = (vertices: Vec2[]) => vertices.map((start, i) => line(start, vertices[(i + 1) % vertices.length]));

function desk(): CompoundAssemblyInput {
  const cabinet: Casework = {
    id: 'attached-case', name: 'Storage return', kind: 'casework',
    block: {
      x: 1320, y: 0, z: 460, yaw: 90, width: 1100, height: 500, depth: 560, flushFacades: true,
      finishes: { boardMaterial: 'board-graphite-16-sketch', edgeMaterial: 'edge-graphite-sketch' },
      bays: [
        { id: 'drawers', name: 'Drawers', width: 360, zones: [{ id: 'bank', name: 'Drawers', height: 500,
          front: { kind: 'drawers', count: 3, drawerHeights: [190, 160, 150], travel: 380 } }] },
        { id: 'niche', name: 'Opening', width: 320, zones: [{ id: 'open', name: 'Niche', height: 500, shelves: [308] }] },
        { id: 'door', name: 'Door', width: 420, zones: [{ id: 'door', name: 'Door', height: 500, front: { kind: 'doors' } }] },
      ],
    },
  };
  return {
    name: 'Workstation and storage return',
    nodes: [
      { id: 'desk-top', name: 'Tapered worktop', kind: 'panel', appearance: { color: '#594d44' }, panel: {
        plane: 'xz', role: 'countertop', materialId: 'worktop-oak', y: 700,
        uSize: 1800, vSize: 670, thickness: 28, outline: 'custom',
        contours: [outline([[0, 0], [1800, 0], [1760, 610], [45, 670]])],
      } },
      { id: 'support', name: 'Branched frame', kind: 'solid', solid: {
        x: 118, z: 570, materialId: 'metal-aluminum-graphite', role: 'leg-frame',
        rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2],
        geometry: { kind: 'extrusion', height: 26, contours: [outline([
          [0, 0], [32, 0], [135, 310], [255, 0], [288, 0], [160, 360], [212, 700],
          [185, 700], [133, 415], [79, 700], [46, 700], [105, 360],
        ])] },
      } },
      { id: 'step', name: 'Cabinet riser', kind: 'panel', panel: {
        plane: 'yz', x: 1430, z: 245, y: 500, uSize: 200, vSize: 200, thickness: 24,
        materialId: 'board-graphite-16-sketch',
      } },
      { id: 'screen', name: 'Divider', kind: 'panel', panel: {
        plane: 'xy', x: 450, z: 410, y: 728, uSize: 495, vSize: 250, thickness: 12, materialId: 'board-graphite-16-sketch',
      } },
      cabinet,
    ],
    anchor: { nodeId: 'desk-top', segmentIndex: 0, lengthMm: 1800 },
    relations: [
      { kind: 'ground', nodeId: 'support', minPatches: 2 }, { kind: 'ground', nodeId: 'attached-case' },
      { kind: 'contact', lowerId: 'support', upperId: 'desk-top' },
      { kind: 'contact', lowerId: 'attached-case', upperId: 'step' },
      { kind: 'contact', lowerId: 'step', upperId: 'desk-top' },
      { kind: 'contact', lowerId: 'desk-top', upperId: 'screen' },
      { kind: 'clearance', firstId: 'attached-case', secondId: 'support', axis: 'x', minMm: 1150 },
    ],
  };
}

function separatedCabinet(id: string, x: number): Casework {
  return { kind: 'casework', id, name: id, block: { x, width: 380, height: 625, depth: 480,
    bays: [{ id: 'bay', name: 'Bay', width: 380, zones: [{ id: 'zone', name: 'Zone', height: 625, shelves: 1 }] }],
  } };
}

describe('compound CAD', () => {
  it('preserves the signed edge, real contact patches, local cabinet topology and independent drawer travel', () => {
    const input = desk();
    const result = compileCompoundAssembly(input);
    const { scene, spec, nodes, anchor, relations } = result;
    expect(anchor?.partId).toBe('desk-top/panel');
    expect(anchor?.lengthMm).toBe(1800);
    expect(anchor?.meshLengthMm).toBeCloseTo(1800, 2);
    expect(scene.bounds.max[0]).toBe(1880);
    expect(relations[0].areaMm2).toBeCloseTo((32 + 33) * 26, 1);
    expect(relations[0].patchCount).toBe(2);
    expect(relations[2].areaMm2).toBeCloseTo((27 + 33) * 26, 1);
    expect(relations[4].partIds).toEqual(['step/panel', 'desk-top/panel']);
    expect(scene.panels.filter(part => part.role === 'front')).toHaveLength(1);
    expect(scene.panels.filter(part => part.role === 'drawer-front')).toHaveLength(3);
    expect(scene.panels.filter(part => part.role === 'shelf')).toHaveLength(1);
    expect(scene.motions?.map(motion => motion.id)).toEqual(nodes['attached-case'].motionIds);
    expect(scene.motionWarnings).toBeUndefined();

    const bytes = makeGlb(scene);
    expect(verifyCompoundAssemblyGeometry(input, scene, bytes)).toEqual({ nodes, anchor, relations });
    const drawer = scene.motions!.find(motion => motion.kind === 'drawer')!;
    const track = drawer.tracks[0];
    expect(track.type === 'slide' && track.offset).toEqual([-380, 0, -0]);
    expect(track.partIds).toHaveLength(6);
    const closed = [...readGlbTriangles(bytes, scene)];
    const open = [...readGlbTriangles(bytes, scene, new Map([[drawer.id, 1]]))];
    for (const [index, entry] of closed.entries()) {
      if (!track.partIds.includes(entry.partId!)) expect(open[index]).toEqual(entry);
      else expect(open[index].triangle[0][0]).toBeCloseTo(entry.triangle[0][0] - 380, 8);
    }
    expect(spec.modules.map(module => module.id)).toEqual(['attached-case']);
  });

  it('composes adjacent casework on an explicit side contact', () => {
    const adjacent = compileCompoundAssembly({ name: 'Pair of shelves',
      nodes: [separatedCabinet('left', -380), separatedCabinet('right', 0)],
      relations: [{ kind: 'contact', lowerId: 'left', upperId: 'right', axis: 'x' }],
    });
    expect(adjacent.relations[0].areaMm2).toBeGreaterThan(200_000);
    expect(adjacent.relations[0].partIds).toEqual(['left/side-r', 'right/side-l', 'left/back', 'right/back']);
    expect(adjacent.anchor).toBeUndefined();
  });

  it('retains an independently requested cabinet and its own operations', () => {
    const input = desk();
    const id = 'attached-case';
    const standalone = compileCompoundAssembly({ name: 'Cabinet only', nodes: input.nodes.filter(node => node.id === id),
      relations: [{ kind: 'ground', nodeId: id }],
    });
    expect(Object.keys(standalone.nodes)).toEqual([id]);
    expect(standalone.nodes[id].motionIds).toHaveLength(4);
    expect(standalone.spec.modules[0]).toMatchObject({ id, x: 1320, z: 460, yaw: 90 });
  });

  it('rejects contact over a cutout even when the panel and leg AABBs meet', () => {
    const input: CompoundAssemblyInput = { name: 'Cutout and misplaced post', nodes: [
      { id: 'top', name: 'Top', kind: 'panel', panel: { plane: 'xz', y: 600, uSize: 1000, vSize: 600, thickness: 30,
        materialId: 'worktop-oak', outline: 'custom', contours: [rectangle(1000, 600), transformPath(rectangle(150, 150),
          ([x, z]) => [x + 240, z + 200])] } },
      { id: 'post', name: 'Post', kind: 'panel', panel: { plane: 'xy', x: 270, z: 250, uSize: 40, vSize: 600,
        thickness: 40, materialId: 'metal-aluminum-graphite' } },
    ], relations: [{ kind: 'contact', lowerId: 'post', upperId: 'top' }] };
    expect(() => compileCompoundAssembly(input)).toThrow(/не соприкасаются/u);
  });

  it('distinguishes narrow sloping supports that only overlap in their envelopes from actual penetration', () => {
    const solid = { materialId: 'metal-aluminum-graphite', geometry: { kind: 'extrusion' as const,
      height: 20, contours: [outline([[0, 0], [20, 0], [110, 100], [90, 100]])] } };
    const input: CompoundAssemblyInput = { name: 'Diagonal rails', nodes: [
      { id: 'one', name: 'One', kind: 'solid', solid }, { id: 'two', name: 'Two', kind: 'solid', solid: { ...solid, x: 30 } },
    ] };
    expect(compileCompoundAssembly(input).nodes.two.bounds.min[0]).toBeCloseTo(30, 3);
    input.nodes[1] = { id: 'two', name: 'Two', kind: 'solid', solid: { ...solid, x: 15 } };
    expect(() => compileCompoundAssembly(input)).toThrow(/пересекаются/u);
  });

  it('rejects a real obstruction in the drawer sweep with a clear closed assembly', () => {
    const input = desk();
    input.nodes.push({ id: 'blocker', name: 'Obstruction', kind: 'panel', panel: {
      plane: 'yz', x: 1100, y: 0, z: 250, uSize: 300, vSize: 90, thickness: 35, materialId: 'board-graphite-16-sketch',
    } });
    expect(() => compileCompoundAssembly(input)).toThrow(/При движении/u);
  });

  it('requires a signed physical edge with matching mesh coverage', () => {
    const input = desk();
    input.anchor!.segmentIndex = 2;
    expect(() => compileCompoundAssembly(input)).toThrow(/при заданных 1800 мм/u);
    input.anchor!.segmentIndex = 0;
    const { scene } = compileCompoundAssembly(input);
    const modified = applySceneEdits(scene, [{ action: 'translate', target: { kind: 'part', id: 'desk-top/panel' }, delta: [0, 4, 0] }]);
    expect(() => verifyCompoundAssemblyGeometry(input, scene, makeGlb(modified))).toThrow(/не воспроизведено в GLB/u);
  });

  it.skipIf(!hasB3dExporter)('retains all authored shapes, poses and stock in a native B3D', () => {
    const { scene } = compileCompoundAssembly(desk());
    verifyB3dParts(exportB3dBytesForTest(scene), scene);
  });
});
