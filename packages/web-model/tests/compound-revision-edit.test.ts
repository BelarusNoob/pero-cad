import { describe, expect, it } from 'vitest';
import type { CompoundPhotoPlan } from '../src/compound-design.js';
import { compileCompoundAssembly, compoundAssemblySchema, verifyCompoundAssemblyGeometry } from '../src/compound-geometry.js';
import { applyCompoundRevision, type CompoundRevisionOperation } from '../src/compound-revision-edit.js';
import { line, rectangle, transformPath } from '../src/contours.js';
import { makeGlb } from '../src/glb.js';
import { compileScene } from '../src/scene.js';
import type { WebSpec } from '../src/spec.js';
import { verifyB3dParts } from '../src/verify-b3d.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

function profile(id: string, x: number, y: number, length: number, height: number) {
  return { kind: 'solid' as const, id, name: id, solid: {
    x, y, z: -250, rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] as [number, number, number, number],
    materialId: 'metal-stainless', geometry: { kind: 'extrusion' as const, height: length, contours: [
      rectangle(50, height), rectangle(44, height - 6).reverse()
        .map(({ start: [a, b], end: [c, d] }) => line([c + 3, d + 3], [a + 3, b + 3])),
    ] },
  } };
}

function fixture(): CompoundPhotoPlan {
  return { sourceHash: 'premapped-test-photo',
    evidence: {
      image: 1, imageSize: { width: 1800, height: 800 },
      camera: [[1, 0, 0, 0], [0, 0, 0, 400], [0, 0, 0, 1]], assumptions: [], regions: [], anchors: [],
      anchor: { nodeId: 'top', face: 'top', edge: 0, lengthMm: 1800, quote: '1800 mm', from: [0, 400], to: [1800, 400] },
    },
    input: compoundAssemblySchema.parse({
      name: 'Worktop, rail and return',
      anchor: { nodeId: 'top', segmentIndex: 0, lengthMm: 1800 },
      nodes: [
        { kind: 'casework', id: 'return', name: 'Drawer return', block: {
          x: 1500, y: 0, z: 100, yaw: 90, width: 1000, depth: 430, height: 500, flushFacades: true,
          bays: [{ id: 'bank', name: 'Bank', width: 1000, zones: [{ id: 'drawers', name: 'Drawers', height: 500,
            front: { kind: 'drawers', count: 2, travel: 350 } }] }],
        } },
        { kind: 'panel', id: 'top', name: 'Worktop', panel: {
          plane: 'xz', y: 638, z: -600, uSize: 1800, vSize: 600, thickness: 10, materialId: 'worktop-oak',
        } },
        { kind: 'panel', id: 'core', name: 'Underlay', panel: {
          plane: 'xz', x: 20, y: 620, z: -580, uSize: 1760, vSize: 560, thickness: 18, materialId: 'worktop-oak',
        } },
        { kind: 'panel', id: 'bearing', name: 'Cabinet bearing', panel: {
          plane: 'xy', x: 1550, y: 500, z: -300, uSize: 80, vSize: 120, thickness: 50, materialId: 'metal-stainless',
        } },
        { kind: 'panel', id: 'leg', name: 'Floor support', panel: {
          plane: 'xy', x: 200, y: 0, z: -300, uSize: 50, vSize: 350, thickness: 50, materialId: 'metal-stainless',
        } },
        profile('rail', 200, 350, 600, 200),
        profile('extension', 800, 530, 750, 20),
      ],
      relations: [
        { kind: 'ground', nodeId: 'leg' }, { kind: 'ground', nodeId: 'return' },
        { kind: 'contact', lowerId: 'leg', upperId: 'rail' },
        { kind: 'contact', lowerId: 'rail', upperId: 'extension', axis: 'x' },
        { kind: 'contact', lowerId: 'extension', upperId: 'bearing', axis: 'x', minAreaMm2: 50 },
        { kind: 'contact', lowerId: 'return', upperId: 'bearing' },
        { kind: 'contact', lowerId: 'bearing', upperId: 'core' },
        { kind: 'contact', lowerId: 'core', upperId: 'top' },
      ],
    }),
  };
}

const operations: CompoundRevisionOperation[] = [
  { action: 'rotateCasework', nodeId: 'return', angleDegrees: 180 },
  { action: 'fitMemberToFaces', nodeId: 'extension', constraints: [
    { kind: 'contact', axis: 'x', side: 'max', targetId: 'return', targetSide: 'nearest' },
    { kind: 'align', axis: 'y', side: 'min', targetId: 'rail', targetSide: 'min' },
    { kind: 'contact', axis: 'y', side: 'max', targetId: 'core', targetSide: 'min' },
  ], replaceContacts: [{ nodeId: 'bearing', axis: 'x' }] },
];

function upperBrace(plan: CompoundPhotoPlan) {
  plan.input = compoundAssemblySchema.parse({ ...plan.input, nodes: [...plan.input.nodes, {
    id: 'brace', name: 'Upper diagonal brace', kind: 'solid',
    solid: { x: 400, y: 550, z: -270, rotation: [0, Math.sin(.37), 0, Math.cos(.37)],
      materialId: 'metal-stainless',
      geometry: { kind: 'extrusion', height: 12,
        contours: [[line([0, 0], [18, 0]), line([18, 0], [42, 70]), line([42, 70], [24, 70]), line([24, 70], [0, 0])]],
      },
    },
  }], relations: [...plan.input.relations,
    { kind: 'contact', lowerId: 'rail', upperId: 'brace', axis: 'y' },
    { kind: 'contact', lowerId: 'brace', upperId: 'core', axis: 'y' },
  ] });
  return plan;
}

describe('typed compound revision', () => {
  it('turns the cabinet and seats the same hollow profile on actual upper and side faces', () => {
    const plan = fixture(), stock = compileCompoundAssembly(plan.input);
    const saved: WebSpec = JSON.parse(JSON.stringify(stock.spec));
    saved.motions![0].label = 'Upper drawer';
    saved.objectEdits = [
      ...(saved.objectEdits ?? []),
      { action: 'setAppearance', target: { kind: 'module', id: 'top' }, color: '#463b34' },
    ];
    const changed = applyCompoundRevision(plan, operations, saved);
    expect(changed.kind).toBe('propose');
    if (changed.kind !== 'propose') throw new Error(changed.text);
    expect(changed.spec.objectEdits).toEqual(saved.objectEdits);
    expect(changed.spec.modules[0]).toMatchObject({ yaw: 270, width: 1000, depth: 430, height: 500 });
    const scene = compileScene(changed.spec), glb = makeGlb(scene);
    const proof = verifyCompoundAssemblyGeometry(changed.compoundPlan!.input, scene, glb);
    expect(proof.anchor?.lengthMm).toBe(1800);
    for (const [i, coordinate] of proof.nodes.return.bounds.min.entries())
      expect(coordinate).toBeCloseTo(stock.nodes.return.bounds.min[i], 3);
    expect(proof.nodes.return.motionIds).toEqual(stock.nodes.return.motionIds);
    expect(scene.motions?.[0]).toMatchObject({ label: 'Upper drawer', base: 0, tracks: [{ type: 'slide', offset: [350, 0, 0] }] });
    const joined = proof.relations.filter(link => link.kind === 'contact' && link.lowerId === 'extension');
    expect(joined).toEqual(expect.arrayContaining([
      expect.objectContaining({ upperId: 'return', upperPartIds: ['return/back'], minAreaMm2: 50,
        partIds: ['extension/solid', 'return/back'], areaMm2: expect.any(Number) }),
      expect.objectContaining({ upperId: 'core', partIds: ['extension/solid', 'core/panel'] }),
    ]));
    expect(joined.every(link => link.areaMm2! > 500)).toBe(true);
    expect(joined.some(link => link.kind === 'contact' && link.upperId === 'bearing')).toBe(false);
    const original = compileScene(saved);
    expect(scene.panels.filter(part => part.moduleId !== 'return')).toEqual(original.panels.filter(part => part.moduleId !== 'return'));
    if (hasB3dExporter) verifyB3dParts(exportB3dBytesForTest(scene), scene);
  });

  it('rejects a facade as an external wall even when the cabinet envelope is reachable', () => {
    const plan = fixture(), saved = compileCompoundAssembly(plan.input).spec;
    expect(() => applyCompoundRevision(plan, [operations[1]], saved)).toThrow(expect.objectContaining({
      compoundConstraint: expect.objectContaining({ kind: 'fixed-wall', reason: 'missing', nodeId: 'extension',
        targetId: 'return', movingFacadePartIds: [expect.stringMatching(/drawer.*face\/panel/u)] }),
    }));
    expect(plan.input.nodes.find(node => node.id === 'return')).toMatchObject({ block: { yaw: 90 } });
  });

  it('rejects a gap in actual solid stock even when the upper envelopes align', () => {
    const plan = fixture();
    const core = plan.input.nodes.find(node => node.id === 'core');
    if (core?.kind !== 'panel') throw new Error('Missing test underlay');
    core.panel.outline = 'custom';
    core.panel.contours = [rectangle(1760, 560), transformPath(rectangle(720, 70), ([u, v]) => [u + 770, v + 270])];
    expect(() => applyCompoundRevision(plan, operations)).toThrow(/не соприкасаются/u);
  });

  it('uses the verified continuation for two joints when fitting the main rail would consume the brace', () => {
    const plan = upperBrace(fixture()), stock = compileCompoundAssembly(plan.input);
    const roof: CompoundRevisionOperation = { action: 'fitMemberToFaces', nodeId: 'rail', scope: 'continuousMember',
      constraints: [{ kind: 'contact', axis: 'y', side: 'max', targetId: 'core', targetSide: 'min' }] };
    const end: CompoundRevisionOperation = { action: 'fitMemberToFaces', nodeId: 'extension', scope: 'continuousMember', constraints: [
      { kind: 'contact', axis: 'x', side: 'max', targetId: 'return', targetSide: 'nearest' },
    ], replaceContacts: [{ nodeId: 'bearing', axis: 'x' }] };
    expect(() => applyCompoundRevision(plan, [operations[0], { ...roof, scope: 'selectedNode' }, end], stock.spec))
      .toThrow(expect.objectContaining({ compoundConstraint: expect.objectContaining({
        kind: 'contact', reason: 'gap', lowerId: 'rail', upperId: 'brace', axis: 'y', gapMm: expect.closeTo(-70, 2),
      }) }));
    const solved = applyCompoundRevision(plan, [operations[0], roof, end], stock.spec);
    expect(solved.kind).toBe('propose');
    if (solved.kind !== 'propose') throw new Error(solved.text);
    const actual = compileScene(solved.spec);
    const result = verifyCompoundAssemblyGeometry(solved.compoundPlan!.input, actual);
    expect(result.nodes.rail.bounds).toEqual(stock.nodes.rail.bounds);
    expect(result.nodes.brace.bounds).toEqual(stock.nodes.brace.bounds);
    expect(result.nodes.extension.bounds.min[1]).toBeCloseTo(350);
    expect(result.nodes.extension.bounds.max[1]).toBeCloseTo(620);
    expect(result.relations).toEqual(expect.arrayContaining([
      expect.objectContaining({ lowerId: 'extension', upperId: 'return', upperPartIds: ['return/back'] }),
      expect.objectContaining({ lowerId: 'extension', upperId: 'core', areaMm2: expect.any(Number) }),
      expect.objectContaining({ lowerId: 'rail', upperId: 'brace', areaMm2: expect.any(Number) }),
      expect.objectContaining({ lowerId: 'brace', upperId: 'core', areaMm2: expect.any(Number) }),
    ]));
    if (hasB3dExporter) verifyB3dParts(exportB3dBytesForTest(actual), actual);
  });

  it('reseats a sloped support while keeping its footprint and opposite end seat', () => {
    const plan = upperBrace(fixture());
    plan.input = compoundAssemblySchema.parse({ ...plan.input, nodes: [...plan.input.nodes, {
      kind: 'panel', id: 'datum', name: 'Fixed reference panel', panel: {
        plane: 'xz', y: 575, z: -120, uSize: 40, vSize: 40, thickness: 8, materialId: 'worktop-oak',
      },
    }] });
    const stock = compileCompoundAssembly(plan.input);
    const solved = applyCompoundRevision(plan, [{ action: 'fitMemberToFaces', nodeId: 'rail', scope: 'selectedNode',
      constraints: [{ kind: 'align', axis: 'y', side: 'max', targetId: 'datum', targetSide: 'min' }] }], stock.spec);
    expect(solved.kind).toBe('propose');
    if (solved.kind !== 'propose') throw new Error(solved.text);
    const after = verifyCompoundAssemblyGeometry(solved.compoundPlan!.input, compileScene(solved.spec));
    expect(after.nodes.brace.bounds.min[1]).toBeCloseTo(575);
    expect(after.nodes.brace.bounds.max).toEqual(stock.nodes.brace.bounds.max);
    expect(after.nodes.brace.bounds.min[0]).toBe(stock.nodes.brace.bounds.min[0]);
    expect(after.nodes.brace.bounds.min[2]).toBe(stock.nodes.brace.bounds.min[2]);
    expect(after.relations).toEqual(expect.arrayContaining([
      expect.objectContaining({ lowerId: 'rail', upperId: 'brace', areaMm2: expect.any(Number) }),
      expect.objectContaining({ lowerId: 'brace', upperId: 'core', areaMm2: expect.any(Number) }),
    ]));
  });

  it('leaves multiple proven placements for the same joint to the user', () => {
    const plan = upperBrace(fixture());
    plan.input = compoundAssemblySchema.parse({ ...plan.input,
      nodes: [...plan.input.nodes, profile('other-extension', 100, 530, 100, 20)],
      relations: [...plan.input.relations, { kind: 'contact', lowerId: 'other-extension', upperId: 'rail', axis: 'x' }],
    });
    expect(() => applyCompoundRevision(plan, [{ action: 'fitMemberToFaces', nodeId: 'rail', scope: 'continuousMember',
      constraints: [{ kind: 'contact', axis: 'y', side: 'max', targetId: 'core', targetSide: 'min' }],
    }])).toThrow(/несколько допустимых площадок/u);
  });

  it('integrates an authorized fixed wall at a divider with both moving facades preserved', () => {
    const plan = upperBrace(fixture());
    const returned = plan.input.nodes.find(node => node.id === 'return');
    if (returned?.kind !== 'casework') throw new Error('Missing test cabinet');
    plan.input = compoundAssemblySchema.parse({ ...plan.input, nodes: plan.input.nodes.map(node => node === returned ? {
      ...returned, block: { ...returned.block, bays: [
        { id: 'door', name: 'Door', width: 440, zones: [{ id: 'door', name: 'Door', height: 500, front: { kind: 'doors' } }] },
        { id: 'open', name: 'Opening', width: 120, zones: [{ id: 'open', name: 'Opening', height: 500 }] },
        { id: 'bank', name: 'Bank', width: 440, zones: [{ id: 'drawers', name: 'Drawers', height: 500,
          front: { kind: 'drawers', count: 2, travel: 350 } }] },
      ] },
    } : node) });
    const stock = compileCompoundAssembly(plan.input);
    const solved = applyCompoundRevision(plan, [{ action: 'fitMemberToFaces', nodeId: 'rail', scope: 'continuousMember',
      constraints: [
        { kind: 'contact', axis: 'y', side: 'max', targetId: 'core', targetSide: 'min' },
        { kind: 'contact', axis: 'x', side: 'max', targetId: 'return', targetSide: 'nearest', whenMissingFixedWall: 'integrateStile' },
      ] }], stock.spec);
    expect(solved.kind).toBe('propose');
    if (solved.kind !== 'propose') throw new Error(solved.text);
    const afterScene = compileScene(solved.spec);
    const after = verifyCompoundAssemblyGeometry(solved.compoundPlan!.input, afterScene);
    const stile = afterScene.panels.find(part => part.moduleId === 'return' && !stock.nodes.return.partIds.includes(part.id));
    expect(stile?.role).toBe('partition');
    expect(solved.spec.modules[0]).toMatchObject({ yaw: 90, width: 1000, depth: 430, height: 500 });
    expect(after.nodes.return.motionIds).toEqual(stock.nodes.return.motionIds);
    expect(afterScene.motionWarnings).toBeUndefined();
    expect(after.relations).toContainEqual(expect.objectContaining({ lowerId: 'extension', upperId: 'return',
      upperPartIds: [stile?.id], areaMm2: expect.any(Number) }));
    if (hasB3dExporter) verifyB3dParts(exportB3dBytesForTest(afterScene), afterScene);
  });
});
