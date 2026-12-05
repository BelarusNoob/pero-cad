import * as T from 'three';
import { expect, it, vi } from 'vitest';
import { createViewerNumberOcclusion } from '../../apps/web/src/viewer-number-occlusion.js';
import { opaqueBatchSourceLayer } from '../../apps/web/src/viewer-opaque-batches.js';

const size = 100;
const paint = () => new T.MeshStandardMaterial();
const panel = (z = 0, material: T.Material = paint()) => {
  const mesh = new T.Mesh(new T.BoxGeometry(3, 3, 0.1), material);
  mesh.position.z = z;
  return mesh;
};

function viewerCamera<TCamera extends T.PerspectiveCamera | T.OrthographicCamera>(camera: TCamera) {
  camera.position.z = 3;
  camera.updateMatrixWorld();
  return camera;
}

function prepare(meshes: readonly { id: string; mesh: T.Mesh }[], isBatchedSource?: (mesh: T.Mesh) => boolean) {
  for (const { mesh } of meshes) mesh.updateWorldMatrix(true, false);
  const index = createViewerNumberOcclusion(meshes, isBatchedSource);
  for (let frame = 0; frame < 1000; frame++) if (index.prepareFrame()) return index;
  throw Error('Индекс видимых деталей не готов.');
}

it('скрывает номер за закрытым непрозрачным фасадом в обоих типах проекции', () => {
  const index = prepare([{ id: 'target', mesh: panel() }, { id: 'door', mesh: panel(1) }]);
  const cameras = [viewerCamera(new T.PerspectiveCamera(60, 1, .1, 10)),
    viewerCamera(new T.OrthographicCamera(-1, 1, 1, -1, .1, 10))];
  for (const camera of cameras) expect(index.isHidden('target', 50, 50, camera, size, size)).toBe(true);
});

it('оставляет номер в отверстии стены и скрывает рядом с отверстием', () => {
  const shape = new T.Shape([new T.Vector2(-1.5, -1.5), new T.Vector2(1.5, -1.5), new T.Vector2(1.5, 1.5), new T.Vector2(-1.5, 1.5)]);
  shape.holes.push(new T.Path([new T.Vector2(-.3, -.3), new T.Vector2(-.3, .3), new T.Vector2(.3, .3), new T.Vector2(.3, -.3)]));
  const wall = new T.Mesh(new T.ShapeGeometry(shape), paint());
  wall.position.z = 1;
  const camera = viewerCamera(new T.PerspectiveCamera(60, 1, .1, 10));
  const index = prepare([{ id: 'target', mesh: panel() }, { id: 'wall', mesh: wall }]);
  expect(index.isHidden('target', 50, 50, camera, size, size)).toBe(false);
  expect(index.isHidden('target', 80, 50, camera, size, size)).toBe(true);
});

it('учитывает общую границу всех мешей одной детали', () => {
  const camera = viewerCamera(new T.PerspectiveCamera(60, 1, .1, 10));
  const connected = panel(1.5);
  connected.position.x = 2;
  const index = prepare([{ id: 'target', mesh: panel() }, { id: 'target', mesh: connected },
    { id: 'frame', mesh: panel(1) }]);
  expect(index.isHidden('target', 50, 50, camera, size, size)).toBe(false);
});

it('перечитывает материал, видимость предка и маску при проверке готового индекса', () => {
  const door = panel(1);
  const parent = new T.Group().add(door);
  const camera = viewerCamera(new T.PerspectiveCamera(60, 1, .1, 10));
  const index = prepare([{ id: 'target', mesh: panel() }, { id: 'door', mesh: door }]);
  const hidden = () => index.isHidden('target', 50, 50, camera, size, size);
  const opaque = door.material;
  expect(hidden()).toBe(true);
  door.material = new T.MeshStandardMaterial({ transparent: true, opacity: .8 });
  expect(hidden()).toBe(false);
  door.material = new T.MeshPhysicalMaterial({ transmission: .8 });
  expect(hidden()).toBe(false);
  door.material = opaque;
  parent.visible = false;
  expect(hidden()).toBe(false);
  parent.visible = true;
  door.layers.set(opaqueBatchSourceLayer);
  expect(hidden()).toBe(false);
  const batched = prepare([{ id: 'target', mesh: panel() }, { id: 'door', mesh: door }], mesh => mesh === door);
  expect(batched.isHidden('target', 50, 50, camera, size, size)).toBe(true);
  door.layers.set(3);
  expect(batched.isHidden('target', 50, 50, camera, size, size)).toBe(false);
  door.layers.set(0);
  expect(hidden()).toBe(true);
  door.onBeforeRender = () => {};
  expect(hidden()).toBe(false);
  door.onBeforeRender = T.Object3D.prototype.onBeforeRender;
  expect(hidden()).toBe(true);
  door.geometry = new T.BoxGeometry(.1, .1, .1).translate(10, 0, 0);
  expect(hidden()).toBe(false);
});

it('принимает попадание только в рисуемую сторону и диапазон с непрозрачным материалом', () => {
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute([
    -2, -2, 1, 2, -2, 1, 0, 2, 1,
    -2, -2, 2, 2, -2, 2, 0, 2, 2,
  ], 3));
  geometry.addGroup(0, 3, 0);
  geometry.addGroup(3, 3, 1);
  const opaque = paint();
  const door = new T.Mesh(geometry, [opaque, new T.MeshStandardMaterial({ transparent: true })]);
  const camera = viewerCamera(new T.PerspectiveCamera(60, 1, .1, 10));
  const index = prepare([{ id: 'target', mesh: panel() }, { id: 'door', mesh: door }]);
  const hidden = () => index.isHidden('target', 50, 50, camera, size, size);
  expect(hidden()).toBe(true);
  geometry.setDrawRange(3, 3);
  expect(hidden()).toBe(false);
  geometry.setDrawRange(0, 6);
  opaque.side = T.BackSide;
  expect(hidden()).toBe(false);
  opaque.side = T.FrontSide;
  opaque.visible = false;
  expect(hidden()).toBe(false);
  opaque.visible = true;
  geometry.groups[0].materialIndex = undefined;
  expect(hidden()).toBe(false);
});

it('учитывает плоскости отсечения перспективы, в том числе у наклонного луча', () => {
  const door = new T.Mesh(new T.PlaneGeometry(3, 3), paint());
  door.position.z = 2.16;
  const camera = viewerCamera(new T.PerspectiveCamera(60, 1, .9, 10));
  const index = prepare([{ id: 'target', mesh: panel() }, { id: 'door', mesh: door }]);
  const hidden = () => index.isHidden('target', 90, 50, camera, size, size);
  expect(hidden()).toBe(false);
  camera.near = .1;
  camera.updateProjectionMatrix();
  expect(hidden()).toBe(true);
  camera.far = .3;
  camera.updateProjectionMatrix();
  expect(hidden()).toBe(false);
});

it('проверяет препятствие у ближней плоскости по расстоянию до самой поверхности', () => {
  const camera = viewerCamera(new T.PerspectiveCamera(60, 1, .1, 10));
  const door = new T.Mesh(new T.PlaneGeometry(3, 3), paint());
  door.position.z = 2.89995;
  const index = prepare([{ id: 'target', mesh: panel() }, { id: 'door', mesh: door }]);
  expect(index.visibleDepth('target', 90, 50, camera, size, size, false)).toBeDefined();
  expect(index.visibleDepth('target', 90, 50, camera, size, size, true)).toBeUndefined();
  door.visible = false;
  expect(index.visibleDepth('target', 90, 50, camera, size, size, true)).toBeDefined();
});

it('не подтверждает запасную подпись за материалом с неизвестной обработкой фрагментов', () => {
  const camera = viewerCamera(new T.PerspectiveCamera(60, 1, .1, 10));
  const material = paint();
  material.onBeforeCompile = () => {};
  const door = panel(1, material);
  const index = prepare([{ id: 'target', mesh: panel() }, { id: 'door', mesh: door }]);
  expect(index.visibleDepth('target', 90, 50, camera, size, size, true)).toBeUndefined();
  door.material = new T.MeshStandardMaterial({ transparent: true, opacity: 1, depthWrite: false });
  expect(index.visibleDepth('target', 90, 50, camera, size, size, true)).toBeUndefined();
});

it('проверяет альфа-канал текстуры при поиске запасной подписи', () => {
  const camera = viewerCamera(new T.PerspectiveCamera(60, 1, .1, 10));
  const map = new T.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
  const transparent = new T.MeshStandardMaterial({ map, transparent: true });
  const target = panel(0, transparent);
  target.updateWorldMatrix(true, false);
  const index = prepare([{ id: 'target', mesh: target }]);
  expect(index.visibleDepth('target', 90, 50, camera, size, size, false)).toBeUndefined();
  transparent.map = new T.DataTexture(new Uint8Array([0, 0, 0]), 1, 1, T.RGBFormat);
  expect(index.visibleDepth('target', 90, 50, camera, size, size, false)).toBeDefined();
});

it('обрабатывает большие наборы порциями и оставляет тяжёлый случай открытым', () => {
  const target = panel();
  const heavy = panel(1);
  heavy.geometry = new T.PlaneGeometry(3, 3, 100, 100);
  heavy.geometry.computeBoundingBox();
  const vertices = heavy.geometry.getAttribute('position');
  const reads = vi.spyOn(vertices, 'getX');
  target.updateMatrixWorld();
  heavy.updateMatrixWorld();
  const far = Array.from({ length: 512 }, (_, index) => {
    const mesh = new T.Mesh(target.geometry, target.material);
    mesh.position.x = 20 + index;
    mesh.updateMatrixWorld();
    return { id: `far-${index}`, mesh };
  });
  const index = createViewerNumberOcclusion([{ id: 'target', mesh: target }, { id: 'heavy', mesh: heavy }, ...far]);
  const camera = viewerCamera(new T.PerspectiveCamera(60, 1, .1, 10));
  expect(index.prepareFrame()).toBe(false);
  expect(index.isHidden('target', 50, 50, camera, size, size)).toBe(false);
  let ready = false;
  for (let frame = 0; frame < 1000 && !ready; frame++) ready = index.prepareFrame();
  expect(ready).toBe(true);
  expect(index.isHidden('target', 50, 50, camera, size, size)).toBe(false);
  expect(index.visibleDepth('target', 50, 50, camera, size, size, true)).toBeUndefined();
  expect(reads).not.toHaveBeenCalled();
});
