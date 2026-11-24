import { describe, expect, it } from 'vitest';
import { rotateY, yawMatrix } from '@bazis/geometry';
import { flatPoint } from '../src/contours.js';
import { framePoint } from '../src/frames.js';
import { compileWebModel } from '../src/index.js';
import { buildKitchenLayout } from '../src/kitchen-layout.js';
import { reviseKitchenSill } from '../src/kitchen-revision-sill.js';
import { compileScene } from '../src/scene.js';
import type { Scene, ScenePanel, Vec2, Vec3 } from '../src/spec.js';
import { child, exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

const id = 'base-worktop/run';
const target = { kind: 'part', id } as const;
const origin: Vec3 = [1000, 50, 2100];

function fixture(yaw: 0 | 90 | 180 | 270 = 270, window = { start: 220, width: 800, extraDepth: 180 }) {
  return buildKitchenLayout({ name: 'Кухня с окном', plans: [
    { id: 'base', name: 'Ряд у окна', kind: 'lower', length: 1400, height: 900, depth: 620,
      origin, yaw, purpose: 'Мойка и хранение' },
  ] }, [{ runId: 'base', worktop: { materialId: 'worktop-quartz-light-20', windowSill: window }, modules: [
    { id: 'dry', name: 'Шкаф хранения', kind: 'doors', width: 600 },
    { id: 'sink', name: 'Тумба мойки', kind: 'sink', width: 800, equipment: { kind: 'sink', width: 450, depth: 370,
      cutout: { x: 140, z: 116, width: 420, depth: 340, radius: 12 } } },
  ] }]).spec;
}

function panel(scene: Scene, known: string = id) {
  return scene.panels.find(p => p.id === known)!;
}

function sill(scene: Scene) {
  return scene.panels.find(p => p.name === 'Подоконник')!;
}

function cutPoints(p: ScenePanel) {
  return p.contours!.slice(1).flatMap(ring => ring.flatMap(segment => {
    const points = segment.type === 'line' ? [segment.start, segment.end] : segment.type === 'arc'
      ? [segment.start, segment.end, segment.center] : [segment.center];
    return points.map(([x, y]) => p.frame ? framePoint(p.frame, [x, y, 0]) : flatPoint(p.plane, p.min, x, y, 0));
  }));
}

function samePositions(a: Vec3[], b: Vec3[]) {
  expect(a).toHaveLength(b.length);
  for (const [i, p] of a.entries()) for (const [axis, coordinate] of p.entries()) {
    expect(coordinate).toBeCloseTo(b[i][axis], 6);
  }
}

function rowProjection(point: Vec3, yaw: 0 | 90 | 180 | 270) {
  const delta: Vec3 = [point[0] - origin[0], point[1] - origin[1], point[2] - origin[2]];
  return rotateY(delta, yawMatrix(((360 - yaw) % 360) as typeof yaw));
}

describe('Разделение столешницы и подоконника существующей кухни', () => {
  it.each([0, 90, 180, 270] as const)('выделяет плиту над исходным окном и держит вырез мойки при yaw=%d', yaw => {
    const source = fixture(yaw);
    const old = compileWebModel(source);
    const { spec, text } = reviseKitchenSill(source, { mode: 'separate' });
    const result = compileWebModel(spec);
    const before = panel(old.scene), after = panel(result.scene);
    const detail = sill(result.scene);
    expect(text).toContain('приняты для эскиза');
    expect(after.contours?.[0]).toHaveLength(4);
    samePositions(cutPoints(after), cutPoints(before));
    expect(after.edges.map(e => [e.materialId, e.width])).toEqual(before.edges.map(e => [e.materialId, e.width]));
    expect(detail.frame).toMatchObject({ width: 800, height: 180, thickness: 20 });
    expect(detail.materialId).toBe(after.materialId);
    const [along, height, depth] = rowProjection(detail.frame!.origin, yaw);
    expect(along).toBeCloseTo(220, 6);
    expect(depth).toBeCloseTo(620 + 3 + 180, 6);
    expect(height).toBeCloseTo(915, 6);
    expect(detail.min[1] - after.max[1]).toBeCloseTo(15, 6);
    expect(result.estimate.boardAreaM2).toBeCloseTo(old.estimate.boardAreaM2, 8);
    expect(result.estimate.partCount).toBe(old.estimate.partCount + 1);
    expect(result.glb.toString('ascii', 0, 4)).toBe('glTF');
    expect(result.scene.panels.filter(p => p.id !== id && p.name !== 'Подоконник'))
      .toEqual(old.scene.panels.filter(p => p.id !== id));
  });

  it('применяет правку после поворота и moveTo с сохранением сопряжённых мировых перемещений', () => {
    const source = fixture(270);
    source.objectEdits!.push(
      { action: 'rotate', target, axis: [0, 1, 0], angleDeg: 37, pivot: [850, 850, 1900] },
      { action: 'moveTo', target, anchor: 'min', point: [-1200, 1000, 800] },
      { action: 'align', target: { kind: 'module', id: 'base-dry' }, axis: 'x', anchor: 'max',
        to: { target, anchor: 'min', offset: -13 } },
      { action: 'setAppearance', target, color: '#cdbda9' },
    );
    const before = compileScene(source), result = reviseKitchenSill(source, { mode: 'separate', worktopId: 'base-worktop' });
    const after = compileScene(result.spec);
    expect(result.spec.objectEdits?.slice(0, source.objectEdits!.length)).toEqual(source.objectEdits);
    expect(after.panels.filter(p => p.id !== id && p.name !== 'Подоконник')).toEqual(before.panels.filter(p => p.id !== id));
    samePositions(cutPoints(panel(after)), cutPoints(panel(before)));
    expect(sill(after).materialId).toBe(panel(after).materialId);
    expect(sill(after).min[1] - panel(after).max[1]).toBeCloseTo(15, 6);
    const localFront = (p: ScenePanel) => {
      const [a] = p.contours![0];
      if (a.type !== 'line') throw new Error('expected a straight front');
      const toWorld = (q: Vec2) => framePoint(p.frame!, [...q, 0]);
      return [toWorld(a.start), toWorld(a.end)];
    };
    samePositions(localFront(panel(after)), localFront(panel(before)));
  });

  it('переиспользует деталь, обновляет размер и снимает её без накопления геометрии', () => {
    const source = fixture(0);
    const separated = reviseKitchenSill(source, { mode: 'separate' }).spec;
    expect(reviseKitchenSill(separated, { mode: 'keep' }).spec).toBe(separated);
    expect(reviseKitchenSill(separated, { mode: 'separate' }).spec).toBe(separated);
    const updated = reviseKitchenSill(separated, { mode: 'separate', start: 250, width: 760, topOffset: 60, gap: 7 }).spec;
    const initialPanel = sill(compileScene(separated)), revisedPanel = sill(compileScene(updated));
    expect(revisedPanel.id).toBe(initialPanel.id);
    expect(revisedPanel.frame).toMatchObject({ width: 760, height: 180 });
    expect(rowProjection(revisedPanel.frame!.origin, 0)).toEqual([250, 940, 807]);
    expect(updated.assumptions.filter(note => note.includes('Подоконник выделен'))).toHaveLength(1);
    const removed = reviseKitchenSill(updated, { mode: 'remove' }).spec;
    expect(sill(compileScene(removed))).toBeUndefined();
    expect(removed.assumptions.some(note => note.includes('Подоконник выделен'))).toBe(false);
    expect(reviseKitchenSill(removed, { mode: 'remove' }).spec).toBe(removed);
    const restored = reviseKitchenSill(removed, { mode: 'restore' }).spec;
    expect(sill(compileScene(restored))).toEqual(initialPanel);
    expect(restored.objectEdits).toEqual(separated.objectEdits);
  });

  it('отделяет ступень на всю ширину, даже если её старый контур был прямоугольным', () => {
    const source = fixture(180, { start: 0, width: 1400, extraDepth: 180 });
    const result = compileScene(reviseKitchenSill(source, { mode: 'separate' }).spec);
    expect(sill(result).frame?.width).toBe(1400);
    expect(panel(result).max[2] - panel(result).min[2]).toBe(620);
  });

  it('добавляет отдельную деталь к прямой столешнице по заданным параметрам', () => {
    const source = { ...fixture(90), objectEdits: undefined };
    const before = compileScene(source);
    const { spec } = reviseKitchenSill(source, { mode: 'separate', worktopId: id,
      start: 520, width: 560, depth: 230, topOffset: 48, gap: 6, thickness: 27, materialId: 'worktop-oak' });
    const scene = compileScene(spec);
    expect(panel(scene)).toEqual(panel(before));
    expect(sill(scene)).toMatchObject({ materialId: 'worktop-oak', frame: { width: 560, height: 230, thickness: 27 } });
    expect(sill(scene).max[1] - panel(scene).max[1]).toBeCloseTo(48, 6);
  });

  it('отдаёт адресную ошибку, если самостоятельная присадка связывает подоконник с другой деталью', () => {
    const { spec } = reviseKitchenSill(fixture(), { mode: 'separate' });
    const after = sill(compileScene(spec));
    spec.objectEdits!.push({ action: 'align', target: { kind: 'module', id: 'base-dry' }, axis: 'x', anchor: 'min',
      to: { target: { kind: 'part', id: after.id }, anchor: 'min' } });
    expect(() => reviseKitchenSill(spec, { mode: 'remove' })).toThrow(/связан с другой деталью/u);
  });

  it.skipIf(!hasB3dExporter)('выдаёт нативную отдельную панель и сохраняет сегменты выреза мойки', () => {
    const { spec } = reviseKitchenSill(fixture(270), { mode: 'separate', thickness: 20 });
    const scene = compileScene(spec);
    const objects = exportB3dForTest(scene);
    const nativePanel = (name: string) => objects.find(o => child(o, 'Name')?.value === name && child(o, 'Contour'))!;
    const nativeSill = nativePanel('Подоконник');
    expect(child(nativeSill, 'Thick').value).toBe(20);
    expect((child(nativeSill, 'Contour').value as Buffer).readUInt32LE(0)).toBe(4);
    const main = panel(scene);
    const nativeTop = nativePanel(main.name);
    expect((child(nativeTop, 'Contour').value as Buffer).readUInt32LE(0)).toBe(12);
  });
});
