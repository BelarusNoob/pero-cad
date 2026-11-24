import { describe, expect, it } from 'vitest';
import { flatPoint } from '../src/contours.js';
import { framePoint } from '../src/frames.js';
import { compileWebModel } from '../src/index.js';
import { buildKitchenLayout } from '../src/kitchen-layout.js';
import { restyleKitchenFronts, setKitchenIslandFace } from '../src/kitchen-revision-fronts.js';
import { compileScene } from '../src/scene.js';
import { material, webSpecSchema, type ScenePanel, type Vec2 } from '../src/spec.js';
import { child, exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

const handle = { length: 128, centers: 96, projection: 26, barDiameter: 10, postDiameter: 10, materialId: 'metal-stainless' };
const islandIds = ['isle-one', 'isle-two'];

function island(rotated = false) {
  const modules = islandIds.map((id, index) => ({
    id, name: index ? 'Варочная секция' : 'Хранение', x: 2500, z: 200 + index * 650, yaw: 270,
    width: 650, height: 900, depth: 850, plinth: 100, countertop: true, doors: 2,
    boardMaterial: 'board-white', frontMaterial: 'front-enamel-white', frontHandle: handle,
    topMaterial: 'worktop-quartz-light-20',
    ...(index ? { worktopOpenings: [{ x: 85, z: 210, width: 480, depth: 390, radius: 10 }] } : {}),
  }));
  const targets = [...islandIds, 'isle-top'];
  const objectEdits = targets.map(id => ({ action: 'translate', target: { kind: 'module', id }, delta: [-450, 0, 100] }));
  return webSpecSchema.parse({
    version: 1, name: 'Остров и ряд ящиков',
    modules: [...modules, { id: 'window-bank', name: 'Четыре ящика', x: -1000, width: 700, height: 900, depth: 600, drawers: 4 }],
    sharedRuns: [{ id: 'isle-top', name: 'Объединённая столешница', kind: 'countertop', moduleIds: islandIds }],
    objectEdits: [...objectEdits, ...(rotated ? targets.map(id => ({ action: 'rotate', target: { kind: 'module', id },
      axis: [0, 1, 0], angleDeg: 37, pivot: [2000, 0, 800] })) : [])],
    fittings: [{ id: 'hinge', name: 'Петля шкафа', sku: 'TEST-HINGE', group: 'fastener', quantity: 4, moduleId: islandIds[0] },
      { id: 'joiner', name: 'Стяжка корпуса', sku: 'TEST-JOINER', group: 'fastener', quantity: 4, moduleId: islandIds[0] }],
  });
}

function withFixedFace(rotated = false) {
  return setKitchenIslandFace(island(rotated), { moduleIds: islandIds, side: 'front', materialId: 'worktop-quartz-light-20' });
}

function worldOpening(panel: ScenePanel) {
  const loops = panel.contours?.slice(1) ?? [];
  const point = ([u, v]: Vec2) => (panel.frame ? framePoint(panel.frame, [u, v, 0]) : flatPoint(panel.plane, panel.min, u, v, 0))
    .map(value => Math.round(value * 1e6) / 1e6);
  return loops.map(loop => loop.map(segment => segment.type === 'circle' ? [point(segment.center), segment.radius]
    : segment.type === 'arc' ? [point(segment.start), point(segment.end), point(segment.center)] : [point(segment.start), point(segment.end)]));
}

describe('Облицовка острова и фасады текущей редакции', () => {
  it.each([false, true])('заменяет лицевую сторону единственной панелью после прежних трансформаций: повернуто %s', rotated => {
    const spec = island(rotated);
    const before = compileScene(spec);
    const next = setKitchenIslandFace(spec, { moduleIds: islandIds, side: 'front', materialId: 'worktop-quartz-light-20' });
    const { scene, glb } = compileWebModel(next);
    const cover = scene.panels.filter(p => p.role === 'fixed-fascia');
    expect(cover).toHaveLength(1);
    expect(cover[0].frame).toMatchObject({ width: expect.closeTo(1300, 7), height: expect.closeTo(880, 7), thickness: 20 });
    if (!rotated) expect(cover[0].frame!.origin).toEqual([2035, 0, 300]);
    expect(scene.panels.some(p => islandIds.includes(p.moduleId) && (p.role === 'front' || p.role === 'back'))).toBe(false);
    expect(scene.solids?.some(p => islandIds.includes(p.moduleId) && p.id.includes('-handle/')) ?? false).toBe(false);
    expect(scene.motions?.some(m => m.tracks.some(t => t.partIds.some(id => id === cover[0].id || id.startsWith('isle-one/') || id.startsWith('isle-two/'))))).toBe(false);
    expect(scene.panels.filter(p => p.role === 'drawer-front')).toHaveLength(4);
    expect(scene.panels.find(p => p.moduleId === 'isle-top')).toEqual(before.panels.find(p => p.moduleId === 'isle-top'));
    expect(scene.panels.find(p => p.moduleId === 'isle-top')?.contours).toHaveLength(2);
    expect(next.fittings?.map(f => f.id)).toEqual(['joiner']);
    expect(next.objectEdits).toEqual(spec.objectEdits);
    expect(spec.modules[0].doors).toBe(2);
    const header = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)));
    expect(header.nodes.some((node: { extras?: { partId?: string } }) => node.extras?.partId === cover[0].id)).toBe(true);
    expect(setKitchenIslandFace(next, { moduleIds: [...islandIds].reverse(), side: 'front', materialId: 'worktop-quartz-light-20' }).panels).toEqual(next.panels);
  });

  it('при тыльной облицовке оставляет двери, обслуживание и фурнитуру с доступной стороны', () => {
    const spec = island();
    const before = compileScene(spec);
    const next = setKitchenIslandFace(spec, { moduleIds: islandIds, side: 'back', materialId: 'front-oak-veneer-19' });
    const scene = compileScene(next);
    expect(scene.motions).toEqual(before.motions);
    expect(scene.solids).toEqual(before.solids);
    expect(scene.panels.filter(p => p.role === 'front')).toEqual(before.panels.filter(p => p.role === 'front'));
    expect(next.objectEdits).toEqual(spec.objectEdits);
    expect(next.fittings).toEqual(spec.fittings);
    const cover = scene.panels.find(p => p.role === 'fixed-fascia')!;
    expect(cover.max[0]).toBeCloseTo(1200, 7);
    expect(cover.min[0]).toBeCloseTo(1181, 7);
    expect(() => setKitchenIslandFace(spec, { moduleIds: ['window-bank'], side: 'front' })).toThrow(/выдвижные ящики/);
  });

  it.each([false, true])('облицовывает оба торца до пола без расширения ряда и переноса выреза: повернуто %s', rotated => {
    const before = withFixedFace(rotated);
    const existing = compileScene(before);
    const request = { moduleIds: [...islandIds].reverse(), side: 'front', materialId: 'worktop-quartz-light-20',
      wrapEnds: 'both', endMaterialId: 'front-oak-pale-19' };
    const wrapped = setKitchenIslandFace(before, request);
    const result = compileScene(wrapped);
    const idSet = new Set(['isle-one/side-l', 'isle-two/side-r']);
    const sides = result.panels.filter(p => idSet.has(p.id));
    expect(sides).toHaveLength(2);
    for (const side of sides) {
      expect(side.materialId).toBe('front-oak-pale-19');
      expect(side.min[1]).toBeCloseTo(0, 7);
      expect(side.max[1]).toBeCloseTo(880, 7);
    }
    if (!rotated) {
      expect(sides[0].min).toEqual([1200, 0, 300]);
      expect(sides[0].max).toEqual([2015, 880, 319]);
      expect(sides[1].min).toEqual([1200, 0, 1581]);
      expect(sides[1].max).toEqual([2015, 880, 1600]);
    }
    for (const side of ['min', 'max'] as const) for (let axis = 0; axis < 3; axis++)
      expect(result.bounds[side][axis]).toBeCloseTo(existing.bounds[side][axis], 7);
    const hole = (panels: ScenePanel[]) => worldOpening(panels.find(p => p.id === 'isle-two/top')!);
    expect(hole(result.panels)).toEqual(hole(existing.panels));
    expect(result.panels.find(p => p.moduleId === 'isle-top')).toEqual(existing.panels.find(p => p.moduleId === 'isle-top'));
    expect(wrapped.objectEdits?.slice(0, before.objectEdits!.length)).toEqual(before.objectEdits);
    expect(setKitchenIslandFace(wrapped, request)).toEqual(wrapped);
    expect(result.motions).toEqual(existing.motions);
  });

  it('один тыльный торец стыкует с облицовкой без щели от тонкой задней стенки', () => {
    const source = island();
    const spec = setKitchenIslandFace(source, { moduleIds: islandIds, side: 'back', materialId: 'front-oak-veneer-19',
      wrapEnds: 'end', endMaterialId: 'front-oak-pale-19' });
    const scene = compileScene(spec);
    const cheek = scene.panels.find(p => p.id === 'isle-two/side-r')!;
    const untouched = scene.panels.find(p => p.id === 'isle-one/side-l')!;
    const rear = scene.panels.find(p => p.role === 'fixed-fascia')!;
    expect(cheek.min[1]).toBe(0);
    expect(untouched.min[1]).toBe(100);
    expect(cheek.min[0]).toBeCloseTo(rear.max[0], 7);
    expect(scene.motions).toEqual(compileScene(source).motions);
  });

  it('сохраняет стекло и кинематику, физически удаляет присадку ручки и заменяет профиль фасада', () => {
    const { spec } = buildKitchenLayout({ name: 'Две группы', plans: [
      { id: 'wall', name: 'Шкаф', kind: 'tall', origin: [0, 0, 0], yaw: 270, length: 650, depth: 550, height: 650, purpose: 'Подъёмный фасад' },
      { id: 'top', name: 'Витрина', kind: 'upper', origin: [0, 1200, 0], yaw: 270, length: 650, depth: 400, height: 430, purpose: 'Стеклянная витрина' },
    ] }, [{ runId: 'wall', plinth: 0, modules: [{ id: 'lift', name: 'Ниша', kind: 'doors', width: 650, front: 'lift', handle }] },
      { runId: 'top', modules: [{ id: 'glass', name: 'Витрина', kind: 'doors', width: 650, front: 'glass' }] }]);
    const moved = webSpecSchema.parse({ ...spec, objectEdits: [{ action: 'translate', target: { kind: 'module', id: 'wall-lift' }, delta: [120, 0, 300] }] });
    const before = compileScene(moved);
    const revision = restyleKitchenFronts(moved, { moduleIds: ['wall-lift'], front: 'frame', handle: 'none', frontMaterialId: 'front-oak-veneer-19' });
    const after = compileScene(revision);
    expect(revision.objectEdits?.[0]).toEqual(moved.objectEdits?.[0]);
    const door = after.panels.find(p => p.id === 'wall-lift/door-0')!;
    expect(door.holes).toEqual([]);
    expect(door.milling?.[0]).toMatchObject({ id: 'belt-1', face: 'max' });
    expect(after.motions?.find(m => m.id === 'wall-lift-lift-1')?.tracks[0]).toMatchObject({
      type: 'hinge', partIds: ['wall-lift/door-0'], pivot: before.motions?.find(m => m.id === 'wall-lift-lift-1')?.tracks[0].type === 'hinge'
        ? (before.motions.find(m => m.id === 'wall-lift-lift-1')!.tracks[0] as { pivot: number[] }).pivot : undefined,
    });
    expect(after.motions?.find(m => m.id === 'top-glass-glass-1')).toEqual(before.motions?.find(m => m.id === 'top-glass-glass-1'));
    expect(after.panels.filter(p => p.moduleId === 'top-glass')).toEqual(before.panels.filter(p => p.moduleId === 'top-glass'));
    const smooth = restyleKitchenFronts(revision, { moduleIds: ['wall-lift'], front: 'slab', handle });
    const rebuilt = compileScene(smooth);
    const newDoor = rebuilt.panels.find(p => p.id === door.id)!;
    expect(newDoor.holes).toHaveLength(2);
    expect(newDoor.milling).toEqual([]);
    expect(rebuilt.motions?.find(m => m.id === 'wall-lift-lift-1')?.tracks[0].partIds).toHaveLength(4);

    const toned = compileScene(restyleKitchenFronts(revision, { moduleIds: ['top-glass'], glassMaterialId: 'front-glass-clear-6', frameMaterialId: 'metal-stainless' }));
    expect(toned.panels.find(p => p.id.includes('glass-1-pane'))?.materialId).toBe('front-glass-clear-6');
    expect(toned.solids?.filter(p => p.moduleId === 'top-glass').map(p => p.materialId)).toEqual(Array(4).fill('metal-stainless'));
    expect(toned.motions?.find(m => m.id === 'top-glass-glass-1')).toEqual(before.motions?.find(m => m.id === 'top-glass-glass-1'));
  });

  it.skipIf(!hasB3dExporter)('записывает облицовку и отверстие столешницы отдельными нативными панелями', () => {
    const objects = exportB3dForTest(compileScene(withFixedFace(true)));
    const plates = objects.filter(n => child(n, 'Type')?.value === 4002);
    const cover = plates.find(n => child(n, 'Name')?.value === 'Остров · Неподвижная облицовка')!;
    const top = plates.find(n => child(n, 'Name')?.value === 'Объединённая столешница')!;
    expect(child(cover, 'Thick').value).toBe(20);
    expect((child(cover, 'Contour').value as Buffer).readUInt32LE(0)).toBe(4);
    expect((child(top, 'Contour').value as Buffer).readUInt32LE(0)).toBeGreaterThan(4);
  });

  it.skipIf(!hasB3dExporter)('записывает две облицованные щеки заданной толщины в B3D', () => {
    const spec = setKitchenIslandFace(island(true), { moduleIds: islandIds, side: 'front', materialId: 'worktop-quartz-light-20',
      wrapEnds: 'both', endMaterialId: 'front-oak-pale-19' });
    const cheekName = material('front-oak-pale-19').name;
    const objects = exportB3dForTest(compileScene(spec));
    const cheeks = objects.filter(part => child(part, 'Mat')?.value === cheekName);
    expect(cheeks).toHaveLength(2);
    for (const cheek of cheeks) {
      expect(child(cheek, 'Type').value).toBe(4002);
      expect(child(cheek, 'Thick').value).toBeCloseTo(19, 7);
    }
  });
});
