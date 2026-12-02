import { describe, expect, it } from 'vitest';
import { rectangle, transformPath } from '../src/contours.js';
import { edgeFingerPull } from '../src/edge-recess.js';
import { makeGlb } from '../src/glb.js';
import { checkProductionJoints } from '../src/production-joints.js';
import type { ProductionCheckKind, ProductionChecks } from '../src/production-checks-types.js';
import { materialOptions, type Motion, type Scene, type ScenePanel, type Solid, type Vec3 } from '../src/spec.js';

const board = 'board-oak';
const edge = (segmentIndex: number, contourIndex = 0) => ({
  contourIndex, segmentIndex, materialId: 'edge-oak', thickness: 1, width: 20,
});

function panel(id: string, min: Vec3, size: Vec3, extra: Partial<ScenePanel> = {}): ScenePanel {
  return { id, moduleId: 'case', name: id, materialId: board, role: 'loose', plane: 'xy', min,
    max: [min[0] + size[0], min[1] + size[1], min[2] + size[2]], edges: [], holes: [], ...extra };
}

function fastener(id: string, min: Vec3, role?: string): Solid {
  return { id, moduleId: 'case', name: 'Шуруп', materialId: 'metal-zinc', role, min,
    max: [min[0] + 8, min[1] + 8, min[2] + 8], frame: { origin: min, rotation: [0, 0, 0, 1] },
    geometry: { kind: 'extrusion', height: 8, contours: [rectangle(8, 8)] } };
}

function scene(panels: ScenePanel[], extra: Partial<Scene> = {}): Scene {
  return { name: 'Производственная проверка', units: 'mm', modules: [{ id: 'case', name: 'Тумба' }],
    materials: materialOptions(), bounds: { min: [-100, -100, 0], max: [900, 600, 200] }, panels, ...extra };
}

const door: Motion = { id: 'hinge', label: 'Деталь с петлёй', kind: 'door', base: 0, tracks: [
  { type: 'hinge', partIds: ['leaf'], pivot: [0, 0, 0], axis: [0, 0, 1], angleDegrees: 90 },
] };

function hingedShelf(motions = [door]) {
  return scene([panel('leaf', [0, 0, 0], [100, 20, 18], { role: 'front' }),
    panel('shelf', [-13, 70, 2], [15, 12, 16], { role: 'shelf' })], { motions });
}

const byKind = (result: ProductionChecks, kind: ProductionCheckKind) => result.findings.filter(row => row.kind === kind);
const status = (result: ProductionChecks, kind: ProductionCheckKind) => result.checks.find(row => row.kind === kind);

describe('производственные проверки контактов и кромок', () => {
  it('предупреждает только об явно обозначенном и пространственно оторванном крепеже', () => {
    const model = scene([panel('host', [0, 0, 0], [80, 60, 18])], { solids: [
      fastener('detached', [210, 210, 20], 'fastener'), fastener('possibly-mounted', [15, 15, 18.6], 'fastener'),
      fastener('hardware', [500, 300, 50], 'hardware'), fastener('proxy', [600, 200, 50], 'hardware_proxy'),
      fastener('unclassified', [700, 200, 50]),
    ] });
    const result = checkProductionJoints(model, makeGlb(model));
    const rows = byKind(result, 'fastener');
    expect(rows.filter(row => row.severity === 'warning').map(row => row.partIds)).toEqual([['detached']]);
    for (const id of ['possibly-mounted', 'hardware', 'proxy']) expect(rows).toContainEqual(expect.objectContaining({
      severity: 'info', partIds: [id],
    }));
    expect(status(result, 'fastener')).toMatchObject({ coverage: 'partial', examined: 2 });
  });

  it('не устанавливает отрыв по названию, отсутствующей опоре или недоступной сетке', () => {
    const model = scene([], { solids: [fastener('standalone', [0, 0, 10], 'fastener')] });
    const standalone = checkProductionJoints(model, makeGlb(model));
    expect(byKind(standalone, 'fastener').some(row => row.severity === 'warning')).toBe(false);
    expect(status(standalone, 'fastener')).toMatchObject({ coverage: 'unavailable', note: expect.any(String) });

    const withoutMesh = checkProductionJoints({ ...model, panels: [panel('host', [100, 0, 0], [100, 100, 18])] }, Buffer.alloc(0));
    expect(byKind(withoutMesh, 'fastener').some(row => row.severity === 'warning')).toBe(false);
    expect(status(withoutMesh, 'fastener')).toMatchObject({ coverage: 'unavailable', note: expect.any(String) });
  });

  it('фиксирует неподтверждённые записи крепежа и не объявляет полную проверку', () => {
    const model = scene([panel('host', [0, 0, 0], [80, 60, 18])], { unresolvedB3dFasteners: 10 });
    const unresolved = checkProductionJoints(model, makeGlb(model));
    expect(status(unresolved, 'fastener')).toMatchObject({
      coverage: 'partial', examined: 0, unresolvedB3dFasteners: 10, note: expect.stringMatching(/крепёж.*10 экз\./iu),
    });
    expect(byKind(unresolved, 'fastener')).toEqual([]);

    const mixed = { ...model, solids: [fastener('could-touch-missing-fitting', [210, 210, 20], 'fastener')] };
    const examined = checkProductionJoints(mixed, makeGlb(mixed));
    expect(status(examined, 'fastener')).toMatchObject({
      coverage: 'partial', examined: 1, unresolvedB3dFasteners: 10, note: expect.stringMatching(/крепёж.*10 экз\./iu),
    });
    expect(byKind(examined, 'fastener')).toMatchObject([{ severity: 'info' }]);
  });

  it('сообщает ненулевой объём конфликта известной петли и полки в одной проверенной позе', () => {
    const model = hingedShelf();
    const before = structuredClone(model);
    const result = checkProductionJoints(model, makeGlb(model));
    expect(byKind(result, 'hinge-shelf')).toEqual([expect.objectContaining({ severity: 'warning', partIds: ['leaf', 'shelf'],
      angleDegrees: expect.any(Number), volumeMm3: expect.any(Number) })]);
    const hit = byKind(result, 'hinge-shelf')[0]!;
    expect(hit.angleDegrees).toBeGreaterThan(0);
    expect(hit.angleDegrees).toBeLessThanOrEqual(90);
    expect(hit.volumeMm3).toBeGreaterThan(1);
    expect(status(result, 'hinge-shelf')).toMatchObject({ coverage: 'checked', examined: 1, note: expect.stringMatching(/поз/iu) });
    expect(model).toEqual(before);
  });

  it('не считает совпадение габаритов конфликтом, когда деталь проходит внутри большого проёма', () => {
    const opening = transformPath(rectangle(140, 140), ([x, y]) => [x + 30, y + 30]);
    const model = scene([panel('leaf', [-8, -8, 0], [16, 16, 18], { role: 'front' }),
      panel('shelf', [-100, -100, 2], [200, 200, 16], { role: 'shelf', contours: [rectangle(200, 200), opening] })],
    { motions: [door] });
    const result = checkProductionJoints(model, makeGlb(model));
    expect(byKind(result, 'hinge-shelf')).toEqual([]);
    expect(status(result, 'hinge-shelf')).toMatchObject({ coverage: 'checked', examined: 1 });
  });

  it('учитывает открытую опорную полку и отсутствие подтверждённой роли', () => {
    const swing = { ...door, requiresOpen: ['slide'] };
    const slide: Motion = { id: 'slide', label: 'Выдвигаемая полка', kind: 'drawer', base: 0, tracks: [
      { type: 'slide', partIds: ['shelf'], offset: [400, 0, 0] },
    ] };
    const dependent = hingedShelf([swing, slide]);
    const result = checkProductionJoints(dependent, makeGlb(dependent));
    expect(byKind(result, 'hinge-shelf')).toEqual([]);
    expect(status(result, 'hinge-shelf')?.coverage).toBe('checked');

    const estimatedDependency = checkProductionJoints({ ...dependent, estimatedMotionIds: [slide.id] }, makeGlb(dependent));
    expect(byKind(estimatedDependency, 'hinge-shelf')).toEqual([]);
    expect(status(estimatedDependency, 'hinge-shelf')).toMatchObject({ coverage: 'unavailable', examined: 0 });

    const model = hingedShelf();
    const unclassified = { ...model, panels: model.panels.map(part => part.id === 'shelf' ? { ...part, role: 'loose', name: 'Полка' } : part) };
    const unknown = checkProductionJoints(unclassified, makeGlb(unclassified));
    expect(byKind(unknown, 'hinge-shelf')).toEqual([]);
    expect(status(unknown, 'hinge-shelf')).toMatchObject({ coverage: 'unavailable', examined: 0 });

    const estimated = checkProductionJoints({ ...model, estimatedMotionIds: [door.id] }, makeGlb(model));
    expect(byKind(estimated, 'hinge-shelf')).toEqual([]);
    expect(status(estimated, 'hinge-shelf')).toMatchObject({ coverage: 'unavailable', examined: 0 });

    const unverified = checkProductionJoints({ ...model, importWarnings: [
      { partId: 'shelf', code: 'UNSUPPORTED_B3D_MACHINING', count: 1 },
    ] }, makeGlb(model));
    expect(byKind(unverified, 'hinge-shelf')).toEqual([]);
    expect(status(unverified, 'hinge-shelf')).toMatchObject({ coverage: 'partial', examined: 0 });
  });

  it('сообщает только отсутствие записи на внешнем контуре, учитывая проём, выборку и неизвестную обработку', () => {
    const opening = transformPath(rectangle(30, 30), ([x, y]) => [x + 75, y + 50]);
    const model = scene([
      panel('front', [0, 0, 0], [200, 140, 18], { role: 'front', materialId: 'front-oak',
        contours: [rectangle(200, 140), opening], edges: [edge(1), edge(3, 1)],
        milling: [edgeFingerPull('bottom', [200, 140], 80, 12, 8, 40, 'min')] }),
      panel('unknown-outline', [260, 0, 0], [100, 120, 18]),
    ], { importWarnings: [{ partId: 'unknown-outline', code: 'UNSUPPORTED_B3D_EDGE_TREATMENTS', count: 1 }] });
    const result = checkProductionJoints(model, Buffer.alloc(0));
    expect(byKind(result, 'edge')).toEqual([2, 3].map(segmentIndex => expect.objectContaining({
      severity: 'info', message: 'Не указана кромка', partIds: ['front'], contourIndex: 0, segmentIndex,
    })));
    expect(status(result, 'edge')).toMatchObject({ coverage: 'partial', examined: 3, note: expect.any(String) });
  });
});
