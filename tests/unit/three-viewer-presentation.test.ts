import * as T from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { createViewer } from '../../apps/web/src/three-viewer.js';
import type { DisplayOptions, ViewerDimensions, ViewerState } from '../../apps/web/src/three-viewer.js';
import { applyGlbProjectiveTextures, hasProjectiveTexture } from '../../apps/web/src/three-projective-texture.js';
import type { Motion, Panel, Scene, Vec3 } from '../../apps/web/src/types.js';
import { bindExplosion, planExplosion } from '../../apps/web/src/viewer-explosion.js';
import { createViewerFrames } from './viewer-frames-fixture.js';
import { createViewerNumberOcclusion } from '../../apps/web/src/viewer-number-occlusion.js';
import { opaqueBatchSourceLayer, type ViewerOpaqueBatches } from '../../apps/web/src/viewer-opaque-batches.js';

type Camera = T.OrthographicCamera | T.PerspectiveCamera;
const hooks = vi.hoisted(() => ({
  load: vi.fn(), preview: vi.fn(), render: vi.fn<(world: T.Scene, camera: Camera) => void>(),
  createRenderer: vi.fn<(options: T.WebGLRendererParameters, canvas: HTMLCanvasElement) => void>(),
  animate: vi.fn<(frame: ((time: number) => void) | null) => void>(),
  removeCanvas: vi.fn(),
  disposeRenderer: vi.fn(),
  forceContextLoss: vi.fn(),
  getContext: vi.fn(),
  cameraChanged: vi.fn<() => void>(),
  cameraStarted: vi.fn<() => void>(),
  cameraEnded: vi.fn<() => void>(),
  opaqueBatches: vi.fn<(batch: ViewerOpaqueBatches | undefined) => void>(),
  cameraStep: vi.fn<(camera: Camera) => boolean>(),
  damping: vi.fn<() => boolean>(),
  shadowFrame: vi.fn<(world: T.Scene) => void>(),
  transparentSort: vi.fn<(sort: ((a: unknown, b: unknown) => number) | null) => void>(),
}));

vi.mock('three', async importOriginal => {
  const actual = await importOriginal<typeof T>();
  class Renderer {
    private pixelRatio = 1;
    shadowMap = { enabled: false, autoUpdate: true, needsUpdate: false };
    sortObjects = true;
    setTransparentSort = hooks.transparentSort;
    domElement = Object.assign(new EventTarget(), { style: {}, setAttribute() {}, remove: hooks.removeCanvas, width: 0, height: 0,
      ownerDocument: document });
    constructor(options: T.WebGLRendererParameters) { hooks.createRenderer(options, this.domElement as unknown as HTMLCanvasElement); }
    setPixelRatio(value: number) { this.pixelRatio = value; }
    getPixelRatio() { return this.pixelRatio; }
    getContext() { return hooks.getContext() ?? { isContextLost: () => false, getExtension: () => null }; }
    setClearColor() {}
    setSize(width: number, height: number) {
      this.domElement.width = width * this.pixelRatio;
      this.domElement.height = height * this.pixelRatio;
    }
    setAnimationLoop = hooks.animate;
    render(world: T.Scene, camera: Camera) {
      if (world.matrixWorldAutoUpdate) world.updateMatrixWorld();
      if (camera.parent === null && camera.matrixWorldAutoUpdate) camera.updateMatrixWorld();
      if (this.shadowMap.enabled && (this.shadowMap.autoUpdate || this.shadowMap.needsUpdate)) {
        hooks.shadowFrame(world);
        this.shadowMap.needsUpdate = false;
      }
      hooks.render(world, camera);
    }
    dispose = hooks.disposeRenderer;
    forceContextLoss = hooks.forceContextLoss;
  }
  return { ...actual, WebGLRenderer: Renderer };
});

vi.mock('three/addons/controls/OrbitControls.js', async () => {
  const { EventDispatcher, Vector3 } = await vi.importActual<typeof T>('three');
  class Controls extends EventDispatcher {
    target = new Vector3();
    mouseButtons = {};
    touches = {};
    enableDamping = true;
    constructor(public object: Camera) {
      super();
      hooks.cameraChanged.mockImplementation(() => this.dispatchEvent({ type: 'change' }));
      hooks.cameraStarted.mockImplementation(() => this.dispatchEvent({ type: 'start' }));
      hooks.cameraEnded.mockImplementation(() => this.dispatchEvent({ type: 'end' }));
      hooks.damping.mockImplementation(() => this.enableDamping);
    }
    update() {
      const changed = hooks.cameraStep(this.object) === true;
      this.object.lookAt(this.target);
      if (changed) this.dispatchEvent({ type: 'change' });
      return changed;
    }
    dispose() {}
  }
  return { OrbitControls: Controls };
});

vi.mock('../../apps/web/src/three-assets', async importOriginal => ({
  ...await importOriginal<typeof import('../../apps/web/src/three-assets.js')>(), loadLocalGlb: hooks.load,
}));
vi.mock('../../apps/web/src/scene-preview', () => ({ createScenePreview: hooks.preview }));

vi.mock('../../apps/web/src/viewer-opaque-batches', async importOriginal => {
  const actual = await importOriginal<typeof import('../../apps/web/src/viewer-opaque-batches.js')>();
  return { ...actual, createViewerOpaqueBatches(parent: T.Object3D, meshes: T.Mesh[]) {
    const batch = actual.createViewerOpaqueBatches(parent, meshes);
    hooks.opaqueBatches(batch);
    return batch;
  } };
});

const initial: DisplayOptions = {
  groups: { board: true, front: true, back: true, component: true }, hidden: new Set(), hiddenGroups: new Set(),
  dimensions: true, dark: false, panelStyle: 'color', motionTargets: new Map(),
};
const presentation = { outlines: true, grid: true, textures: true, shadows: false, partNumbers: false };

const createPart = (id: string, moduleId: string, min: Vec3, max: Vec3): Panel => ({
  id, moduleId, name: id, materialId: 'stock', min, max, plane: 'xy',
});

const motions: Motion[] = [
  { id: 'hinge', kind: 'door', label: 'Фасад', base: 0, tracks: [
    { type: 'hinge', partIds: ['door'], pivot: [0, 0, 0], axis: [0, 1, 0], angleDegrees: 90 },
  ] },
  { id: 'slide', kind: 'drawer', label: 'Ящик', base: 0, tracks: [
    { type: 'slide', partIds: ['drawer'], offset: [0, 0, 300] },
  ] },
];

const scene: Scene = {
  name: 'Пробный проект', units: 'mm', modules: [{ id: 'module', name: 'Шкаф' }], materials: [], motions,
  panels: [
    createPart('door', 'module', [400, 0, 400], [500, 300, 450]),
    createPart('drawer', 'module', [-500, 100, -250], [-200, 300, -100]),
    createPart('wall', 'room-context', [-1000, 0, -1000], [1000, 1200, -950]),
  ],
};

function makeModel() {
  const root = new T.Group();
  function mesh(id: string, position: Vec3) {
    const object = new T.Mesh(new T.BoxGeometry(.06, .08, .04), new T.MeshStandardMaterial());
    object.position.set(...position);
    object.userData.partId = id;
    root.add(object);
    return object;
  }
  return { root, door: mesh('door', [.46, .10, .43]), bolt: mesh('door', [.46, .18, .43]),
    drawer: mesh('drawer', [-.38, .20, -.18]), wall: mesh('wall', [0, .60, -.97]) };
}

let active: ReturnType<typeof createViewer> | undefined;

afterEach(() => {
  active?.close();
  active = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

function fixture(withPreview = true, reducedMotion = true, coarsePointer = false, modelScene = scene, display = initial,
  startup?: { view: 'perspective'; width: number; height: number }) {
  const frames = createViewerFrames();
  vi.stubGlobal('window', Object.assign(new EventTarget(), frames, { devicePixelRatio: 2,
    matchMedia: (query: string) => ({ matches: query === '(pointer: coarse)' ? coarsePointer : reducedMotion }) }));
  let notifyResize = () => {};
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { notifyResize = callback; }
    observe() {}
    disconnect() {}
  });
  const output: string[] = [];
  const snapshots: Array<(blob: Blob | null) => void> = [];
  const compositing = {
    fillStyle: '', fillRect: vi.fn(() => { output.push('background'); }),
    drawImage: vi.fn((source: HTMLCanvasElement, ..._rect: number[]) => { output.push(source === overlay ? 'overlay-copy' : 'render-copy'); }),
  };
  const snapshot = {
    width: 0, height: 0, getContext: () => compositing,
    toBlob: vi.fn((finish: (blob: Blob | null) => void, _format: string) => {
      output.push('encode');
      snapshots.push(finish);
    }),
  };
  vi.stubGlobal('document', { createElement: vi.fn(() => snapshot) });
  const paint = { setTransform() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, roundRect() {}, fill() {},
    setLineDash() {}, save() {}, restore() {}, arc() {}, clearRect() { output.push('overlay'); },
    fillText: vi.fn<(value: string, x: number, y: number) => void>(),
    measureText(text: string) { return { width: text.length * 5 }; } };
  const overlay = { width: 0, height: 0, getContext: () => paint } as unknown as HTMLCanvasElement;
  let width = startup?.width ?? 620;
  let height = startup?.height ?? 480;
  const host = Object.assign(new EventTarget(), { clientWidth: width, clientHeight: height, append() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width, height }) });
  function resize(clientWidth: number, clientHeight: number) {
    width = clientWidth;
    height = clientHeight;
    Object.assign(host, { clientWidth, clientHeight });
    notifyResize();
  }
  const onState = vi.fn<(state: ViewerState) => void>();
  const onDimensions = vi.fn<(dimensions: ViewerDimensions) => void>();
  const onSelect = vi.fn();
  let resolve!: (value: unknown) => void;
  hooks.load.mockReturnValue(new Promise(res => { resolve = res; }));
  const preview = makeModel();
  const modelFrames: Camera[] = [];
  hooks.render.mockImplementation((_world, camera) => {
    output.push('render');
    if (startup && preview.root.parent) modelFrames.push(camera.clone());
  });
  hooks.preview.mockReturnValue(withPreview ? preview.root : new T.Group());
  const viewer = createViewer(host as unknown as HTMLDivElement, overlay, modelScene, '/fixture.glb', modelScene.motions ?? [], display,
    onSelect, onDimensions, onState, undefined, undefined, undefined, undefined, undefined, false, startup?.view);
  active = viewer;

  const full = makeModel();
  async function attach(root = full.root) {
    const associations = new Map<T.Object3D, { primitives: number }>();
    root.traverse(node => { if (node instanceof T.Mesh) associations.set(node, { primitives: 0 }); });
    resolve({ scene: root, parser: { associations } });
    await vi.waitFor(() => expect(onState).toHaveBeenLastCalledWith({ phase: 'ready', parts: modelScene.panels.length }));
  }
  return { viewer, frames, preview, attach, full, onDimensions, onSelect, onState, host, overlay, paint, snapshot, compositing, output, snapshots, modelFrames, resize,
    close() { viewer.close(); active = undefined; } };
}

const position = (node: T.Object3D) => node.getWorldPosition(new T.Vector3());
const sameVector = (actual: T.Vector3, expected: T.Vector3) => expect(actual.distanceTo(expected)).toBeLessThan(1e-9);

it('показывает лёгкую сетку основания в масштабе изделия', () => {
  const f = fixture();
  const [world] = hooks.render.mock.lastCall!;
  const grid = world.children.find(node => node instanceof T.GridHelper);
  expect(grid).toBeInstanceOf(T.GridHelper);
  grid!.geometry.computeBoundingBox();
  const size = grid!.geometry.boundingBox!.getSize(new T.Vector3());
  expect(size.x).toBeGreaterThan(2);
  expect(size.x).toBeLessThan(4);
  expect(size.x).toBeCloseTo(size.z);
  expect(size.y).toBe(0);
  expect(grid!.material.opacity).toBeLessThan(.25);
  f.viewer.setOptions({ ...initial, presentation: { ...presentation, grid: false } });
  expect(grid!.visible).toBe(false);
});

it('показывает вспомогательные объекты отдельно и обрезает бесконечную направляющую по кадру', async () => {
  const modelScene: Scene = { ...scene, referenceView: { direction: [1, 1, 1], flipDepth: false }, auxiliaryObjects: [
    { id: 'point', kind: 'point', positionMm: [460, 200, 430] },
    { id: 'guide', kind: 'guide', positionMm: [50_000, 600, 430], direction: [1, 0, 0] },
    { id: 'outside', kind: 'guide', positionMm: [0, 100_000, 430], direction: [1, 0, 0] },
  ] };
  const f = fixture(false, true, true, modelScene);
  await f.attach();
  f.viewer.setView('front');
  const [world, camera] = hooks.render.mock.lastCall!;
  expect(world.getObjectByName('viewer-auxiliary')).toBeUndefined();

  f.viewer.setOptions({ ...initial, auxiliaryObjectsVisible: true });
  const layer = world.getObjectByName('viewer-auxiliary')!;
  const points = layer?.children.find(node => node instanceof T.Points) as T.Points;
  const lines = layer?.children.find(node => node instanceof T.LineSegments) as T.LineSegments;
  expect(points).toBeInstanceOf(T.Points);
  expect(lines).toBeInstanceOf(T.LineSegments);
  expect(layer.visible).toBe(true);
  expect(layer.children.every(node => !node.userData.partId)).toBe(true);
  const marker = new T.Vector3().fromBufferAttribute(points.geometry.getAttribute('position'), 0);
  expect(marker.distanceTo(new T.Vector3(.46, .2, .43))).toBeLessThan(1e-6);
  expect(lines.geometry.drawRange.count).toBe(2);
  const coordinates = lines.geometry.getAttribute('position') as T.BufferAttribute;
  const span = Math.abs(coordinates.getX(1) - coordinates.getX(0));
  expect(span).toBeGreaterThan(0);
  for (const index of [0, 1]) {
    const vertex = new T.Vector3().fromBufferAttribute(coordinates, index);
    expect(vertex.y).toBeCloseTo(.6);
    expect(vertex.z).toBeCloseTo(.43);
    expect(Math.abs(vertex.project(camera).x)).toBeCloseTo(1);
  }

  const frame = f.frames.tick;
  f.viewer.zoomBy(2);
  frame(16);
  expect(Math.abs(coordinates.getX(1) - coordinates.getX(0))).toBeCloseTo(span / 2);

  f.viewer.setView('perspective');
  const perspective = hooks.render.mock.lastCall![1];
  expect(perspective).toBeInstanceOf(T.PerspectiveCamera);
  expect(lines.geometry.drawRange.count).toBe(2);
  for (const index of [0, 1]) {
    const clip = new T.Vector3().fromBufferAttribute(coordinates, index).project(perspective);
    expect(Math.max(Math.abs(clip.x), Math.abs(clip.y), Math.abs(clip.z))).toBeCloseTo(1);
  }
  const unchanged = coordinates.version;
  f.viewer.setOptions({ ...initial, auxiliaryObjectsVisible: true, dark: true });
  expect(coordinates.version).toBe(unchanged);

  f.viewer.setOptions(initial);
  expect(layer.visible).toBe(false);
  const version = coordinates.version;
  f.viewer.zoomBy(.8);
  frame(32);
  expect(coordinates.version).toBe(version);
  expect(hooks.load).toHaveBeenCalledOnce();
  expect(hooks.createRenderer).toHaveBeenCalledOnce();

  const release = vi.fn();
  for (const object of [points, lines]) {
    object.geometry.addEventListener('dispose', release);
    const material = object.material as T.Material;
    material.addEventListener('dispose', release);
  }
  f.close();
  expect(world.getObjectByName('viewer-auxiliary')).toBeUndefined();
  expect(release).toHaveBeenCalledTimes(4);
});

it.each(['point', 'guide'] as const)('открывает вспомогательную сцену %s без чтения пустого GLB', async kind => {
  const positionMm: Vec3 = [1000, 3000, -2000];
  const auxiliaryObjects = kind === 'point' ? [{ id: 'point', kind, positionMm }]
    : [{ id: 'guide', kind, positionMm, direction: [1, 0, 0] as Vec3 }];
  const f = fixture(false, true, true, { ...scene, panels: [], motions: [], auxiliaryObjects,
    referenceView: { direction: [1, 1, 1], flipDepth: false }, bounds: { min: positionMm, max: positionMm },
  }, { ...initial, auxiliaryObjectsVisible: true });
  f.viewer.loadFullModel();
  expect(hooks.load).not.toHaveBeenCalled();
  expect(hooks.preview).not.toHaveBeenCalled();
  expect(f.onState).toHaveBeenLastCalledWith({ phase: 'ready', parts: 0 });
  const [world, camera] = hooks.render.mock.lastCall!;
  expect(world.getObjectByName('viewer-auxiliary')?.visible).toBe(true);
  expect(camera.projectionMatrix.elements.every(Number.isFinite)).toBe(true);
  const projected = new T.Vector3(1, 3, -2).project(camera);
  expect(projected.x).toBeCloseTo(0);
  expect(projected.y).toBeCloseTo(0);

  const canvas = hooks.createRenderer.mock.lastCall![1];
  const tap = { button: 0, isPrimary: true, pointerId: 7, pointerType: 'mouse', clientX: 310, clientY: 240 };
  canvas.dispatchEvent(Object.assign(new Event('pointerdown'), tap));
  canvas.dispatchEvent(Object.assign(new Event('pointerup'), tap));
  expect(f.onSelect).toHaveBeenCalledExactlyOnceWith(undefined);
  const png = f.viewer.capturePng();
  const blob = new Blob(['снимок'], { type: 'image/png' });
  f.snapshots[0]!(blob);
  await expect(png).resolves.toBe(blob);
});

it('закрывает готовый просмотр и освобождает его ресурсы без синхронного сброса WebGL', async () => {
  const f = fixture();
  await f.attach();
  const releaseGeometry = vi.fn();
  const releaseMaterial = vi.fn();
  f.full.door.geometry.addEventListener('dispose', releaseGeometry);
  f.full.door.material.addEventListener('dispose', releaseMaterial);

  f.close();

  expect(hooks.load.mock.lastCall?.[1].aborted).toBe(true);
  expect(f.frames.pending).toBe(0);
  expect(releaseGeometry).toHaveBeenCalledTimes(1);
  expect(releaseMaterial).toHaveBeenCalledTimes(1);
  expect(hooks.disposeRenderer).toHaveBeenCalledTimes(1);
  expect(hooks.removeCanvas).toHaveBeenCalledTimes(1);
  expect(hooks.forceContextLoss).not.toHaveBeenCalled();
});

it.each([
  { outcome: 'завершённой очереди', ready: true, delay: 50 },
  { outcome: 'просроченного ожидания', ready: false, delay: 12_000 },
])('завершает освобождение контекста после $outcome', async ({ ready, delay }) => {
  const f = fixture();
  await f.attach();
  const sync = {};
  const loseContext = vi.fn();
  const context = {
    COLOR_BUFFER_BIT: 0x4000,
    SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
    ALREADY_SIGNALED: 0x911a,
    TIMEOUT_EXPIRED: 0x911b,
    CONDITION_SATISFIED: 0x911c,
    isContextLost: () => false,
    getExtension: vi.fn(() => ({ loseContext })),
    clear: vi.fn(),
    fenceSync: vi.fn(() => sync),
    flush: vi.fn(),
    clientWaitSync: vi.fn(),
    deleteSync: vi.fn(),
  };
  context.clientWaitSync.mockReturnValueOnce(context.TIMEOUT_EXPIRED)
    .mockReturnValue(ready ? context.CONDITION_SATISFIED : context.TIMEOUT_EXPIRED);
  hooks.getContext.mockReturnValue(context);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    f.close();
    expect(hooks.removeCanvas).toHaveBeenCalledTimes(1);
    expect(context.clear).not.toHaveBeenCalled();
    expect(context.fenceSync).not.toHaveBeenCalled();

    vi.advanceTimersToNextTimer();

    expect(context.clear).toHaveBeenCalledWith(context.COLOR_BUFFER_BIT);
    expect(context.clear.mock.invocationCallOrder[0]).toBeLessThan(context.fenceSync.mock.invocationCallOrder[0]);
    expect(context.fenceSync).toHaveBeenCalledWith(context.SYNC_GPU_COMMANDS_COMPLETE, 0);
    expect(context.flush).toHaveBeenCalledTimes(1);
    expect(context.clientWaitSync).not.toHaveBeenCalled();
    expect(loseContext).not.toHaveBeenCalled();

    vi.advanceTimersToNextTimer();
    vi.advanceTimersByTime(delay);

    expect(context.clientWaitSync).toHaveBeenLastCalledWith(sync, 0, 0);
    expect(context.deleteSync).toHaveBeenCalledExactlyOnceWith(sync);
    expect(loseContext).toHaveBeenCalledTimes(ready ? 1 : 0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('освобождает текстуры декоров при закрытии просмотра и при поздней загрузке', async () => {
  const pending = new Map<string, (texture: T.Texture) => void>();
  const load = vi.spyOn(T.TextureLoader.prototype, 'load').mockImplementation((url, onLoad) => {
    if (onLoad) pending.set(url, onLoad);
    return new T.Texture();
  });
  const f = fixture();
  await f.attach();
  const thumbnail = new T.Texture(), full = new T.Texture(), late = new T.Texture();
  const releaseThumbnail = vi.spyOn(thumbnail, 'dispose');
  const releaseFull = vi.spyOn(full, 'dispose');
  const releaseLate = vi.spyOn(late, 'dispose');

  f.viewer.setPartPreview('door', { url: '/full', thumbUrl: '/thumb' });
  pending.get('/thumb')!(thumbnail);
  await vi.waitFor(() => expect(f.full.door.material.map).toBe(thumbnail));
  pending.get('/full')!(full);
  await vi.waitFor(() => expect(f.full.door.material.map).toBe(full));
  expect(releaseThumbnail).not.toHaveBeenCalled();
  f.viewer.setPartPreview('door', { url: '/late' });

  f.close();
  expect(releaseThumbnail).toHaveBeenCalledTimes(1);
  expect(releaseFull).toHaveBeenCalledTimes(1);
  expect(releaseLate).not.toHaveBeenCalled();
  hooks.render.mockClear();
  pending.get('/late')!(late);
  await vi.waitFor(() => expect(releaseLate).toHaveBeenCalledTimes(1));
  expect(hooks.render).not.toHaveBeenCalled();
  expect(load).toHaveBeenCalledTimes(3);
});

it('ожидает загрузку модели без постоянного запроса кадров', () => {
  const f = fixture(false);
  expect(hooks.animate).not.toHaveBeenCalled();
  expect(f.frames.pending).toBe(0);
});

it('объединяет изменения камеры в ближайший кадр отрисовки и возвращается в покой', () => {
  const f = fixture(false);
  hooks.render.mockClear();

  for (let count = 0; count < 6; count++) hooks.cameraChanged();
  expect(f.frames.pending).toBe(1);
  expect(hooks.render).not.toHaveBeenCalled();
  f.frames.tick(16);
  expect(hooks.render).toHaveBeenCalledTimes(1);
  expect(f.frames.pending).toBe(0);

  hooks.cameraChanged();
  f.viewer.setView('front');
  expect(hooks.render).toHaveBeenCalledTimes(2);
  f.frames.tick(32);
  expect(hooks.render).toHaveBeenCalledTimes(2);
});

it.each(['закрытие', 'потеря контекста'] as const)('отменяет запрошенный кадр при событии «%s»', outcome => {
  const f = fixture(false);
  hooks.cameraChanged();
  expect(f.frames.pending).toBe(1);
  if (outcome === 'закрытие') f.close();
  else hooks.createRenderer.mock.lastCall![1].dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
  expect(f.frames.pending).toBe(0);
  hooks.render.mockClear();
  f.frames.tick(16);
  expect(hooks.render).not.toHaveBeenCalled();
});

it('доводит подпороговый поворот до видимого кадра и останавливает очередь после инерции', () => {
  const f = fixture(false);
  const canvas = hooks.createRenderer.mock.lastCall![1];
  const pointer = (buttons: number) => canvas.dispatchEvent(Object.assign(new Event('pointermove'), {
    buttons, pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 310, clientY: 240,
  }));
  pointer(0);
  expect(f.frames.pending).toBe(0);

  hooks.cameraStep.mockImplementationOnce(camera => { camera.position.x += .0001; return false; })
    .mockImplementationOnce(camera => { camera.position.x += .001; return true; });
  hooks.render.mockClear();
  pointer(1);
  expect(f.frames.pending).toBe(1);
  f.frames.tick(16);
  expect(hooks.render).not.toHaveBeenCalled();
  expect(f.frames.pending).toBe(1);
  f.frames.tick(32);
  expect(hooks.render).toHaveBeenCalledOnce();
  expect(f.frames.pending).toBe(1);
  f.frames.tick(48);
  expect(hooks.render).toHaveBeenCalledOnce();
  expect(f.frames.pending).toBe(0);
});

it('первый кадр загруженного GLB при ожидающем повороте получает обновлённые матрицы', async () => {
  const f = fixture(true, true, true);
  const [world] = hooks.render.mock.lastCall!;
  const walk = vi.spyOn(world, 'updateMatrixWorld');
  const published: { auto: boolean; x: number }[] = [];
  hooks.render.mockImplementation(world => {
    if (f.full.door.parent?.parent) published.push({ auto: world.matrixWorldAutoUpdate, x: f.full.door.matrixWorld.elements[12] });
  });
  f.full.door.position.x = .79;
  hooks.cameraChanged();
  await f.attach();
  expect(walk).toHaveBeenCalledOnce();
  expect(published).toEqual([{ auto: true, x: .79 }]);
  expect(f.preview.root.parent?.parent ?? null).toBeNull();
});

it('масштабирует в ближайшем кадре с сохранением ракурса и цели камеры', () => {
  const f = fixture();
  const frame = f.frames.tick;
  f.viewer.setView('front');
  frame(0);
  const camera = hooks.render.mock.lastCall?.[1];
  if (!camera) throw Error('Нет камеры в отрисованном кадре.');
  const before = f.viewer.reviewCamera();
  const angle = f.viewer.angle();
  const projection = camera.projectionMatrix.elements[0];
  hooks.render.mockClear();

  f.viewer.zoomBy(1.25);
  f.viewer.zoomBy(1.6);
  expect(hooks.render).not.toHaveBeenCalled();
  frame(16);
  expect(hooks.render).toHaveBeenCalledTimes(1);
  expect(camera.zoom).toBeCloseTo(2);
  expect(camera.projectionMatrix.elements[0]).toBeCloseTo(projection * 2);

  f.viewer.zoomBy(100);
  frame(32);
  expect(camera.zoom).toBe(4);
  hooks.render.mockClear();
  for (const factor of [2, 1, 0, -1, Infinity, NaN]) f.viewer.zoomBy(factor);
  frame(48);
  expect(hooks.render).not.toHaveBeenCalled();

  f.viewer.zoomBy(.01);
  frame(64);
  expect(camera.zoom).toBe(.3);
  expect(f.viewer.angle()).toEqual(angle);
  expect(f.viewer.reviewCamera()).toMatchObject({ position: before.position, target: before.target, up: before.up });
});

it('сохраняет прямой отклик сенсорного управления после смены вида', () => {
  const desktop = fixture(true, false);
  expect(hooks.damping()).toBe(true);
  desktop.close();
  const touch = fixture(true, false, true);
  expect(hooks.damping()).toBe(false);
  touch.viewer.setView('front');
  expect(hooks.damping()).toBe(false);
});

it('вписывает модель в портретную перспективу с первого видимого кадра', async () => {
  const f = fixture(true, true, true, scene, initial, { view: 'perspective', width: 320, height: 780 });
  const first = f.modelFrames[0];
  expect(first).toBeInstanceOf(T.PerspectiveCamera);
  if (!(first instanceof T.PerspectiveCamera)) throw Error('Нет перспективной камеры.');
  expect(first.aspect).toBeCloseTo(320 / 780);
  for (const x of [-1, 1]) for (const y of [0, 1.2]) for (const z of [-.45, 1]) {
    const ndc = new T.Vector3(x, y, z).project(first);
    expect(Math.max(Math.abs(ndc.x), Math.abs(ndc.y), Math.abs(ndc.z))).toBeLessThan(1);
  }
  const openingPose = f.viewer.reviewCamera();
  expect(openingPose.projection).toBe('perspective');
  f.viewer.zoomBy(1.2);
  const zoomedPose = f.viewer.reviewCamera();
  await f.attach();
  expect(f.viewer.reviewCamera()).toEqual(zoomedPose);
  expect(hooks.load).toHaveBeenCalledOnce();
  expect(hooks.createRenderer).toHaveBeenCalledOnce();
});

it('различает фасад и скрытый контур при отдалении перспективной камеры', () => {
  const f = fixture(true, true, true, scene, initial, { view: 'perspective', width: 844, height: 390 });
  const camera = hooks.render.mock.lastCall![1];
  if (!(camera instanceof T.PerspectiveCamera)) throw Error('Нет перспективной камеры.');
  const initialPose = f.viewer.reviewCamera();
  const far = camera.far;
  const center = new T.Vector3(...initialPose.target);
  const move = (distance: number, time: number) => {
    camera.position.copy(center).add(new T.Vector3(0, 0, distance));
    hooks.cameraChanged();
    f.frames.tick(time);
  };
  const depth24 = (point: T.Vector3) => Math.round((point.clone().project(camera).z + 1) * ((2 ** 24 - 1) / 2));
  move(18, 16);
  const facadeDepth = depth24(center);
  const innerContourDepth = depth24(center.clone().add(new T.Vector3(0, 0, -.012)));
  expect(innerContourDepth - facadeDepth).toBeGreaterThan(2);
  expect(camera.far).toBe(far);

  const world = hooks.render.mock.lastCall![0];
  const grid = world.children.find(object => object instanceof T.GridHelper)!;
  grid.geometry.computeBoundingBox();
  const nearestGridCorner = grid.geometry.boundingBox!.max.clone().applyMatrix4(grid.matrixWorld);
  expect(nearestGridCorner.project(camera).z).toBeGreaterThan(-1);
  move(.1, 32);
  expect(camera.near).toBe(.001);
  move(18, 48);
  f.viewer.setView('perspective');
  expect(f.viewer.reviewCamera()).toEqual(initialPose);
});

it('показывает авторский размер, который вынесен перед моделью', () => {
  const modelScene: Scene = { ...scene, authoredDimensions: [{ id: 'outside', source: 'b3d', kind: 'linear',
    start: [0, 400, -16000], end: [80, 400, -16000], lineStart: [0, 500, -16000], lineEnd: [80, 500, -16000],
    valueMm: 80, label: 'Выносной размер' }] };
  const f = fixture(true, true, true, modelScene, initial, { view: 'perspective', width: 844, height: 390 });
  const camera = hooks.render.mock.lastCall![1];
  if (!(camera instanceof T.PerspectiveCamera)) throw Error('Нет перспективной камеры.');
  camera.position.set(0, .6, 18);
  hooks.cameraChanged();
  f.frames.tick(16);
  const point = new T.Vector3(0, .5, 16);
  expect(point.clone().project(camera).z).toBeLessThan(-1);
  f.viewer.setMeasurementOptions({ enabled: false, showAuthored: true, points: [] });
  expect(f.paint.fillText.mock.calls.map(([label]) => label)).toContain('Выносной размер');
  expect(point.clone().project(camera).z).toBeLessThan(-1);
});

it('не отсекает вершину створки между положениями, проверенными при вписывании', () => {
  const y = Math.cos(Math.PI / 8);
  const z = Math.sin(Math.PI / 8);
  const modelScene: Scene = { ...scene, panels: [createPart('door', 'module', [-10, y * 1000 - 10, z * 1000 - 10],
    [10, y * 1000 + 10, z * 1000 + 10])], motions: [{ id: 'hinge', kind: 'door', label: 'Фасад', base: 0,
    tracks: [{ type: 'hinge', partIds: ['door'], pivot: [0, 0, 0], axis: [1, 0, 0], angleDegrees: -180 }] }] };
  const f = fixture(true, true, true, modelScene, initial, { view: 'perspective', width: 844, height: 390 });
  const camera = hooks.render.mock.lastCall![1];
  const [cameraX, , cameraZ] = f.viewer.reviewCamera().target;
  camera.position.set(cameraX, 1.04, cameraZ);
  hooks.cameraChanged();
  f.frames.tick(16);
  const vertexAtEighth = new T.Vector3(.01, y + .01, z + .01).applyAxisAngle(new T.Vector3(1, 0, 0), -Math.PI / 8);
  vertexAtEighth.z *= -1;
  expect(vertexAtEighth.project(camera).z).toBeGreaterThan(-1);
});

it('вписывает нетронутую перспективу после появления холста и сохраняет пользовательскую позу при повороте окна', () => {
  const f = fixture(true, true, true, scene, initial, { view: 'perspective', width: 0, height: 0 });
  f.resize(844, 390);
  const landscapePose = f.viewer.reviewCamera();
  hooks.cameraStarted();
  f.resize(390, 844);
  const portraitPose = f.viewer.reviewCamera();
  expect(portraitPose.projection).toBe('perspective');
  expect(portraitPose.position).not.toEqual(landscapePose.position);
  const camera = hooks.render.mock.lastCall![1];
  for (const x of [-1, 1]) for (const y of [0, 1.2]) for (const z of [-.45, 1]) {
    const ndc = new T.Vector3(x, y, z).project(camera);
    expect(Math.max(Math.abs(ndc.x), Math.abs(ndc.y), Math.abs(ndc.z))).toBeLessThan(1);
  }
  f.viewer.zoomBy(1.2);
  const zoomedPose = f.viewer.reviewCamera();
  f.resize(844, 390);
  expect(f.viewer.reviewCamera()).toEqual(zoomedPose);
});

it('сохраняет фактически повёрнутую перспективу после изменения размеров окна', () => {
  const f = fixture(true, true, true, scene, initial, { view: 'perspective', width: 844, height: 390 });
  hooks.cameraStarted();
  const camera = hooks.render.mock.lastCall![1];
  camera.position.x += .25;
  hooks.cameraChanged();
  const turnedPose = f.viewer.reviewCamera();
  f.resize(390, 844);
  expect(f.viewer.reviewCamera()).toEqual(turnedPose);
});

it('сохраняет холст при переключении перспективы, вписывании модели и восстановлении закладки', () => {
  const f = fixture();
  const original = hooks.render.mock.lastCall![1];
  const legacyView = f.viewer.reviewCamera();
  expect(legacyView).not.toHaveProperty('projection');

  f.viewer.setView('perspective');
  const camera = hooks.render.mock.lastCall![1];
  expect(camera).toBeInstanceOf(T.PerspectiveCamera);
  if (!(camera instanceof T.PerspectiveCamera)) throw Error('Нет перспективной камеры.');
  expect(camera.fov).toBe(45);
  expect(camera.aspect).toBeCloseTo(620 / 480);
  const direction = new T.Vector3(...f.viewer.angle().direction);
  f.viewer.zoomBy(1.6);
  const bookmark = f.viewer.reviewCamera();
  expect(bookmark).toMatchObject({ projection: 'perspective', zoom: 1.6 });

  f.viewer.fitView();
  expect(camera.zoom).toBe(1);
  sameVector(new T.Vector3(...f.viewer.angle().direction), direction);
  for (const x of [-1, 1]) for (const y of [0, 1.2]) for (const z of [-.45, 1]) {
    const ndc = new T.Vector3(x, y, z).project(camera);
    expect(Math.max(Math.abs(ndc.x), Math.abs(ndc.y), Math.abs(ndc.z))).toBeLessThan(1);
  }

  expect(f.viewer.setReviewCamera(legacyView, 'door')).toBe('bookmark');
  expect(hooks.render.mock.lastCall![1]).toBe(original);
  expect(f.viewer.setReviewCamera(bookmark, 'door')).toBe('bookmark');
  expect(hooks.render.mock.lastCall![1]).toBe(camera);
  expect(f.viewer.reviewCamera()).toMatchObject(bookmark);
  expect(hooks.createRenderer).toHaveBeenCalledTimes(1);
  expect(hooks.load).toHaveBeenCalledTimes(1);
});

it('устанавливает шесть ортогональных направлений просмотра', () => {
  const f = fixture();
  for (const [view, direction] of [
    ['front', [0, 0, 1]], ['back', [0, 0, -1]], ['left', [-1, 0, 0]], ['side', [1, 0, 0]],
    ['top', [0, 1, 0]], ['bottom', [0, -1, 0]],
  ] as const) {
    f.viewer.setView(view);
    const camera = hooks.render.mock.lastCall![1];
    expect(camera).toBeInstanceOf(T.OrthographicCamera);
    expect(new T.Vector3(...f.viewer.angle().direction).dot(new T.Vector3(...direction))).toBeCloseTo(1, 9);
  }
});

it('восстанавливает перспективный комментарий к детали за дистанцией отсечения прежнего ортографического ракурса', async () => {
  const distant = createPart('distant', 'module', [-100, -100, 29_900], [100, 100, 30_100]);
  const f = fixture(false, true, false, { ...scene, motions: [], panels: [distant],
    bounds: { min: [-1_000, -100, 0], max: [1_000, 100, 40_000] } });
  const part = new T.Mesh(new T.BoxGeometry(.2, .2, .2), new T.MeshStandardMaterial());
  part.userData.partId = distant.id;
  part.position.z = 30;
  await f.attach(new T.Group().add(part));

  const pose = { position: [0, 0, 2] as Vec3, target: [0, 0, 0] as Vec3, up: [0, 1, 0] as Vec3, zoom: 1 };
  expect(f.viewer.setReviewCamera(pose, distant.id)).toBe('iso');
  expect(f.viewer.setReviewCamera({ ...pose, projection: 'perspective' }, distant.id)).toBe('bookmark');
  const camera = hooks.render.mock.lastCall![1];
  expect(camera).toBeInstanceOf(T.PerspectiveCamera);
  expect(position(part).project(camera).z).toBeLessThan(1);
  expect(f.viewer.reviewCamera()).toMatchObject({ ...pose, projection: 'perspective' });
});

it('вращает камеру без перерасчёта статичных деталей и обновляет подвижные детали', async () => {
  const f = fixture(false, true);
  await f.attach();
  const wallMatrix = f.full.wall.matrixWorld.clone();
  const drawerMatrix = f.full.drawer.matrixWorld.clone();
  const local = vi.spyOn(f.full.wall, 'updateMatrix');
  const world = vi.spyOn(f.full.wall.matrixWorld, 'multiplyMatrices');

  f.viewer.setView('front');
  f.viewer.setView('left');
  expect(local.mock.calls.length).toBe(0);
  expect(world.mock.calls.length).toBe(0);
  expect(f.full.wall.matrixWorld.equals(wallMatrix)).toBe(true);

  hooks.render.mockClear();
  f.viewer.setOptions({ ...initial, motionTargets: new Map([['slide', 1]]) });
  expect(hooks.render).toHaveBeenCalledOnce();
  expect(f.full.drawer.matrixWorld.equals(drawerMatrix)).toBe(false);
  expect(f.full.wall.matrixWorld.equals(wallMatrix)).toBe(true);
});

it('поворачивает камеру после открытия механизмов без повторного обхода модели', async () => {
  const f = fixture(false, false, true);
  await f.attach();
  vi.spyOn(performance, 'now').mockReturnValue(1_000);
  f.frames.tick(1_000);
  const { door, drawer } = f.full;
  const closedDoor = door.matrixWorld.clone(), closedDrawer = drawer.matrixWorld.clone();
  f.viewer.setOptions({ ...initial, motionTargets: new Map([['hinge', 1], ['slide', 1]]) });
  f.frames.tick(1_160);
  f.frames.tick(1_320);
  expect(f.frames.pending).toBe(0);

  const openedDoor = door.matrixWorld.clone(), openedDrawer = drawer.matrixWorld.clone();
  expect(openedDoor.equals(closedDoor)).toBe(false);
  expect(openedDrawer.equals(closedDrawer)).toBe(false);
  const [world, camera] = hooks.render.mock.lastCall!;
  const previousCamera = camera.matrixWorld.clone();
  const walk = vi.spyOn(world, 'updateMatrixWorld');
  hooks.render.mockClear();
  hooks.render.mockImplementation(() => {
    expect(door.matrixWorld).toEqual(openedDoor);
    expect(drawer.matrixWorld).toEqual(openedDrawer);
  });
  hooks.cameraStep.mockImplementationOnce(next => { next.position.x += .2; return true; });
  hooks.cameraChanged();
  f.frames.tick(1_336);

  expect(hooks.render).toHaveBeenCalledExactlyOnceWith(world, camera);
  expect(camera.matrixWorld.equals(previousCamera)).toBe(false);
  expect(world.matrixWorldAutoUpdate).toBe(true);
  expect(f.frames.pending).toBe(0);
  expect(walk).not.toHaveBeenCalled();
});

function projectedOrder(root: T.Object3D, camera: T.Camera) {
  const visited: T.Object3D[] = [];
  const rendered: { id: number; groupOrder: number }[] = [];
  function visit(object: T.Object3D, groupOrder: number) {
    visited.push(object);
    if (!object.visible) return;
    if (object.layers.test(camera.layers)) {
      if (object instanceof T.Group) groupOrder = object.renderOrder;
      else if (object instanceof T.Mesh || object instanceof T.Line || object instanceof T.Points) {
        rendered.push({ id: object.id, groupOrder });
      }
    }
    for (const child of object.children) visit(child, groupOrder);
  }
  visit(root, 0);
  return { visited, rendered };
}

it('сокращает обход статичной модели с сохранением DFS, порядка групп и скрытых веток', async () => {
  const f = fixture(false, true, true, { ...scene, motions: [] });
  const { root, door, bolt, drawer, wall } = f.full;
  const neutral = new T.Group(), container = new T.Object3D(), ordered = new T.Group();
  const reset = new T.Group(), excluded = new T.Group(), hidden = new T.Group();
  neutral.add(container);
  container.add(door);
  ordered.renderOrder = 7;
  excluded.renderOrder = 11;
  excluded.layers.set(3);
  reset.add(drawer);
  excluded.add(wall);
  ordered.add(bolt, reset, excluded);
  const concealed = new T.LineSegments(new T.BufferGeometry(), new T.LineBasicMaterial());
  hidden.visible = false;
  hidden.add(concealed);
  root.add(neutral, ordered, hidden);
  await f.attach(root);
  vi.spyOn(performance, 'now').mockReturnValue(100);
  f.frames.tick(16);
  const model = root.parent!;
  const originalChildren = model.children;
  const sourceChildren = [...root.children];
  const parent = door.parent;
  const matrix = door.matrixWorld.clone();
  const [world, camera] = hooks.render.mock.lastCall!;
  const full = projectedOrder(world, camera);
  expect(full.rendered).toContainEqual({ id: bolt.id, groupOrder: 7 });
  expect(full.rendered).toContainEqual({ id: drawer.id, groupOrder: 0 });
  expect(full.rendered).toContainEqual({ id: wall.id, groupOrder: 7 });
  expect(full.rendered.some(item => item.id === concealed.id)).toBe(false);

  let compact: ReturnType<typeof projectedOrder> | undefined;
  hooks.render.mockImplementation((world, camera) => {
    compact = projectedOrder(world, camera);
    expect(door.parent).toBe(parent);
    expect(door.matrixWorld.equals(matrix)).toBe(true);
  });
  hooks.cameraChanged();
  f.frames.tick(32);
  expect(compact?.visited.length).toBeLessThan(full.visited.length);
  expect(compact?.visited).not.toContain(container);
  expect(compact?.visited).toContain(ordered);
  expect(compact?.rendered).toEqual(full.rendered);
  expect(model.children).toBe(originalChildren);
  expect(root.children).toEqual(sourceChildren);
  expect(world.matrixWorldAutoUpdate).toBe(true);
});

it('раскрывает исходный меш только вне слоёв камеры и учитывает изменение маски пакетом', async () => {
  const panels = Array.from({ length: 128 }, (_, index) => {
    const x = index * 50;
    return createPart('source-' + index, 'module', [x - 20, -20, -20], [x + 20, 20, 20]);
  });
  const f = fixture(false, true, true, { ...scene, motions: [], panels });
  const root = new T.Group();
  const stock = new T.MeshStandardMaterial();
  const geometry = new T.BoxGeometry(.04, .04, .04).toNonIndexed();
  geometry.clearGroups();
  const meshes = panels.map((panel, index) => {
    const mesh = new T.Mesh(geometry, stock);
    mesh.position.x = index * .05;
    mesh.userData = { partId: panel.id, peroNativeEdges: null };
    root.add(mesh);
    return mesh;
  });
  const lineGeometry = new T.BufferGeometry().setAttribute('position', new T.Float32BufferAttribute([0, 0, 0, .02, 0, 0], 3));
  const line = new T.LineSegments(lineGeometry, new T.LineBasicMaterial());
  const [mesh] = meshes;
  mesh.add(line);
  await f.attach(root);
  vi.spyOn(performance, 'now').mockReturnValue(100);
  f.frames.tick(16);
  const [world, camera] = hooks.render.mock.lastCall!;
  expect(mesh.layers.mask).toBe(1 << opaqueBatchSourceLayer);
  const batches = hooks.opaqueBatches.mock.lastCall?.[0];
  expect(batches).toBeDefined();
  let compact: ReturnType<typeof projectedOrder> | undefined;
  hooks.render.mockImplementation((world, camera) => { compact = projectedOrder(world, camera); });
  const orbit = (time: number) => { hooks.cameraChanged(); f.frames.tick(time); };

  const full = projectedOrder(world, camera);
  orbit(32);
  expect(compact?.visited).not.toContain(mesh);
  expect(compact?.visited).toContain(line);
  expect(compact?.rendered).toEqual(full.rendered);
  camera.layers.enable(opaqueBatchSourceLayer);
  orbit(48);
  expect(compact?.visited).toContain(mesh);
  expect(compact?.rendered).toEqual(projectedOrder(world, camera).rendered);
  camera.layers.disable(opaqueBatchSourceLayer);
  orbit(64);
  expect(compact?.visited).not.toContain(mesh);

  const oldVersion = batches!.sourceLayerVersion;
  mesh.material = new T.MeshStandardMaterial({ transparent: true });
  batches!.update(mesh);
  expect(batches!.sourceLayerVersion).toBeGreaterThan(oldVersion);
  orbit(80);
  expect(compact?.visited).toContain(mesh);
  expect(compact?.rendered).toEqual(projectedOrder(world, camera).rendered);
  expect(line.parent).toBe(mesh);
  expect(mesh.parent).toBe(root);
});

it('возвращает исходный список детей и матрицы при ошибке отрисовки камеры', async () => {
  const f = fixture(false, true, true, { ...scene, motions: [] });
  await f.attach();
  vi.spyOn(performance, 'now').mockReturnValue(100);
  f.frames.tick(16);
  const model = f.full.root.parent!;
  const children = model.children;
  const parent = f.full.door.parent;
  const matrix = f.full.door.matrixWorld.clone();
  const failure = new Error('Временный отказ рендера');
  let compact = false;
  hooks.render.mockImplementation(() => {
    compact = model.children !== children;
    throw failure;
  });
  hooks.cameraChanged();
  expect(() => f.frames.tick(32)).toThrow(failure);
  expect(model.children).toBe(children);
  expect(f.full.door.parent).toBe(parent);
  expect(f.full.door.matrixWorld.equals(matrix)).toBe(true);
  expect(hooks.render.mock.lastCall![0].matrixWorldAutoUpdate).toBe(true);
  expect(compact).toBe(true);
});

it('переиспользует штатное обновление матриц всего GLB с пользовательским обработчиком', async () => {
  const f = fixture(false, true);
  f.full.door.onBeforeRender = () => { f.full.wall.position.y += .1; };
  await f.attach();
  const local = vi.spyOn(f.full.wall, 'updateMatrix');
  f.full.wall.position.y += .1;

  f.viewer.setView('front');

  expect(local).toHaveBeenCalledOnce();
  expect(f.full.wall.matrixWorld.elements[13]).toBeCloseTo(f.full.wall.position.y);
});

it('при смене выбора обновляет материалы только прежней и новой детали', async () => {
  const f = fixture(false, true, true);
  await f.attach();
  const touched: string[] = [];
  for (const [label, mesh] of [['door', f.full.door], ['bolt', f.full.bolt], ['drawer', f.full.drawer], ['wall', f.full.wall]] as const) {
    let material = mesh.material;
    Object.defineProperty(mesh, 'material', { configurable: true, get: () => material, set: value => {
      touched.push(label);
      material = value;
    } });
  }
  f.viewer.setSelected('door');
  expect(touched).toEqual(['door', 'bolt']);
  touched.length = 0;
  f.viewer.setSelected('door');
  expect(touched).toEqual([]);
  f.viewer.setSelected('drawer');
  expect(touched).toEqual(['door', 'bolt', 'drawer']);
  touched.length = 0;
  f.viewer.setSelected(undefined);
  expect(touched).toEqual(['drawer']);
});

it('даёт интерфейсу показать меню до отрисовки подсветки и рисует последний выбор один раз', async () => {
  const f = fixture(false, true, true);
  await f.attach();
  f.frames.tick(16);
  const doorMaterial = f.full.door.material;
  hooks.render.mockClear();

  f.viewer.setSelected('door');
  f.viewer.setSelected('drawer');
  expect(f.full.door.material).toBe(doorMaterial);
  expect(f.full.drawer.material.color.getHexString()).toBe('746e68');
  expect(hooks.render).not.toHaveBeenCalled();
  expect(f.frames.pending).toBe(1);

  f.frames.tick(32);
  expect(hooks.render).not.toHaveBeenCalled();
  expect(f.frames.pending).toBe(1);
  f.frames.tick(48);
  expect(hooks.render).toHaveBeenCalledOnce();
  f.frames.tick(64);
  expect(hooks.render).toHaveBeenCalledOnce();
});

it('рисует выделение в уже нужном кадре камеры со свежими контурами', async () => {
  const f = fixture(false, true, true);
  await f.attach();
  f.frames.tick(16);
  hooks.render.mockClear();
  const redraw = vi.fn();
  hooks.render.mockImplementationOnce(world => redraw(world.matrixWorldAutoUpdate));

  f.viewer.setSelected('door');
  hooks.cameraChanged();
  expect(hooks.render).not.toHaveBeenCalled();
  f.frames.tick(32);
  expect(redraw).toHaveBeenCalledExactlyOnceWith(true);
  f.frames.tick(48);
  expect(hooks.render).toHaveBeenCalledOnce();
});

it('отмечает две детали в рентгене и обновляет только изменившиеся отметки', async () => {
  const f = fixture(false, true, true);
  await f.attach();
  f.viewer.setOptions({ ...initial, selected: 'wall', panelStyle: 'xray' });
  const touched: string[] = [];
  for (const [label, mesh] of [['door', f.full.door], ['bolt', f.full.bolt], ['drawer', f.full.drawer], ['wall', f.full.wall]] as const) {
    let material = mesh.material;
    Object.defineProperty(mesh, 'material', { configurable: true, get: () => material, set: value => {
      touched.push(label);
      material = value;
    } });
  }
  const marked = new Set(['door', 'drawer']);
  f.viewer.setMarkedParts(marked);
  expect(touched).toEqual(['door', 'bolt', 'drawer']);
  expect(f.full.door.material.transparent).toBe(false);
  expect(f.full.drawer.material).toBe(f.full.door.material);
  expect(f.full.wall.material).toBe(f.full.door.material);
  const frame = f.frames.tick;
  frame(16);
  touched.length = 0;
  marked.delete('door');
  hooks.cameraChanged();
  frame(32);
  expect(touched).toEqual([]);
  expect(f.full.door.material.transparent).toBe(false);

  f.viewer.setMarkedParts(marked);
  expect(touched).toEqual(['door', 'bolt']);
  expect(f.full.door.material.transparent).toBe(true);
  expect(f.full.drawer.material.transparent).toBe(false);
  touched.length = 0;
  const renders = hooks.render.mock.calls.length;
  f.viewer.setMarkedParts(new Set(['drawer', 'unknown']));
  expect(touched).toEqual([]);
  expect(hooks.render).toHaveBeenCalledTimes(renders);

  f.viewer.setSelected('drawer');
  expect(touched).toEqual(['wall']);
  touched.length = 0;
  f.viewer.setMarkedParts(new Set());
  expect(touched).toEqual([]);
  expect(f.full.drawer.material.transparent).toBe(false);
});

it('выделяет выбранную деталь оттенком PERO и обновляет его при смене темы', async () => {
  const f = fixture(false);
  await f.attach();
  const original = f.full.drawer.material;
  f.viewer.setSelected('door');
  expect(f.full.door.material.color.getHexString()).toBe('746e68');
  f.viewer.setOptions({ ...initial, selected: 'door', dark: true });
  expect(f.full.door.material.color.getHexString()).toBe('ada7a1');
  expect(f.full.drawer.material).toBe(original);
});

it('использует постоянный сдвиг глубины для панели и выделения', async () => {
  const f = fixture(false);
  await f.attach();
  const depthOffset = { polygonOffset: true, polygonOffsetFactor: 0, polygonOffsetUnits: 1 };
  expect(f.full.door.material).toMatchObject(depthOffset);
  f.viewer.setSelected('door');
  expect(f.full.door.material).toMatchObject(depthOffset);
});

it('скрывает обычные контуры и сетку независимо, оставляя выбранный контур, крепёж и каркас', () => {
  const f = fixture();
  f.frames.tick(16);
  const grid = hooks.render.mock.lastCall![0].children.find(node => node instanceof T.GridHelper)!;
  const outline = f.preview.door.children.find(node => node instanceof T.LineSegments)!;
  const drawer = f.preview.drawer.children.find(node => node instanceof T.LineSegments)!;
  expect(grid.visible).toBe(true);
  expect(outline.visible).toBe(true);

  f.viewer.setOptions({ ...initial, presentation: { ...presentation, outlines: false } });
  expect(grid.visible).toBe(true);
  expect(outline.visible).toBe(false);
  f.viewer.setOptions({ ...initial, presentation: { ...presentation, outlines: false, grid: false } });
  expect(grid.visible).toBe(false);
  f.viewer.setSelected('door');
  f.viewer.setFastenerHighlight(['drawer']);
  expect(outline.visible).toBe(true);
  expect(drawer.visible).toBe(true);
  f.viewer.setFastenerHighlight([]);
  expect(drawer.visible).toBe(false);
  f.viewer.setOptions({ ...initial, panelStyle: 'wire', presentation: { ...presentation, outlines: false, grid: false } });
  expect(outline.visible).toBe(true);
  expect(drawer.visible).toBe(true);
  expect(f.preview.door.material.visible).toBe(false);
});

it('выключает обе сетки редактора стен и сохраняет черновик и оси', () => {
  const f = fixture();
  const start = { id: 'a', xMm: 0, zMm: 0 }, end = { id: 'b', xMm: 1000, zMm: 0 };
  f.viewer.setWallEditor({ active: true, heightMm: 2500, wallThicknessMm: 100,
    graph: { vertices: [start, end], walls: [{ id: 'a-b', startVertexId: 'a', endVertexId: 'b' }] },
    draft: { start, end }, onPoint() {}, onHover() {}, onCancel() {}, onSetLength() {} });
  f.viewer.setView('top');
  const world = hooks.render.mock.lastCall![0];
  const editor = world.getObjectByName('wall-editor-grid')!.parent!;
  const grids = editor.children.filter(node => node instanceof T.GridHelper);
  expect(grids.map(grid => grid.visible)).toEqual([true, true]);

  f.paint.fillText.mockClear();
  f.viewer.setOptions({ ...initial, presentation: { ...presentation, grid: false } });
  expect(grids.map(grid => grid.visible)).toEqual([false, false]);
  expect(editor.getObjectByName('wall-editor-draft')?.visible).toBe(true);
  expect(f.paint.fillText.mock.calls.some(([label]) => label === 'X')).toBe(true);

  f.viewer.setOptions(initial);
  expect(grids.map(grid => grid.visible)).toEqual([true, true]);
});

it('восстанавливает исходную текстуру без загрузки и сохраняет альфу и шейдер проекции', async () => {
  const f = fixture(false);
  const drawer = f.full.drawer.material;
  const door = f.full.door.material;
  const mask = f.full.bolt.material;
  const wood = new T.Texture(), glass = new T.Texture();
  drawer.map = wood;
  drawer.color.setHex(0x9a7849);
  door.map = glass;
  door.transparent = true;
  door.opacity = .55;
  mask.map = glass;
  mask.alphaTest = .5;
  for (const { geometry } of [f.full.door, f.full.bolt]) {
    geometry.setAttribute('_pero_q', new T.Float32BufferAttribute(new Float32Array(geometry.getAttribute('position').count).fill(1), 1));
  }
  applyGlbProjectiveTextures([f.full.root]);
  expect(hasProjectiveTexture(mask)).toBe(true);
  await f.attach();

  f.viewer.setOptions({ ...initial, presentation: { ...presentation, textures: false, shadows: true } });
  expect(f.full.drawer.material.map).toBeNull();
  expect(f.full.drawer.material.color.getHex()).toBe(0x9a7849);
  expect(drawer.map).toBe(wood);
  const plainGlass = f.full.door.material;
  expect(plainGlass).not.toBe(door);
  expect(plainGlass).toMatchObject({ transparent: true, opacity: .55, map: glass });
  const shader = { vertexShader: '#include <uv_vertex>', fragmentShader: '#include <map_fragment>' } as
    Parameters<T.Material['onBeforeCompile']>[0];
  plainGlass.onBeforeCompile(shader, {} as T.WebGLRenderer);
  expect(shader.fragmentShader).toContain('peroMapUvQ.xy / peroMapUvQ.z');
  expect(shader.fragmentShader).toContain('diffuseColor.a *= sampledDiffuseColor.a;');
  expect(shader.fragmentShader).not.toContain('diffuseColor *= sampledDiffuseColor;');
  expect(f.full.bolt.material.alphaTest).toBe(.5);
  expect(hasProjectiveTexture(f.full.bolt.material)).toBe(true);
  expect(f.full.bolt.castShadow).toBe(false);
  expect(f.full.drawer.castShadow).toBe(true);

  f.viewer.setOptions(initial);
  expect(f.full.drawer.material).toBe(drawer);
  expect(f.full.door.material).toBe(door);
  expect(hooks.load).toHaveBeenCalledOnce();
});

it('выключает и восстанавливает карты PBR без цветовой текстуры при обычном просмотре и в рентгене', async () => {
  const f = fixture(false);
  const material = f.full.drawer.material;
  const normal = new T.Texture(), occlusion = new T.Texture(), packed = new T.Texture(), alpha = new T.Texture();
  const maps = { normalMap: normal, aoMap: occlusion, metalnessMap: packed, roughnessMap: packed };
  const noMaps = { normalMap: null, aoMap: null, metalnessMap: null, roughnessMap: null };
  const disposals = [normal, occlusion, packed, alpha].map(texture => vi.spyOn(texture, 'dispose'));
  Object.assign(material, maps, { alphaMap: alpha, roughness: .63, metalness: .24, aoMapIntensity: .35 });
  material.normalScale.set(.8, .65);
  material.color.setHex(0x9a7849);
  await f.attach();

  const withoutTextures = { ...initial, presentation: { ...presentation, textures: false } };
  f.viewer.setOptions(withoutTextures);
  const flat = f.full.drawer.material;
  expect(flat).not.toBe(material);
  expect(flat).toMatchObject({ ...noMaps, map: null, roughness: .63, metalness: .24, aoMapIntensity: .35 });
  expect(flat.alphaMap).toBe(alpha);
  expect(flat.color.getHex()).toBe(0x9a7849);
  expect(flat.normalScale.toArray()).toEqual([.8, .65]);
  for (const [slot, texture] of Object.entries(maps) as [keyof typeof maps, T.Texture][]) expect(material[slot]).toBe(texture);

  f.viewer.setOptions(initial);
  expect(f.full.drawer.material).toBe(material);
  f.viewer.setOptions(withoutTextures);
  expect(f.full.drawer.material).toBe(flat);

  f.viewer.setOptions({ ...withoutTextures, panelStyle: 'xray' });
  const flatXray = f.full.drawer.material;
  expect(flatXray).toMatchObject({ ...noMaps, transparent: true, depthWrite: false });
  expect(flatXray.opacity).toBeLessThan(material.opacity);
  expect(flatXray.alphaMap).toBe(alpha);
  f.viewer.setOptions({ ...initial, panelStyle: 'xray' });
  expect(f.full.drawer.material).toMatchObject({ transparent: true, opacity: flatXray.opacity, depthWrite: false });
  for (const [slot, texture] of Object.entries(maps) as [keyof typeof maps, T.Texture][]) {
    expect(f.full.drawer.material[slot]).toBe(texture);
  }
  f.viewer.setOptions(initial);
  expect(f.full.drawer.material).toBe(material);
  expect(hooks.load).toHaveBeenCalledOnce();
  for (const dispose of disposals) expect(dispose).not.toHaveBeenCalled();
  f.close();
  for (const dispose of disposals) expect(dispose).toHaveBeenCalledOnce();
});

it('пересчитывает ограниченную теневую карту при изменении модели и переиспользует её после смены камеры', () => {
  const f = fixture();
  expect(hooks.shadowFrame).not.toHaveBeenCalled();
  const display = { ...initial, presentation: { ...presentation, shadows: true } };
  f.viewer.setOptions(display);
  expect(hooks.shadowFrame).toHaveBeenCalledTimes(1);
  const shadowLight = hooks.shadowFrame.mock.lastCall![0].children.find(node => node instanceof T.DirectionalLight && node.castShadow);
  if (!(shadowLight instanceof T.DirectionalLight)) throw Error('Нет теневого света.');
  expect(shadowLight.shadow.mapSize.x).toBe(1024);
  expect(f.preview.door.castShadow).toBe(true);
  expect(f.preview.door.receiveShadow).toBe(true);

  f.viewer.setView('front');
  const frame = f.frames.tick;
  hooks.cameraChanged();
  frame(16);
  expect(hooks.shadowFrame).toHaveBeenCalledTimes(1);
  f.viewer.setOptions({ ...display, hidden: new Set(['door']) });
  expect(hooks.shadowFrame).toHaveBeenCalledTimes(2);
  expect(f.preview.door.visible).toBe(false);
  f.viewer.setOptions({ ...display, hidden: new Set(['door']), motionTargets: new Map([['slide', 1]]) });
  expect(hooks.shadowFrame).toHaveBeenCalledTimes(3);
  f.viewer.setOptions(initial);
  f.viewer.setView('left');
  expect(hooks.shadowFrame).toHaveBeenCalledTimes(3);
});

it('рисует номер детали только на 2D-слое и скрывает подпись вместе с деталью', () => {
  const f = fixture(true, true, false, { ...scene, panels: [{ ...scene.panels[0], sourcePartNumber: 'Д-088' }, ...scene.panels.slice(1)] });
  const world = hooks.render.mock.lastCall![0];
  const count = () => {
    let total = 0;
    world.traverse(() => { total++; });
    return total;
  };
  const objectCount = count();
  const display = { ...initial, dimensions: false, presentation: { ...presentation, partNumbers: true } };
  f.paint.fillText.mockClear();
  f.viewer.setOptions(display);
  expect(f.paint.fillText.mock.calls.map(([text]) => text)).toContain('Д-088');
  expect(count()).toBe(objectCount);

  f.paint.fillText.mockClear();
  f.viewer.setOptions({ ...display, hidden: new Set(['door']) });
  expect(f.paint.fillText.mock.calls.map(([text]) => text)).not.toContain('Д-088');
  expect(count()).toBe(objectCount);
});

it('скрывает номер за фасадом и обновляет подписи после скрытия, поворота и движения', async () => {
  const front = { ...createPart('front', 'module', [-850, 0, -500], [150, 800, -450]), sourcePartNumber: 'Ф-01' };
  const shelf = { ...createPart('shelf', 'module', [-30, 200, 50], [50, 400, 130]), sourcePartNumber: 'П-02' };
  const motion: Motion = { id: 'slide-front', kind: 'drawer', label: 'Фасад', base: 0,
    tracks: [{ type: 'slide', partIds: [front.id], offset: [1200, 0, 0] }] };
  const f = fixture(false, true, true, { ...scene, panels: [front, shelf], motions: [motion] });
  const model = new T.Group();
  for (const part of [front, shelf]) {
    const [width, height, depth] = part.max.map((value, i) => (value - part.min[i]) / 1000);
    const center = part.max.map((value, i) => (value + part.min[i]) / 2000) as Vec3;
    const mesh = new T.Mesh(new T.BoxGeometry(width, height, depth), new T.MeshStandardMaterial());
    mesh.position.set(...center);
    mesh.userData.partId = part.id;
    model.add(mesh);
  }
  await f.attach(model);
  f.paint.clearRect = () => { f.paint.fillText.mockClear(); };
  let time = 0;
  const settle = () => {
    for (let frame = 0; frame < 60 && f.frames.pending; frame++) {
      time += 16;
      f.frames.tick(time);
    }
    expect(f.frames.pending).toBe(0);
  };
  const numbers = () => f.paint.fillText.mock.calls.map(([text]) => text)
    .filter(text => text === front.sourcePartNumber || text === shelf.sourcePartNumber);
  f.viewer.setView('front');
  settle();
  const display = { ...initial, dimensions: false, presentation: { ...presentation, partNumbers: true } };
  hooks.render.mockClear();
  f.viewer.setOptions(display);
  hooks.cameraStarted();
  expect(f.frames.pending).toBe(0);
  expect(numbers()).toEqual(['Ф-01', 'П-02']);
  hooks.cameraEnded();
  settle();
  expect(numbers()).toEqual(['Ф-01']);
  expect(hooks.render).toHaveBeenCalledOnce();

  f.viewer.setOptions({ ...display, hidden: new Set(['front']) });
  settle();
  expect(numbers()).toEqual(['П-02']);

  f.viewer.setOptions({ ...display, panelStyle: 'xray' });
  settle();
  expect(numbers()).toEqual(['Ф-01', 'П-02']);

  f.viewer.setOptions(display);
  settle();
  expect(numbers()).toEqual(['Ф-01']);
  f.viewer.setView('back');
  const png = f.viewer.capturePng();
  expect(numbers()).toContain('П-02');
  f.snapshots.at(-1)?.(new Blob(['кадр']));
  expect(await png).toBeInstanceOf(Blob);
  settle();
  expect(numbers()).toContain('П-02');

  f.viewer.setView('front');
  f.viewer.setOptions({ ...display, motionTargets: new Map([[motion.id, 1]]) });
  settle();
  expect(numbers()).toContain('П-02');
});

it('показывает номер на видимой части панели с центром за краем холста', async () => {
  const shelf = { ...createPart('edge-shelf', 'module', [-850, 200, 40], [-50, 560, 80]), sourcePartNumber: 'П-02' };
  const front = { ...createPart('front', 'module', [-900, -200, -500], [200, 560, -450]), sourcePartNumber: 'Ф-01' };
  const reference = createPart('reference', 'module', [100, 900, 0], [200, 950, 20]);
  const panels = [shelf, front, reference];
  const display = { ...initial, dimensions: false, hidden: new Set([front.id]), presentation: { ...presentation, partNumbers: true } };
  const f = fixture(false, true, true, { ...scene, panels, motions: [] }, display);
  f.resize(390, 780);
  const model = new T.Group();
  const meshes = panels.map(panel => {
    const size = panel.max.map((value, index) => (value - panel.min[index]) / 1000);
    const center = panel.max.map((value, index) => (value + panel.min[index]) / 2000) as Vec3;
    const mesh = new T.Mesh(new T.BoxGeometry(...size), new T.MeshStandardMaterial());
    mesh.position.set(...center);
    mesh.userData.partId = panel.id;
    model.add(mesh);
    return mesh;
  });
  await f.attach(model);
  f.paint.clearRect = () => { f.paint.fillText.mockClear(); };
  vi.spyOn(performance, 'now').mockReturnValue(0);
  let time = 0;
  function settle() {
    for (let frame = 0; frame < 60 && f.frames.pending; frame++) f.frames.tick(time += 16);
    expect(f.frames.pending).toBe(0);
  }
  const number = () => f.paint.fillText.mock.calls.find(([text]) => text === shelf.sourcePartNumber);
  f.viewer.setView('front');
  settle();
  expect(number()).toBeDefined();

  f.viewer.zoomBy(2);
  settle();
  const camera = hooks.render.mock.lastCall![1];
  if (!(camera instanceof T.OrthographicCamera)) throw Error('Нет ортографической камеры.');
  const pose = f.viewer.reviewCamera();
  const halfWidth = camera.right / camera.zoom;
  const center = position(meshes[0]);
  const box = new T.Box3().setFromObject(meshes[0]);
  const projectX = (x: number) => new T.Vector3(x, center.y, center.z).project(camera).x;
  function panTo(targetX: number) {
    expect(f.viewer.setReviewCamera({ ...pose, target: [targetX, pose.target[1], pose.target[2]],
      position: [pose.position[0] + targetX - pose.target[0], pose.position[1], pose.position[2]] }, reference.id)).toBe('bookmark');
    settle();
  }
  f.viewer.setOptions({ ...display, hidden: new Set([front.id, reference.id]) });
  panTo(center.x + halfWidth + .10);
  expect(meshes.filter(mesh => mesh.visible).map(mesh => mesh.userData.partId)).toEqual([shelf.id]);
  expect(projectX(center.x)).toBeLessThan(-1);
  const visibleRight = (projectX(box.max.x) + 1) * f.host.clientWidth / 2;
  expect(visibleRight).toBeGreaterThan(100);
  expect(number(), 'В видимой части широкой панели должен остаться её номер').toBeDefined();
  expect(number()![1]).toBeGreaterThan(0);
  expect(number()![1]).toBeLessThan(visibleRight);

  const allPanels = { ...display, hidden: new Set<string>() };
  f.viewer.setOptions(allPanels);
  settle();
  expect(number()).toBeUndefined();
  f.viewer.setOptions({ ...allPanels, panelStyle: 'xray' });
  settle();
  expect(number()).toBeDefined();

  panTo(box.max.x + halfWidth + .05);
  expect(projectX(box.max.x)).toBeLessThan(-1);
  expect(number()).toBeUndefined();
});

it('требует попадания луча в треугольник внутри обрезанных габаритов детали', () => {
  const geometry = new T.BufferGeometry().setAttribute('position', new T.Float32BufferAttribute([
    -3, -.25, 0, -2.8, -.25, 0, -3, .25, 0,
    .2, 1.5, 0, .4, 1.5, 0, .2, 1.7, 0,
  ], 3));
  const mesh = new T.Mesh(geometry, new T.MeshStandardMaterial());
  mesh.updateMatrixWorld();
  const camera = new T.OrthographicCamera(-1, 1, 1, -1, .1, 10);
  camera.position.z = 3;
  camera.updateMatrixWorld();
  const width = 390, height = 780;
  const index = createViewerNumberOcclusion([{ id: 'cutout', mesh }]);
  vi.spyOn(performance, 'now').mockReturnValue(0);
  expect(index.prepareFrame()).toBe(true);
  const clipped = index.clippedBounds('cutout', camera, width, height);
  expect(clipped).toBeDefined();
  const { left, top, right, bottom } = clipped!;
  expect(index.visibleDepth('cutout', (left + right) / 2, (top + bottom) / 2, camera, width, height, false)).toBeUndefined();

  camera.position.x = -2.95;
  camera.updateMatrixWorld();
  expect(index.visibleDepth('cutout', width / 2, height / 2, camera, width, height, false)).toEqual(expect.any(Number));
});

it.each([1, 300])('проверяет %i перекрытых номеров порциями и дорисовывает последние видимые', async shelfCount => {
  const front = { ...createPart('panel-front', 'module', [-850, 0, -500], [150, 800, -450]), sourcePartNumber: 'Ф-01' };
  const shelves = Array.from({ length: shelfCount }, (_, index) => {
    const z = 50 + index * 3;
    return { ...createPart('shelf-' + index, 'module', [-30, 200, z], [50, 400, z + 2]), sourcePartNumber: 'П-' + index };
  });
  const visible = Array.from({ length: 30 }, (_, index) => {
    const x = 420 + index % 5 * 190, y = 110 + Math.floor(index / 5) * 125, z = 1000 + index * 3;
    return { ...createPart('visible-' + index, 'module', [x, y, z], [x + 80, y + 100, z + 2]), sourcePartNumber: 'Д-' + index };
  });
  const panels = [front, ...shelves, ...visible];
  const f = fixture(false, true, true, { ...scene, panels, motions: [] });
  const model = new T.Group();
  for (const part of panels) {
    const extent = part.max.map((value, i) => (value - part.min[i]) / 1000) as Vec3;
    const center = part.max.map((value, i) => (value + part.min[i]) / 2000) as Vec3;
    const mesh = new T.Mesh(new T.BoxGeometry(...extent), new T.MeshStandardMaterial());
    mesh.userData.partId = part.id;
    mesh.position.set(...center);
    model.add(mesh);
  }
  await f.attach(model);
  f.viewer.setView('front');
  vi.spyOn(performance, 'now').mockReturnValue(0);
  let time = 0;
  while (f.frames.pending) {
    time += 16;
    f.frames.tick(time);
    expect(time).toBeLessThan(1600);
  }
  f.paint.clearRect = () => { f.paint.fillText.mockClear(); };
  hooks.render.mockClear();
  f.viewer.setOptions({ ...initial, dimensions: false, presentation: { ...presentation, partNumbers: true } });
  const numbers = () => f.paint.fillText.mock.calls.map(([text]) => text).filter(text => /^[ФПД]-/u.test(text));
  const behind = new Set(numbers().filter(text => text.startsWith('П-')));
  expect(behind.size).toBe(1);
  for (let frame = 0; frame < 60 && f.frames.pending; frame++) {
    time += 16;
    f.frames.tick(time);
    for (const text of numbers()) if (text.startsWith('П-')) expect(behind.has(text)).toBe(true);
  }
  expect(f.frames.pending).toBe(0);
  expect(new Set(numbers())).toEqual(new Set(['Ф-01', ...visible.map(part => part.sourcePartNumber)]));
  expect(hooks.render).toHaveBeenCalledOnce();
});

async function outlineFixture(animated = false) {
  const panels = Array.from({ length: 128 }, (_, index) => {
    const z = 50 * index;
    return createPart(`outline-${index}`, 'module', [-200, -150, z - 10], [200, 150, z + 10]);
  });
  const drawer: Motion = { id: 'slide', kind: 'drawer', label: 'Ящик', base: 0,
    tracks: [{ type: 'slide', partIds: [panels[0].id], offset: [0, 0, 300] }] };
  const f = fixture(false, !animated, true, { ...scene, motions: animated ? [drawer] : [], panels });
  const root = new T.Group();
  const meshes = panels.map((part, index) => {
    const mesh = new T.Mesh(new T.BoxGeometry(.4, .3, .02).translate(0, 0, index * .05), new T.MeshStandardMaterial());
    mesh.userData.partId = part.id;
    root.add(mesh);
    return mesh;
  });
  await f.attach(root);
  const frame = f.frames.tick;
  return { ...f, panels, meshes, frame };
}

it('объединяет перекрывающиеся контуры с сохранением глубины и возвращает оригиналы в рентгене', async () => {
  const f = await outlineFixture();
  const { panels, meshes, frame } = f;
  for (let frameNumber = 0; frameNumber < 24; frameNumber++) frame(frameNumber * 16);
  f.viewer.setView('front');

  const [world, camera] = hooks.render.mock.lastCall!;
  const batched: T.LineSegments[] = [];
  world.traverse(node => { if (node instanceof T.LineSegments && node.geometry.groups.length) batched.push(node); });
  expect(batched).toHaveLength(1);
  const [batch] = batched;
  expect(batch.visible).toBe(true);
  expect(hooks.transparentSort.mock.lastCall?.[0]).toBeTypeOf('function');
  const original = meshes.map(mesh => mesh.children[0]);
  expect(original.filter(line => !line.layers.test(camera.layers)).length).toBeGreaterThan(100);

  f.viewer.setSelected(panels[64].id);
  f.viewer.setMarkedParts(new Set([panels[31].id, panels[96].id]));
  expect(original[64].layers.test(camera.layers)).toBe(true);
  expect(original[31].layers.test(camera.layers)).toBe(true);
  expect(original[96].layers.test(camera.layers)).toBe(true);
  expect(batch.geometry.groups.length).toBeGreaterThan(1);
  f.viewer.setMarkedParts(new Set([panels[31].id]));
  expect(original[31].layers.test(camera.layers)).toBe(true);
  expect(original[96].layers.test(camera.layers)).toBe(false);
  f.viewer.setOptions({ ...initial, hidden: new Set([panels[1].id]) });
  expect(meshes[1].visible).toBe(false);
  expect(batch.visible).toBe(true);
  f.viewer.setOptions({ ...initial, panelStyle: 'xray' });
  expect(batch.visible).toBe(false);
  expect(original.every(line => line.layers.test(camera.layers))).toBe(true);
  expect(hooks.transparentSort).toHaveBeenLastCalledWith(null);
});

it('обновляет мир при первом кадре общей сетки контуров и пропускает обход при следующем повороте', async () => {
  const f = await outlineFixture();
  f.viewer.setView('front');
  vi.spyOn(performance, 'now').mockReturnValue(1000);
  f.frame(1000);
  const [world, camera] = hooks.render.mock.lastCall!;
  const previousObjects = new Set<T.Object3D>();
  world.traverse(node => { previousObjects.add(node); });
  hooks.render.mockClear();
  f.frame(1016);
  const newOutlines: T.LineSegments[] = [];
  world.traverse(node => { if (node instanceof T.LineSegments && !previousObjects.has(node)) newOutlines.push(node); });
  expect(newOutlines).toHaveLength(1);
  const [outline] = newOutlines;
  expect(outline.visible).toBe(false);
  expect(outline.geometry.groups).toHaveLength(0);
  expect(hooks.render).not.toHaveBeenCalled();

  const walk = vi.spyOn(world, 'updateMatrixWorld');
  const syncCamera = vi.spyOn(camera, 'updateMatrixWorld');
  const renderFlags: boolean[] = [];
  hooks.render.mockImplementation(world => { renderFlags.push(world.matrixWorldAutoUpdate); });
  hooks.cameraChanged();
  f.frame(1032);
  expect(walk).toHaveBeenCalledTimes(1);
  expect(renderFlags).toEqual([true]);
  expect(outline.visible).toBe(true);
  expect(outline.geometry.groups.length).toBeGreaterThan(0);

  f.frame(1048);
  expect(hooks.render).toHaveBeenCalledOnce();
  hooks.cameraChanged();
  f.frame(1064);
  expect(hooks.render).toHaveBeenCalledTimes(2);
  expect(syncCamera).toHaveBeenCalledTimes(2);
  expect(world.matrixWorldAutoUpdate).toBe(true);
  expect(walk, 'Кадр чистой камеры не должен повторно обходить статическое дерево.').toHaveBeenCalledOnce();
  expect(renderFlags).toEqual([true, false]);
});

it('продолжает подготовку контуров после среза бюджета без добавленной геометрии', async () => {
  const f = fixture(false, true, true, { ...scene, panels: scene.panels.slice(0, 2), motions: [] });
  f.full.door.userData.peroNativeEdges = null;
  await f.attach(new T.Group().add(f.full.door, f.full.drawer));
  hooks.render.mockClear();
  vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValue(104);
  f.frames.tick(116);
  expect(hooks.render).not.toHaveBeenCalled();
  expect(f.frames.pending).toBe(1);
  f.frames.tick(132);
  expect(hooks.render).toHaveBeenCalledOnce();
  expect(f.full.drawer.children.some(node => node instanceof T.LineSegments)).toBe(true);
  expect(f.frames.pending).toBe(0);
});

it('добавляет контуры готовой модели в первом кадре со сдвигом', async () => {
  const display = { ...initial, selected: 'drawer' };
  const f = fixture(false, false, true, scene, display);
  await f.attach();
  const { root, drawer } = f.full;
  const countOutlines = () => {
    let count = 0;
    root.parent!.traverse(node => { if (node instanceof T.LineSegments) count++; });
    return count;
  };
  expect(countOutlines()).toBe(0);
  const depth = drawer.matrixWorld.elements[14];
  vi.spyOn(performance, 'now').mockReturnValue(1_000);

  hooks.render.mockClear();
  f.viewer.setOptions({ ...display, motionTargets: new Map([['slide', 1]]) });
  expect(hooks.render).not.toHaveBeenCalled();
  f.frames.tick(999);
  const early = { renders: hooks.render.mock.calls.length, outlines: countOutlines(),
    depth: drawer.matrixWorld.elements[14], queued: f.frames.pending };

  hooks.render.mockClear();
  f.frames.tick(1_016);
  expect(hooks.render).toHaveBeenCalledOnce();
  expect(drawer.matrixWorld.elements[14]).toBeLessThan(depth);
  const [outline] = drawer.children;
  expect(outline).toBeInstanceOf(T.LineSegments);
  expect(outline.matrixWorld.elements[14]).toBe(drawer.matrixWorld.elements[14]);
  expect(early).toEqual({ renders: 0, outlines: 0, depth, queued: 1 });
});

it('обновляет контур, который линейка создала между кадрами при двух готовых точках', async () => {
  const panels = [
    createPart('native', 'module', [-450, -150, -10], [-150, 150, 10]),
    createPart('measured', 'module', [150, -150, -10], [450, 150, 10]),
  ];
  const f = fixture(false, true, true, { ...scene, motions: [], panels });
  const root = new T.Group();
  const native = new T.Mesh(new T.BoxGeometry(.3, .3, .02), new T.MeshStandardMaterial());
  native.position.x = -.3;
  native.userData = { partId: 'native', peroNativeEdges: null };
  const measured = new T.Mesh(new T.BoxGeometry(.3, .3, .02), new T.MeshStandardMaterial());
  measured.position.x = .3;
  measured.userData.partId = 'measured';
  root.add(native, measured);
  await f.attach(root);
  f.viewer.setView('front');

  const onPick = vi.fn();
  f.viewer.setMeasurementOptions({ enabled: true, showAuthored: false, onPick, points: [
    { partId: 'measured', point: [200, 0, 0], snap: 'surface' },
    { partId: 'measured', point: [400, 0, 0], snap: 'surface' },
  ] });
  expect(measured.children).toHaveLength(0);
  const [world, camera] = hooks.render.mock.lastCall!;
  const canvas = hooks.createRenderer.mock.lastCall![1];
  const projected = measured.getWorldPosition(new T.Vector3()).project(camera);
  const { width, height, left, top } = f.host.getBoundingClientRect();
  const tap = { button: 0, isPrimary: true, pointerId: 7, pointerType: 'touch',
    clientX: left + (projected.x + 1) * width / 2, clientY: top + (1 - projected.y) * height / 2 };
  hooks.render.mockClear();
  canvas.dispatchEvent(Object.assign(new Event('pointerdown'), tap));
  canvas.dispatchEvent(Object.assign(new Event('pointerup'), tap));
  expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ partId: 'measured' }));
  expect(hooks.render).not.toHaveBeenCalled();
  const [outline] = measured.children;
  expect(outline).toBeInstanceOf(T.LineSegments);

  const walk = vi.spyOn(world, 'updateMatrixWorld');
  f.viewer.zoomBy(1.2);
  // Подготовка контуров пропускает первую деталь и исчерпывает бюджет до второй.
  vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValue(104);
  f.frames.tick(116);
  expect(hooks.render).toHaveBeenCalledOnce();
  expect(walk).toHaveBeenCalledOnce();
  expect(outline.matrixWorld.elements[12]).toBeCloseTo(.3);
});

it('обновляет мир при изменении настроек, разнесении, движении и с включёнными тенями', async () => {
  const f = await outlineFixture(true);
  f.viewer.setView('front');
  vi.spyOn(performance, 'now').mockReturnValue(1000);
  f.frame(1000);
  f.frame(1016);
  f.viewer.setView('front');
  const [world] = hooks.render.mock.lastCall!;
  const walk = vi.spyOn(world, 'updateMatrixWorld');
  const recorded: { auto: boolean; translation: number[] }[] = [];
  hooks.render.mockImplementation(world => {
    recorded.push({ auto: world.matrixWorldAutoUpdate, translation: f.meshes[0].matrixWorld.elements.slice(12, 15) });
  });

  hooks.cameraChanged();
  f.viewer.setOptions({ ...initial, hidden: new Set([f.panels[1].id]) });
  expect(walk).toHaveBeenCalledTimes(1);
  expect(f.meshes[1].visible).toBe(false);
  f.frame(1032);
  expect(walk).toHaveBeenCalledTimes(1);

  f.viewer.setExplosion(1);
  expect(walk).toHaveBeenCalledTimes(2);
  walk.mockClear();
  hooks.cameraChanged();
  f.frame(1048);
  expect(walk).toHaveBeenCalledOnce();
  expect(recorded.at(-1)?.auto).toBe(true);
  f.viewer.setExplosion(0);

  f.viewer.setOptions({ ...initial, motionTargets: new Map([['slide', 1]]) });
  const before = recorded.at(-1)?.translation;
  walk.mockClear();
  hooks.cameraChanged();
  f.frame(1160);
  expect(walk).toHaveBeenCalledOnce();
  expect(recorded.at(-1)?.auto).toBe(true);
  expect(recorded.at(-1)?.translation).not.toEqual(before);

  f.frame(1480);
  f.viewer.setOptions({ ...initial, presentation: { ...presentation, shadows: true } });
  f.frame(1980);
  const recalculations = hooks.shadowFrame.mock.calls.length;
  walk.mockClear();
  hooks.cameraChanged();
  f.frame(1996);
  expect(walk).toHaveBeenCalledOnce();
  expect(recorded.at(-1)?.auto).toBe(true);
  expect(hooks.shadowFrame).toHaveBeenCalledTimes(recalculations);
});

it('на большой сенсорной сцене сохраняет выбор и скрытие и отключает объединение для специальных режимов', async () => {
  const panels = Array.from({ length: 128 }, (_, index) =>
    createPart(`small-${index}`, 'module', [index * 80, 0, 0], [index * 80 + 60, 80, 40]));
  const f = fixture(false, true, true, { ...scene, motions: [], panels });
  const root = new T.Group();
  const geometry = new T.BoxGeometry(.06, .08, .04).toNonIndexed();
  geometry.clearGroups();
  const material = new T.MeshStandardMaterial();
  const meshes = panels.map((panel, index) => {
    const mesh = new T.Mesh(geometry, material);
    mesh.userData.partId = panel.id;
    mesh.position.x = index * .08;
    root.add(mesh);
    return mesh;
  });
  await f.attach(root);
  const [world, camera] = hooks.render.mock.lastCall!;
  const batch = world.children[0].children.find(node => node instanceof T.Mesh) as T.Mesh;
  const vertices = geometry.getAttribute('position').count;
  expect(batch.geometry.drawRange.count).toBe(128 * vertices);
  expect(meshes.every(mesh => !mesh.layers.test(camera.layers))).toBe(true);

  f.viewer.setOptions({ ...initial, selected: panels[0].id, hidden: new Set([panels[1].id]) });
  expect(meshes[0].layers.test(camera.layers)).toBe(true);
  expect(meshes[1].visible).toBe(false);
  expect(batch.geometry.drawRange.count).toBe(126 * vertices);

  for (const panelStyle of ['xray', 'wire'] as const) {
    f.viewer.setOptions({ ...initial, panelStyle });
    expect(batch.visible).toBe(false);
    expect(meshes.every(mesh => mesh.layers.test(camera.layers))).toBe(true);
  }
  f.viewer.setOptions(initial);
  expect(batch.visible).toBe(true);
  f.viewer.setExplosion(1);
  expect(batch.visible).toBe(false);
  f.viewer.setExplosion(0);
  expect(batch.visible).toBe(true);

  f.close();
  expect(batch.parent).toBeNull();
  expect(meshes.every(mesh => mesh.layers.test(camera.layers))).toBe(true);
});

it('начинает движение готовой модели в ближайшем кадре без повторного обновления вида', async () => {
  const f = fixture(false, false, true);
  await f.attach();
  vi.spyOn(performance, 'now').mockReturnValue(1_000);
  f.frames.tick(1_000);
  expect(f.frames.pending).toBe(0);

  const { drawer, wall } = f.full;
  const base = position(drawer);
  let visible = wall.visible;
  let material = wall.material;
  const writeVisibility = vi.fn((next: typeof visible) => { visible = next; });
  const writeMaterial = vi.fn((next: typeof material) => { material = next; });
  Object.defineProperties(wall, {
    visible: { configurable: true, get: () => visible, set: writeVisibility },
    material: { configurable: true, get: () => material, set: writeMaterial },
  });
  const rendered = vi.fn(() => new T.Vector3().setFromMatrixPosition(drawer.matrixWorld));
  hooks.render.mockClear();
  hooks.render.mockImplementation(rendered);
  f.viewer.setOptions({ ...initial, motionTargets: new Map([['slide', 1]]) });
  const beforeFrame = { renders: hooks.render.mock.calls.length, queued: f.frames.pending,
    materialWrites: writeMaterial.mock.calls.length, visibilityWrites: writeVisibility.mock.calls.length };

  function tick(time: number) {
    hooks.render.mockClear();
    rendered.mockClear();
    f.frames.tick(time);
    return { renders: hooks.render.mock.calls.length, queued: f.frames.pending, depth: drawer.matrixWorld.elements[14] };
  }

  const stale = tick(999);
  const atStart = tick(1_000);
  const firstMotion = tick(1_016);
  expect(firstMotion.renders).toBe(1);
  expect(rendered.mock.results[0].value.z).toBeLessThan(base.z);
  expect(f.onDimensions).not.toHaveBeenCalled();
  const repeated = tick(1_016);

  hooks.cameraStep.mockImplementationOnce(camera => { camera.position.x += .1; return true; });
  expect(tick(1_016)).toEqual({ renders: 1, queued: 1, depth: firstMotion.depth });

  f.frames.tick(1_320);
  sameVector(position(drawer), base.clone().add(new T.Vector3(0, 0, -.3)));
  const precise = new T.Box3().setFromObject(f.full.root.parent!, true);
  expect(f.onDimensions).toHaveBeenCalledExactlyOnceWith({
    size: precise.getSize(new T.Vector3()).multiplyScalar(1000).toArray(), bottom: precise.min.y * 1000,
  });
  expect(f.frames.pending).toBe(0);
  expect(beforeFrame).toEqual({ renders: 0, queued: 1, materialWrites: 0, visibilityWrites: 0 });
  expect({ stale, atStart, repeated }).toEqual({
    stale: { renders: 0, queued: 1, depth: base.z },
    atStart: { renders: 0, queued: 1, depth: base.z },
    repeated: { renders: 0, queued: 1, depth: firstMotion.depth },
  });
});

it.each([
  { reason: 'смена видимости', hidden: new Set(['wall']), ruler: false },
  { reason: 'активная линейка', hidden: initial.hidden, ruler: true },
])('синхронно отрисовывает состояние перед движением ($reason)', async ({ hidden, ruler }) => {
  const f = fixture(false, false, true);
  await f.attach();
  vi.spyOn(performance, 'now').mockReturnValue(1_000);
  f.frames.tick(1_000);
  if (ruler) f.viewer.setMeasurementOptions({ enabled: true, showAuthored: false, points: [] });
  hooks.render.mockClear();
  f.viewer.setOptions({ ...initial, hidden, motionTargets: new Map([['slide', 1]]) });
  expect(hooks.render).toHaveBeenCalledOnce();
  expect(f.full.wall.visible).toBe(!hidden.has('wall'));
  expect(f.frames.pending).toBe(1);
});

it('сохраняет и восстанавливает заказанную позу механизма до первого кадра', async () => {
  const f = fixture(false, false, true);
  await f.attach();
  vi.spyOn(performance, 'now').mockReturnValue(1_000);
  f.frames.tick(1_000);
  const base = position(f.full.drawer);
  const closed = f.viewer.reviewCamera();
  const targets = new Map([['slide', 1] as const]);
  f.viewer.setOptions({ ...initial, motionTargets: targets });
  expect(f.frames.pending).toBe(1);

  const opened = f.viewer.reviewCamera();
  expect(opened.openMotionIds).toEqual(['slide']);
  const extended = base.clone().add(new T.Vector3(0, 0, -.3));
  sameVector(position(f.full.drawer), extended);
  expect(f.viewer.setReviewCamera(closed, 'drawer', initial.motionTargets)).toBe('bookmark');
  sameVector(position(f.full.drawer), base);
  expect(f.viewer.setReviewCamera(opened, 'drawer', targets)).toBe('bookmark');
  sameVector(position(f.full.drawer), extended);
  f.frames.tick(1_016);
  expect(f.frames.pending).toBe(0);
});

it('сокращает обход рендера в промежуточной позе и заново обновляет матрицы', async () => {
  const hinge = motions[0];
  const panels = [...scene.panels, createPart('nested', 'module', [430, 130, 410], [490, 230, 450])];
  const f = fixture(false, false, true, { ...scene, motions: [hinge], panels });
  const { root, door, bolt: nested, wall } = f.full;
  nested.userData.partId = 'nested';
  nested.position.sub(door.position);
  door.add(nested);
  const neutral = new T.Group();
  const ordered = new T.Group();
  ordered.renderOrder = 7;
  ordered.add(wall);
  neutral.add(ordered);
  root.add(neutral);
  await f.attach(root);
  vi.spyOn(performance, 'now').mockReturnValue(1_000);
  f.frames.tick(1_000);
  expect(f.frames.pending).toBe(0);

  const model = root.parent!;
  const motionGroup = door.parent!;
  const originalChildren = model.children;
  const originalRoots = [...originalChildren];
  const sourceChildren = [...root.children];
  const [world, camera] = hooks.render.mock.lastCall!;
  const originalOrder = projectedOrder(world, camera).rendered;
  expect(originalOrder).toContainEqual({ id: wall.id, groupOrder: 7 });
  const halfPose = new T.Matrix4().makeRotationY(-Math.PI / 4);
  const expected = [door, nested].map(mesh => halfPose.clone().multiply(mesh.matrixWorld));
  f.viewer.setOptions({ ...initial, motionTargets: new Map([[hinge.id, 1]]) });
  hooks.render.mockClear();

  let traversal: ReturnType<typeof projectedOrder> | undefined;
  const matrices: T.Matrix4[] = [];
  hooks.render.mockImplementation((currentWorld, currentCamera) => {
    traversal = projectedOrder(currentWorld, currentCamera);
    matrices.push(door.matrixWorld.clone(), nested.matrixWorld.clone());
  });
  f.frames.tick(1_160);
  expect(hooks.render).toHaveBeenCalledOnce();
  for (const [index, matrix] of matrices.entries()) {
    for (const [element, value] of matrix.elements.entries()) expect(value).toBeCloseTo(expected[index].elements[element], 10);
    const vertex = new T.Vector3(.012, .02, -.01);
    sameVector(vertex.clone().applyMatrix4(matrix).project(camera), vertex.applyMatrix4(expected[index]).project(camera));
  }
  expect(traversal?.rendered).toEqual(originalOrder);
  expect(traversal?.visited).toContain(ordered);
  expect(traversal?.visited).not.toContain(neutral);
  expect(traversal?.visited).not.toContain(motionGroup);
  expect(model.children).toBe(originalChildren);
  expect(model.children).toEqual(originalRoots);
  expect(root.children).toEqual(sourceChildren);
  expect(door.parent).toBe(motionGroup);
  expect(nested.parent).toBe(door);
  expect(world.matrixWorldAutoUpdate).toBe(true);
});

it('разносит примитивы одной детали вместе и сохраняет мировой сдвиг при повороте, выдвижении и смене GLB', async () => {
  const f = fixture();
  const base = { door: position(f.preview.door), bolt: position(f.preview.bolt), drawer: position(f.preview.drawer), wall: position(f.preview.wall) };
  const camera = hooks.render.mock.lastCall![1];
  if (!(camera instanceof T.OrthographicCamera)) throw Error('Нет ортографической камеры.');
  const baseZoom = camera.zoom;
  const baseProjection = camera.right;
  f.viewer.setExplosion(1);
  const doorShift = position(f.preview.door).sub(base.door);
  const drawerShift = position(f.preview.drawer).sub(base.drawer);
  expect(doorShift.length()).toBeGreaterThan(.05);
  expect(doorShift.z).toBeLessThan(0);
  expect(drawerShift.z).toBeGreaterThan(0);
  sameVector(position(f.preview.bolt).sub(base.bolt), doorShift);
  sameVector(position(f.preview.wall), base.wall);
  expect(camera.right).toBeGreaterThan(baseProjection);
  expect(camera.zoom).toBe(baseZoom);
  expect(f.onDimensions).not.toHaveBeenCalled();

  await f.attach();
  sameVector(position(f.full.door).sub(base.door), doorShift);
  sameVector(position(f.full.drawer).sub(base.drawer), drawerShift);
  const open = { ...initial, selected: 'door', hidden: new Set(['drawer']),
    motionTargets: new Map<string, 0 | 1>([['hinge', 1], ['slide', 1]]) };
  f.viewer.setOptions(open);
  const shownDoor = position(f.full.door), shownDrawer = position(f.full.drawer);
  const shownOpenDimensions = f.onDimensions.mock.lastCall?.[0];
  expect(shownOpenDimensions).toBeDefined();
  expect(f.full.drawer.visible).toBe(false);
  const selectedMaterial = f.full.door.material;
  expect(f.full.bolt.material).toBe(selectedMaterial);

  f.viewer.setExplosion(0);
  const openDoor = position(f.full.door), openDrawer = position(f.full.drawer);
  sameVector(shownDoor.sub(openDoor), doorShift);
  sameVector(shownDrawer.sub(openDrawer), drawerShift);
  sameVector(position(f.full.wall), base.wall);
  expect(f.full.door.material).toBe(selectedMaterial);
  expect(camera.right).toBe(baseProjection);
  f.viewer.setOptions(initial);
  f.viewer.setOptions(open);
  expect(f.onDimensions.mock.lastCall?.[0]).toEqual(shownOpenDimensions);

  f.viewer.setExplosion(.5);
  sameVector(position(f.full.door).sub(openDoor), doorShift.clone().multiplyScalar(.5));
  f.viewer.setExplosion(Number.NaN);
  sameVector(position(f.full.door), openDoor);
  expect(f.viewer.reviewCamera().openMotionIds).toEqual(['hinge', 'slide']);
});

it('сохраняет направление разнесения во время воспроизведения шарнира и выдвижения', async () => {
  const f = fixture(true, false);
  await f.attach();
  const baseDoor = position(f.full.door), baseDrawer = position(f.full.drawer);
  f.viewer.setExplosion(1);
  const doorShift = position(f.full.door).sub(baseDoor), drawerShift = position(f.full.drawer).sub(baseDrawer);
  vi.spyOn(performance, 'now').mockReturnValue(1_000);
  f.viewer.setOptions({ ...initial, motionTargets: new Map([['hinge', 1], ['slide', 1]]) });
  const frame = f.frames.tick;
  frame(1_160);
  const halfwayDoor = baseDoor.clone().applyAxisAngle(new T.Vector3(0, 1, 0), -Math.PI / 4).add(doorShift);
  const halfwayDrawer = baseDrawer.clone().add(new T.Vector3(0, 0, -.15)).add(drawerShift);
  sameVector(position(f.full.door), halfwayDoor);
  sameVector(position(f.full.drawer), halfwayDrawer);
  expect(f.onDimensions).not.toHaveBeenCalled();
  frame(1_320);
  expect(f.onDimensions).toHaveBeenCalledOnce();
  expect(f.frames.pending).toBe(0);
});

it.each([
  { geometry: 'упакованные координаты', morph: false, fallback: false },
  { geometry: 'морфинг', morph: true, fallback: true },
])('сохраняет точные габариты после остановки механизма ($geometry)', async ({ morph, fallback }) => {
  const hinge: Motion = { id: 'precise-hinge', kind: 'door', label: 'Створка', base: 0, tracks: [
    { type: 'hinge', partIds: ['door'], pivot: [140, 80, 110], axis: [0, .6, .8], angleDegrees: 37 },
  ] };
  const panels = [createPart('door', 'module', [220, 140, 200], [840, 660, 250]),
    createPart('fixed', 'module', [620, -410, -350], [1220, -130, -290])];
  const display = { ...initial, dimensions: false, hidden: new Set(['fixed']) };
  const f = fixture(false, false, true, { ...scene, panels, motions: [hinge] }, display);
  const outline = new T.Shape([new T.Vector2(0, 0), new T.Vector2(.62, 0), new T.Vector2(.18, .52), new T.Vector2(.02, .37)]);
  const geometry = new T.ExtrudeGeometry(outline, { depth: .05, bevelEnabled: false });
  if (morph) {
    const target = new T.Float32BufferAttribute(geometry.getAttribute('position').array, 3);
    for (let index = 0; index < target.count; index++) target.setY(index, target.getY(index) + .3);
    geometry.morphAttributes.position = [target];
  }
  const door = new T.Mesh(geometry, new T.MeshStandardMaterial());
  if (morph) door.morphTargetInfluences![0] = .6;
  door.position.set(.22, .14, .2);
  door.userData.partId = 'door';
  const fixed = new T.Mesh(new T.BoxGeometry(.6, .28, .06), new T.MeshStandardMaterial());
  fixed.position.set(.92, -.27, -.32);
  fixed.userData.partId = 'fixed';
  const source = new T.Group().add(door, fixed);
  await f.attach(source);
  const model = source.parent!;
  expect(model.matrixWorld.determinant()).toBeLessThan(0);
  expect(fixed.visible).toBe(false);

  const fullScan = vi.spyOn(T.Box3.prototype, 'setFromObject');
  vi.spyOn(performance, 'now').mockReturnValue(1_000);
  f.viewer.setOptions({ ...display, motionTargets: new Map([[hinge.id, 1]]) });
  f.frames.tick(1_160);
  expect(f.onDimensions).not.toHaveBeenCalled();
  f.frames.tick(1_320);
  const usedFullScan = fullScan.mock.calls.some(([object, precise]) => object === model && precise === true);
  fullScan.mockRestore();

  const precise = new T.Box3().setFromObject(model, true);
  const conservative = new T.Box3().setFromObject(model);
  const size = precise.getSize(new T.Vector3());
  expect(conservative.getSize(new T.Vector3()).distanceTo(size)).toBeGreaterThan(.01);
  expect(precise.min.y).toBe(new T.Box3().setFromObject(fixed, true).min.y);
  expect(f.onDimensions).toHaveBeenCalledExactlyOnceWith({ size: size.multiplyScalar(1000).toArray(), bottom: precise.min.y * 1000 });
  expect(usedFullScan).toBe(fallback);
});

it('переиспользует точные габариты ранее достигнутых поз створки и ящика', async () => {
  const hinge: Motion = { id: 'hinge', kind: 'door', label: 'Створка', base: 0, tracks: [
    { type: 'hinge', partIds: ['door'], pivot: [140, 80, 110], axis: [0, .6, .8], angleDegrees: 37 },
  ] };
  const slide: Motion = { id: 'slide', kind: 'drawer', label: 'Ящик', base: 0, tracks: [
    { type: 'slide', partIds: ['drawer'], offset: [0, 0, 900] },
  ] };
  const panels = [createPart('door', 'module', [220, 140, 200], [1020, 790, 330]),
    createPart('drawer', 'module', [-580, 90, 265], [-120, 310, 335]),
    createPart('fixed', 'module', [-110, -510, -245], [130, -330, -135])];
  const display = { ...initial, dimensions: false, hidden: new Set(['fixed']) };
  const f = fixture(false, true, true, { ...scene, panels, motions: [hinge, slide] }, display);
  const face = [0, 0, 0, .8, 0, 0, .15, .65, .13];
  const vertices = Array.from({ length: 96 }, () => face).flat();
  const shape = new T.BufferGeometry().setAttribute('position', new T.Float32BufferAttribute(vertices, 3));
  const door = new T.Mesh(shape, new T.MeshStandardMaterial());
  const drawer = new T.Mesh(new T.BoxGeometry(.46, .22, .07, 8, 8, 8), new T.MeshStandardMaterial());
  const fixed = new T.Mesh(new T.BoxGeometry(.24, .18, .11, 8, 8, 8), new T.MeshStandardMaterial());
  door.position.set(.22, .14, .2);
  drawer.position.set(-.35, .2, .3);
  fixed.position.set(.01, -.42, -.19);

  const meshes = { door, drawer, fixed };
  const reads = { door: 0, drawer: 0, fixed: 0 };
  for (const id of ['door', 'drawer', 'fixed'] as const) {
    const mesh = meshes[id];
    mesh.userData = { partId: id, peroNativeEdges: null };
    const positions = mesh.geometry.getAttribute('position') as T.BufferAttribute;
    positions.array = new Proxy(positions.array, {
      get(values, key) {
        if (typeof key === 'string' && /^\d+$/u.test(key)) reads[id]++;
        return Reflect.get(values, key, values);
      },
    });
  }
  const source = new T.Group().add(door, drawer, fixed);
  await f.attach(source);
  f.frames.tick(performance.now());
  const model = source.parent!;
  expect(fixed.visible).toBe(false);

  function applyPose(...ids: string[]) {
    reads.door = reads.drawer = reads.fixed = 0;
    f.onDimensions.mockClear();
    f.viewer.setOptions({ ...display, motionTargets: new Map(ids.map(id => [id, 1] as const)) });
    const positionReads = { ...reads };
    const reference = new T.Box3().setFromObject(model, true);
    const dimensions = { size: reference.getSize(new T.Vector3()).multiplyScalar(1000).toArray(), bottom: reference.min.y * 1000 };
    expect(f.onDimensions).toHaveBeenCalledExactlyOnceWith(dimensions);
    return { positionReads, dimensions };
  }

  const movedDrawer = applyPose(slide.id);
  const movedBoth = applyPose(slide.id, hinge.id);
  const returnedDrawer = applyPose(slide.id);
  f.viewer.setOptions(display);
  const reopenedBoth = applyPose(hinge.id, slide.id);
  expect(movedBoth.dimensions.size).not.toEqual(movedDrawer.dimensions.size);
  expect(returnedDrawer.dimensions).toEqual(movedDrawer.dimensions);
  expect(reopenedBoth.dimensions).toEqual(movedBoth.dimensions);
  expect(Object.values(movedDrawer.positionReads).every(value => value > 0)).toBe(true);
  expect(Object.values(movedBoth.positionReads).every(value => value > 0)).toBe(true);
  expect(returnedDrawer.positionReads).toEqual({ door: 0, drawer: 0, fixed: 0 });
  expect(reopenedBoth.positionReads).toEqual({ door: 0, drawer: 0, fixed: 0 });
});

it('пересчитывает габариты той же открытой позы после замены предпросмотра на GLB', async () => {
  const f = fixture(true, true, true);
  const open = { ...initial, motionTargets: new Map([['hinge', 1] as const]) };
  f.viewer.setOptions(open);
  const previewDimensions = f.onDimensions.mock.lastCall?.[0];
  expect(previewDimensions).toBeDefined();
  f.viewer.setOptions(initial);
  f.viewer.setOptions(open);
  expect(f.onDimensions.mock.lastCall?.[0]).toEqual(previewDimensions);

  f.full.wall.position.y += 1.2;
  f.onDimensions.mockClear();
  await f.attach();
  const precise = new T.Box3().setFromObject(f.full.root.parent!, true);
  const dimensions = { size: precise.getSize(new T.Vector3()).multiplyScalar(1000).toArray(), bottom: precise.min.y * 1000 };
  expect(dimensions).not.toEqual(previewDimensions);
  expect(f.onDimensions).toHaveBeenCalledExactlyOnceWith(dimensions);
});

it('разводит совпавшие детали и сохраняет положение вложенного контекста', () => {
  const first = createPart('one', 'module', [0, 0, 0], [100, 100, 100]);
  const second = { ...first, id: 'two' };
  const plan = planExplosion([first, second, scene.panels[2]]);
  const reordered = planExplosion([second, scene.panels[2], first]);
  expect(plan.offsets.has('wall')).toBe(false);
  const oneDelta = plan.offsets.get('one')!, twoDelta = plan.offsets.get('two')!;
  expect(oneDelta.distanceTo(twoDelta)).toBeGreaterThan(.01);
  sameVector(oneDelta, reordered.offsets.get('one')!);

  const frame = new T.Group(), root = new T.Group(), outer = new T.Group(), inner = new T.Group(), wall = new T.Group();
  frame.scale.z = -1;
  frame.add(root);
  root.add(outer);
  outer.rotation.y = Math.PI / 2;
  outer.add(inner, wall);
  const start = [position(outer), position(inner), position(wall)];
  const apply = bindExplosion(frame, root, new Map([['one', new Set([outer])], ['two', new Set([inner])],
    ['wall', new Set([wall])]]), plan.offsets);
  const inWorld = (delta: T.Vector3) => delta.clone().multiply(new T.Vector3(1, 1, -1));
  apply(1);
  sameVector(position(outer).sub(start[0]), inWorld(oneDelta));
  sameVector(position(inner).sub(start[1]), inWorld(twoDelta));
  sameVector(position(wall), start[2]);
  apply(0);
  sameVector(position(outer), start[0]);
  sameVector(position(inner), start[1]);
  sameVector(position(wall), start[2]);
});

it('копирует свежий кадр 3D и размеры до асинхронного кодирования PNG', async () => {
  const f = fixture();
  await f.attach();
  f.viewer.setView('front');
  f.viewer.setOptions({ ...initial, dark: true, hidden: new Set(['drawer']) });
  f.viewer.setExplosion(.7);
  const [, renderCanvas] = hooks.createRenderer.mock.lastCall!;
  expect(hooks.createRenderer.mock.lastCall![0].preserveDrawingBuffer).toBeFalsy();
  f.frames.tick(16);
  f.output.length = 0;
  f.paint.fillText.mockClear();
  Object.assign(f.host, { parentElement: {} });
  vi.stubGlobal('getComputedStyle', () => ({ backgroundColor: 'rgb(36, 34, 33)' }));

  f.viewer.setSelected('wall');
  expect(f.output).toEqual([]);
  const promise = f.viewer.capturePng();
  expect(f.output).toEqual(['render', 'overlay', 'background', 'render-copy', 'overlay-copy', 'encode']);
  expect(f.compositing.fillStyle).toBe('rgb(36, 34, 33)');
  expect(f.paint.fillText.mock.calls.some(([label]) => label.endsWith('мм'))).toBe(true);
  expect(f.compositing.drawImage.mock.calls[0]?.[0]).toBe(renderCanvas);
  expect(f.compositing.drawImage.mock.calls[1]?.[0]).toBe(f.overlay);
  expect(f.snapshot).toMatchObject({ width: 1240, height: 960 });
  expect(f.snapshot.toBlob.mock.lastCall?.[1]).toBe('image/png');
  const expected = new Blob(['frame'], { type: 'image/png' });
  f.snapshots[0](expected);
  expect(await promise).toBe(expected);
  f.frames.tick(32);
  expect(f.output).toEqual(['render', 'overlay', 'background', 'render-copy', 'overlay-copy', 'encode']);
  expect(hooks.load).toHaveBeenCalledOnce();
});

it('не создаёт PNG без установленного кадра и прекращает кодирование для закрытого просмотрщика', async () => {
  const f = fixture(false);
  expect(await f.viewer.capturePng()).toBeUndefined();
  expect(f.snapshots).toHaveLength(0);
  await f.attach();
  const pending = f.viewer.capturePng();
  expect(f.snapshots).toHaveLength(1);
  f.close();
  expect(await pending).toBeUndefined();
  f.snapshots[0](new Blob(['late'], { type: 'image/png' }));
  expect(await f.viewer.capturePng()).toBeUndefined();
});
