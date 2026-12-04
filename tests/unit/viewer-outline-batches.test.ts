import * as T from 'three';
import { expect, it, vi } from 'vitest';
import { createViewerOutlineBatches } from '../../apps/web/src/viewer-outline-batches.js';

type SortItem = { object: T.LineSegments; id: number; groupOrder: number; renderOrder: number;
  z: number; group: T.BufferGeometry['groups'][number] | null };

function lineAt(z: number, material: T.LineBasicMaterial) {
  const geometry = new T.EdgesGeometry().setAttribute('position', new T.Float32BufferAttribute([-1, 0, z, 1, 0, z], 3));
  return new T.LineSegments(geometry, material);
}

it('пишет перекрывающиеся линии в порядке исходного смешивания с отдельным проходом сетки', () => {
  const paint = new T.LineBasicMaterial({ color: '#322e29', transparent: true, opacity: .34 });
  const gridPaint = new T.LineBasicMaterial({ color: '#c4b8aa', transparent: true, opacity: .38, depthWrite: false });
  const frame = new T.Group();
  const scene = new T.Scene().add(frame);
  const sources = Array.from({ length: 16 }, (_, index) => lineAt(-1 - (index === 6 ? 5 : index), paint));
  const grid = lineAt(-8.5, gridPaint);
  frame.add(...sources);
  scene.add(grid);
  scene.updateMatrixWorld(true);
  const camera = new T.PerspectiveCamera(45, 1, .1, 100);
  camera.updateMatrixWorld();
  const renderer = { sortObjects: true, setTransparentSort: vi.fn<((sort: ((a: SortItem, b: SortItem) => number) | null) => void)>() };
  const input = [...sources.map(line => ({ line, generated: true })), { line: grid, generated: false }];
  const batches = createViewerOutlineBatches(renderer, frame, paint, input)!;
  expect(batches).toBeDefined();
  const proxy = frame.children[sources.length] as T.LineSegments;
  const projection = new T.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  function key(object: T.LineSegments, group: SortItem['group'] = null): SortItem {
    if (!object.geometry.boundingSphere) object.geometry.computeBoundingSphere();
    const { x, y, z } = object.geometry.boundingSphere!.center;
    return { object, group, id: object.id, groupOrder: 0, renderOrder: 0,
      z: new T.Vector4(x, y, z, 1).applyMatrix4(object.matrixWorld).applyMatrix4(projection).z };
  }

  const expected = [...sources, grid].map(line => key(line)).sort((a, b) => b.z - a.z || a.id - b.id).map(item => item.id);
  batches.flush(camera, true);
  const sort = renderer.setTransparentSort.mock.lastCall?.[0];
  if (!sort) throw Error('Нет сортировки составного контура.');
  expect(proxy.geometry.groups).toHaveLength(2);
  expect(proxy.material).toEqual([paint, paint]);
  expect(paint.depthWrite).toBe(true);
  expect(paint.opacity).toBe(.34);

  const index = proxy.geometry.index!;
  const visible = [key(grid), ...proxy.geometry.groups.map(group => key(proxy, group))].sort(sort).flatMap(item => {
    if (!item.group) return [item.object.id];
    const { start, count } = item.group;
    return Array.from({ length: count / 2 }, (_, offset) => sources[index.getX(start + offset * 2) / 2].id);
  });
  expect(visible).toEqual(expected);
  expect(sources.every(line => !line.layers.test(camera.layers))).toBe(true);

  const group = proxy.geometry.groups[0], version = index.version;
  batches.flush(camera, true);
  expect(index.version).toBe(version);
  expect(proxy.geometry.groups[0]).toBe(group);
  batches.flush(camera, false);
  expect(proxy.visible).toBe(false);
  expect(renderer.setTransparentSort).toHaveBeenLastCalledWith(null);
  expect(sources.every(line => line.layers.test(camera.layers))).toBe(true);

  const originalDisposal = vi.fn();
  for (const line of sources) line.geometry.addEventListener('dispose', originalDisposal);
  batches.close();
  expect(proxy.parent).toBeNull();
  expect(originalDisposal).not.toHaveBeenCalled();
});

it('сохраняет независимое отсечение и порядок при скрытии выбранного контура', () => {
  const paint = new T.LineBasicMaterial({ transparent: true, opacity: .34 });
  const selected = new T.LineBasicMaterial({ transparent: true, opacity: .95 });
  const frame = new T.Group();
  const camera = new T.OrthographicCamera(-2, 2, 2, -2, .1, 50);
  const lines = Array.from({ length: 16 }, (_, index) => lineAt(-2 - index, paint));
  lines[2].geometry.translate(100, 0, 0);
  frame.add(...lines);
  frame.updateMatrixWorld(true);
  const renderer = { sortObjects: true, setTransparentSort: vi.fn() };
  const batch = createViewerOutlineBatches(renderer, frame, paint, lines.map(line => ({ line, generated: true })))!;
  const proxy = frame.children[lines.length] as T.LineSegments;
  lines[8].material = selected;

  batch.flush(camera, true);
  expect(proxy.geometry.groups).toHaveLength(2);
  expect(proxy.geometry.drawRange.count).toBe(28);
  expect(lines[8].layers.test(camera.layers)).toBe(true);
  expect(lines[2].layers.test(camera.layers)).toBe(true);
  lines[8].visible = false;
  batch.flush(camera, true);
  expect(proxy.geometry.groups).toHaveLength(1);
  expect(proxy.geometry.drawRange.count).toBe(28);

  batch.flush(camera, false);
  lines[3].position.x = 1;
  batch.flush(camera, true);
  expect(lines[3].layers.test(camera.layers)).toBe(true);
  expect(proxy.geometry.drawRange.count).toBeLessThan(28);
  batch.close();
});


it('переиспользует проход по предкам на кадре камеры, сохраняя сортировку по глубине', () => {
  const paint = new T.LineBasicMaterial({ transparent: true, opacity: .34 });
  const frame = new T.Group();
  const branch = new T.Group();
  const lines = Array.from({ length: 16 }, (_, index) => lineAt(-2 - index, paint));
  frame.add(branch.add(...lines));
  frame.updateMatrixWorld(true);
  let visible = true;
  const readVisibility = vi.fn(() => visible);
  Object.defineProperty(branch, 'visible', { get: readVisibility });
  const camera = new T.OrthographicCamera(-2, 2, 2, -2, .1, 50);
  const renderer = { sortObjects: true, setTransparentSort: vi.fn() };
  const batch = createViewerOutlineBatches(renderer, frame, paint, lines.map(line => ({ line, generated: true })))!;
  const proxy = frame.children[1] as T.LineSegments;
  const indices = proxy.geometry.index!;
  const readOrder = () => lines.map((_, index) => indices.getX(index * 2) / 2);

  batch.flush(camera, true);
  expect(readVisibility).toHaveBeenCalledTimes(lines.length);
  expect(readOrder()).toEqual(lines.map((_, index) => lines.length - 1 - index));
  readVisibility.mockClear();
  camera.position.z = -20;
  camera.lookAt(0, 0, 0);
  batch.flush(camera, true, true);
  expect(proxy.visible).toBe(true);
  expect(readOrder()).toEqual(lines.map((_, index) => index));
  expect(readVisibility).not.toHaveBeenCalled();

  visible = false;
  batch.flush(camera, true);
  expect(readVisibility).toHaveBeenCalledTimes(lines.length);
  expect(proxy.visible).toBe(false);
  expect(lines.every(line => line.layers.test(camera.layers))).toBe(true);

  visible = true;
  batch.flush(camera, true);
  expect(proxy.visible).toBe(true);
  batch.flush(camera, false);
  visible = false;
  batch.flush(camera, true, true);
  expect(proxy.visible).toBe(false);
  expect(lines.every(line => line.layers.test(camera.layers))).toBe(true);
  batch.close();
});

it('пересчитывает порядок группы при смене маски камеры и видимость вошедшего в кадр контура', () => {
  const paint = new T.LineBasicMaterial({ transparent: true, opacity: .34 });
  const gridPaint = new T.LineBasicMaterial({ transparent: true, opacity: .5 });
  const frame = new T.Group();
  const branch = new T.Group();
  branch.layers.set(1);
  branch.renderOrder = 5;
  const lateBranch = new T.Group();
  lateBranch.renderOrder = 5;
  const lines = Array.from({ length: 16 }, (_, index) => lineAt(-2 - index, paint));
  const grid = lineAt(-8.5, gridPaint);
  const lateLine = lineAt(-18, paint);
  lateLine.geometry.translate(4, 0, 0);
  const readLateVisibility = vi.fn(() => true);
  Object.defineProperty(lateBranch, 'visible', { get: readLateVisibility });
  frame.add(branch.add(...lines), lateBranch.add(lateLine), grid);
  frame.updateMatrixWorld(true);
  const camera = new T.OrthographicCamera(-2, 2, 2, -2, .1, 50);
  const renderer = { sortObjects: true, setTransparentSort: vi.fn() };
  const inputs = [
    ...[...lines, lateLine].map(line => ({ line, generated: true })),
    { line: grid, generated: false },
  ];
  const batch = createViewerOutlineBatches(renderer, frame, paint, inputs)!;
  const proxy = frame.children[3] as T.LineSegments;

  batch.flush(camera, true);
  expect(proxy.geometry.groups).toHaveLength(2);
  expect(readLateVisibility).not.toHaveBeenCalled();
  expect(lateLine.layers.test(camera.layers)).toBe(true);

  camera.layers.enable(1);
  batch.flush(camera, true, true);
  expect(proxy.geometry.groups).toHaveLength(1);
  expect(proxy.geometry.drawRange.count).toBe(32);

  camera.right = 6;
  camera.updateProjectionMatrix();
  batch.flush(camera, true, true);
  expect(readLateVisibility).toHaveBeenCalledOnce();
  expect(proxy.geometry.drawRange.count).toBe(34);
  expect(lateLine.layers.test(camera.layers)).toBe(false);
  batch.close();
});

it('передаёт отражение статичного дерева новому контуру после подготовки между кадрами', () => {
  const paint = new T.LineBasicMaterial({ transparent: true, opacity: .34 });
  const frame = new T.Group();
  frame.scale.z = -1;
  const scene = new T.Scene().add(frame);
  const lines = Array.from({ length: 16 }, (_, index) => lineAt(-2 - index, paint));
  frame.add(...lines);
  for (const node of [scene, frame, ...lines]) {
    node.updateMatrix();
    node.matrixAutoUpdate = false;
  }
  scene.updateMatrixWorld(true);
  expect(frame.matrixWorld.elements[10]).toBe(-1);

  const camera = new T.OrthographicCamera(-2, 2, 2, -2, .1, 50);
  camera.position.z = 20;
  camera.lookAt(0, 0, 0);
  const renderer = { sortObjects: true, setTransparentSort: vi.fn() };
  const batches = createViewerOutlineBatches(renderer, frame, paint, lines.map(line => ({ line, generated: true })))!;
  const proxy = frame.children[lines.length] as T.LineSegments;
  batches.flush(camera, true);
  scene.updateMatrixWorld();
  expect(proxy.visible).toBe(true);
  expect(proxy.matrixWorld.equals(lines[0].matrixWorld)).toBe(true);
  expect(proxy.localToWorld(new T.Vector3(0, 0, -2)).z).toBe(2);
  batches.close();
});
