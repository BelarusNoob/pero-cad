import { describe, expect, it } from 'vitest';
import { createBlankSketchProjection, createSketchProjection } from '../src/approval-sketch-projection.js';
import type { SketchView } from '../src/approval-sketch-types.js';
import { line, rectangle } from '../src/contours.js';
import { readGlbArtifact, type GlbArtifact } from '../src/glb-artifact.js';
import { makeGlb } from '../src/glb.js';
import type { Scene, ScenePanel, Vec2, Vec3 } from '../src/spec.js';

const colors = { oak: '#41657a', red: '#ae5356', sand: '#cfb986', blue: '#315f91', green: '#33815b' };
const materialNames: Record<string, string> = { oak: 'Плита', red: 'Красный', sand: 'Песочный', blue: 'Синий', green: 'Зелёный' };
function panel(id: string, min: Vec3 = [0, 0, 0], max: Vec3 = [100, 100, 18], options: Partial<ScenePanel> = {}): ScenePanel {
  return {
    id, name: id, min, max, moduleId: 'body', materialId: 'oak', role: 'loose',
    plane: 'xy', edges: [], holes: [], ...options,
  };
}
function model(...panels: ScenePanel[]): Scene {
  return {
    units: 'mm', name: 'Эскиз проверки', panels,
    materials: Object.entries(colors).map(([id, color]) => ({
      id, color, name: materialNames[id],
      kind: id === 'sand' ? 'front' : 'board', thickness: 18, unit: 'м²',
    })),
    modules: [{ id: 'body', name: 'Корпус' }, { id: 'extension', name: 'Секция' }],
    bounds: { min: [-1000, -1000, -1000], max: [10_000, 10_000, 10_000] },
  };
}

function measured(view: SketchView, id: string) {
  const dimension = view.autoDimensions.find(dimension => dimension.id === id)!;
  const axis = dimension.axis === 'horizontal' ? 0 : 1;
  return Math.abs(dimension.to[axis] - dimension.from[axis]);
}

function alteredGlb(glb: Buffer, change: (doc: GlbArtifact['doc']) => void) {
  const asset = readGlbArtifact(glb);
  change(asset.doc);
  const bytes = Buffer.from(JSON.stringify(asset.doc));
  const json = Buffer.alloc(Math.ceil(bytes.length / 4) * 4, 32);
  bytes.copy(json);
  const bin = glb.subarray(asset.start - 8);
  const head = Buffer.from(glb.subarray(0, 20));
  head.writeUInt32LE(head.length + json.length + bin.length, 8);
  head.writeUInt32LE(json.length, 12);
  return Buffer.concat([head, json, bin]);
}

describe('ортогональные виды эскиза согласования', () => {
  it.each([
    { coverage: { unresolvedB3dSweepBodies: 2 }, note: 'Тела без подтверждённого положения сечения' },
    { coverage: { unresolvedB3dBendThickness: 3 }, note: 'Гибы без подтверждённой стороны толщины' },
  ])('не выдаёт габарит фрагмента с неполной геометрией за габарит изделия', ({ coverage, note }) => {
    const scene = { ...model(panel('body')), ...coverage };
    const { views } = createSketchProjection(scene, makeGlb(scene));
    for (const view of views) {
      expect(view.autoDimensions).toEqual([]);
      expect(view.note).toContain(note);
    }
    expect(views[0].paths.length).toBeGreaterThan(0);
    expect(views[0].anchors.length).toBeGreaterThan(0);
  });

  it('сохраняет мировые миллиметры повернутой детали и меняет вертикальную ось плана', () => {
    const scene = model(panel('rotated', [280, 80, 60], [400, 380, 78], {
      frame: { origin: [400, 80, 60], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2],
        width: 300, height: 120, thickness: 18 },
      contours: [rectangle(300, 120)],
    }));
    const { views, materials } = createSketchProjection(scene, makeGlb(scene));
    expect(views.map(view => view.id)).toEqual(['front', 'top', 'interior']);
    const [front, top, interior] = views;
    expect(measured(front, 'overall-width')).toBeCloseTo(120, 3);
    expect(measured(front, 'overall-height')).toBeCloseTo(300, 3);
    expect(measured(top, 'overall-width')).toBeCloseTo(120, 3);
    expect(measured(top, 'overall-height')).toBeCloseTo(18, 3);
    expect(front.paths).not.toEqual(top.paths);
    expect([front.widthMm, front.heightMm]).toEqual([interior.widthMm, interior.heightMm]);
    expect(front.paths).toEqual(interior.paths);
    expect(interior.note).toMatch(/фасад/iu);
    expect(materials).toEqual([{ id: 'oak', name: 'Плита', count: 1 }]);
  });

  it('рисует дальние поверхности первыми и раскрывает только подтверждённые фасады', () => {
    const scene = model(
      panel('door', [0, 0, 0], [100, 100, 6], { role: 'front', materialId: 'red' }),
      panel('body', [0, 0, 80], [100, 100, 98], { role: 'shelf', name: 'Фасад', materialId: 'oak' }),
      panel('profile-front', [110, 0, 0], [180, 90, 8], { materialId: 'sand' }),
      panel('door-with-hinge', [200, 0, 0], [280, 90, 8], { materialId: 'blue' }),
      panel('unconfirmed-door', [300, 0, 0], [380, 90, 8], { materialId: 'green' }),
    );
    scene.motions = [
      { id: 'verified', kind: 'door', base: 0, label: 'Дверь', tracks: [
        { type: 'hinge', partIds: ['door-with-hinge'], axis: [0, 1, 0], pivot: [200, 0, 0], angleDegrees: 90 },
      ] },
      { id: 'invalid', kind: 'door', base: 0, label: 'Связь без оси', tracks: [
        { type: 'hinge', partIds: ['unconfirmed-door'], axis: [0, 0, 0], pivot: [300, 0, 0], angleDegrees: 90 },
      ] },
    ];
    const { views } = createSketchProjection(scene, makeGlb(scene));
    const [front, , interior] = views;
    expect(front.paths[0].fill).toBe(colors.oak);
    expect(new Set(front.paths.map(path => path.fill))).toEqual(new Set(Object.values(colors)));
    expect(new Set(interior.paths.map(path => path.fill))).toEqual(new Set([colors.oak, colors.green]));
    expect(front.anchors.length).toBeGreaterThan(interior.anchors.length);
    expect([front.widthMm, front.heightMm]).toEqual([interior.widthMm, interior.heightMm]);
  });

  it('привязывает точки к фактическому контуру и показывает проверяемые размеры модулей', () => {
    const outline: Vec2[] = [[0, 0], [100, 0], [100, 40], [40, 40], [40, 100], [0, 100]];
    const scene = model(panel('angle', undefined, undefined, {
      contours: [outline.map((start, index) => line(start, outline[(index + 1) % outline.length]))],
    }), panel('next-module', [150, 0, 0], [350, 80, 18], { moduleId: 'extension' }));
    const [front] = createSketchProjection(scene, makeGlb(scene)).views;
    expect(measured(front, 'overall-width')).toBeCloseTo(350, 3);
    expect(front.autoDimensions.filter(dimension => dimension.id.startsWith('module-'))).toHaveLength(4);
    const projectedPoints = new Set(front.paths.flatMap(path =>
      [...path.d.matchAll(/[ML]\s*([0-9.]+)[, ]+([0-9.]+)/gu)].map(match => `${Number(match[1])}/${Number(match[2])}`)));
    expect(front.anchors.every(([x, y]) => projectedPoints.has(`${x}/${y}`))).toBe(true);
    expect(front.anchors.every(([x, y]) => x >= 0 && x <= front.widthMm && y >= 0 && y <= front.heightMm)).toBe(true);
    const left = Math.min(...front.anchors.map(point => point[0])), top = Math.min(...front.anchors.map(point => point[1]));
    const cornerNotInModel = front.anchors.some(([x, y]) => Math.abs(x - left - 100) < .001 && Math.abs(y - top) < .001);
    expect(cornerNotInModel).toBe(false);
  });

  it('ограничивает точки привязки и сохраняет реальные крайние вершины сложного контура', () => {
    const circle = Array.from({ length: 720 }, (_, index): Vec2 => [
      100 + 100 * Math.cos(index * Math.PI / 360), 100 + 100 * Math.sin(index * Math.PI / 360),
    ]);
    const scene = model(panel('many-vertices', [0, 0, 0], [200, 200, 18], {
      contours: [circle.map((vertex, index) => line(vertex, circle[(index + 1) % circle.length]))],
    }));
    const [front] = createSketchProjection(scene, makeGlb(scene)).views;
    expect(front.anchors).toHaveLength(512);
    for (const { from, to } of front.autoDimensions) {
      expect(front.anchors).toContainEqual(from);
      expect(front.anchors).toContainEqual(to);
    }
    const points = new Set(front.paths.flatMap(path =>
      [...path.d.matchAll(/[ML]\s*([0-9.]+)[, ]+([0-9.]+)/gu)].map(match => `${Number(match[1])}/${Number(match[2])}`)));
    expect(front.anchors.every(([x, y]) => points.has(`${x}/${y}`))).toBe(true);
  });

  it('оставляет только проверенные поверхности и предупреждает при превышении бюджета сетки', () => {
    const scene = model(panel('big'), panel('small', [200, 0, 0], [300, 100, 18], { materialId: 'blue', moduleId: 'extension' }));
    const glb = alteredGlb(makeGlb(scene), doc => {
      const big = doc.nodes.find(node => node.extras?.partId === 'big')!;
      const index = doc.meshes[big.mesh!].primitives[0].attributes.POSITION;
      doc.accessors[index].count = 3_000_000;
    });
    const [front] = createSketchProjection(scene, glb).views;
    expect(front.paths.length).toBeGreaterThan(0);
    expect(front.paths.every(path => path.fill === colors.blue)).toBe(true);
    expect(front.note).toMatch(/часть|неполный/iu);
    expect(front.autoDimensions.some(dimension => dimension.id === 'overall-width')).toBe(false);
    expect(measured(front, 'module-2-width')).toBeCloseTo(100, 3);
  });

  it('сохраняет спокойный пустой экран при повреждённой или чрезмерной GLB', () => {
    const scene = model(panel('part'));
    const oversize = Buffer.alloc(20);
    oversize.writeUInt32LE(64 * 1024 * 1024, 12);
    for (const artifact of [Buffer.from('invalid GLB'), oversize]) {
      const projection = createSketchProjection(scene, artifact);
      expect(projection.views.map(view => view.id)).toEqual(['front', 'top', 'interior']);
      expect(projection.views.every(view => !view.paths.length && !view.anchors.length && !view.autoDimensions.length && view.note)).toBe(true);
      expect(projection.materials).toEqual([]);
    }
  });

  it('оставляет доступный план, если высота фронта выходит за допустимые координаты эскиза', () => {
    const scene = model(panel('overheight', [0, -550_000, 0], [200, 550_000, 18]));
    const [front, top, interior] = createSketchProjection(scene, makeGlb(scene)).views;
    expect(front.paths).toEqual([]);
    expect(interior.paths).toEqual([]);
    expect(front.note).toMatch(/предел листа/iu);
    expect(measured(top, 'overall-width')).toBeCloseTo(200, 3);
    expect(measured(top, 'overall-height')).toBeCloseTo(18, 3);
  });

  it('создаёт чистый лист 1000 × 650 без геометрии, размеров и привязок', () => {
    expect(createBlankSketchProjection()).toEqual({ materials: [], views: [{
      id: 'blank', title: 'Чистый лист', widthMm: 1000, heightMm: 650, paths: [], anchors: [], autoDimensions: [],
    }] });
  });
});
