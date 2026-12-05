import * as T from 'three';
import type { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { afterEach, expect, it, vi } from 'vitest';
import { createViewer } from '../../apps/web/src/three-viewer.js';
import type { DisplayOptions, ViewerMeasurementPoint, ViewerState } from '../../apps/web/src/three-viewer.js';
import type { Motion, Panel, Scene, SectionPlane, Vec3 } from '../../apps/web/src/types.js';
import { snapMeasurement } from '../../apps/web/src/viewer-measurements.js';
import { createViewerFrames } from './viewer-frames-fixture.js';

type Camera = T.OrthographicCamera | T.PerspectiveCamera;
const hooks = vi.hoisted(() => ({
  load: vi.fn(), preview: vi.fn(), render: vi.fn<(camera: Camera, world: T.Scene) => void>(),
  dom: vi.fn<(canvas: EventTarget) => void>(),
}));

vi.mock('three', async importOriginal => {
  const actual = await importOriginal<typeof T>();
  class Renderer {
    domElement = Object.assign(new EventTarget(), { style: {}, setAttribute() {}, remove() {} });
    constructor() { hooks.dom(this.domElement); }
    setPixelRatio() {}
    getPixelRatio() { return 1; }
    setClearColor() {}
    setSize() {}
    render(world: T.Scene, camera: Camera) {
      world.updateMatrixWorld();
      camera.updateMatrixWorld();
      hooks.render(camera, world);
    }
    dispose() {}
    getContext() { return { isContextLost: () => false, getExtension: () => null }; }
  }
  return { ...actual, WebGLRenderer: Renderer };
});

vi.mock('three/addons/controls/OrbitControls.js', async () => {
  const { EventDispatcher, Vector3 } = await vi.importActual<typeof T>('three');
  class Controls extends EventDispatcher {
    target = new Vector3();
    mouseButtons = {};
    touches = {};
    constructor(public object: Camera) { super(); }
    update() { this.object.lookAt(this.target); return false; }
    dispose() {}
  }
  return { OrbitControls: Controls };
});

vi.mock('../../apps/web/src/three-assets', async importOriginal => ({
  ...await importOriginal<typeof import('../../apps/web/src/three-assets.js')>(), loadLocalGlb: hooks.load,
}));
vi.mock('../../apps/web/src/scene-preview', () => ({ createScenePreview: hooks.preview }));

const initial: DisplayOptions = {
  groups: { board: true, front: true, back: true, component: true }, hidden: new Set(), hiddenGroups: new Set(),
  dimensions: false, dark: false, panelStyle: 'color', motionTargets: new Map(),
};

const plate = (id: string, min: Vec3, max: Vec3): Panel => ({
  id, moduleId: 'module', name: id, materialId: 'stock', min, max, plane: 'xy',
});

const motions: Motion[] = [{ id: 'slide', kind: 'drawer', label: 'Движение', base: 0,
  tracks: [{ type: 'slide', partIds: ['board'], offset: [0, 0, 120] }] }];

const scene: Scene = {
  name: 'Пробный проект', units: 'mm', modules: [{ id: 'module', name: 'Шкаф' }], materials: [], motions,
  panels: [plate('board', [-500, -500, -20], [500, 500, 20]), plate('front', [-200, -200, -270], [200, 200, -230])],
  authoredDimensions: [{ id: 'native-dim', source: 'skp', kind: 'linear', start: [-280, 150, -20], end: [280, 150, -20],
    lineStart: [-280, 250, -20], lineEnd: [280, 250, -20], labelPosition: [0, 300, -20], valueMm: 560, label: 'Размер автора' }],
};

function makeModel() {
  const root = new T.Group();
  const board = new T.Mesh(new T.BoxGeometry(1, 1, .04), new T.MeshStandardMaterial());
  const frontGroup = new T.Group();
  const front = new T.Mesh(new T.BoxGeometry(.4, .4, .04), new T.MeshStandardMaterial());
  board.userData.partId = 'board';
  front.userData.partId = 'front';
  front.position.z = -.25;
  frontGroup.add(front);
  root.add(board, frontGroup);
  return { root, board, front, frontGroup };
}

let active: ReturnType<typeof createViewer> | undefined;

afterEach(() => {
  active?.close();
  active = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

type TestRect = Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom' | 'width' | 'height'> & { selector?: string };

function fixture(reducedMotion = true, width = 650, source = scene, controls?: readonly TestRect[],
  wire?: T.LineSegments, height = 480) {
  const frames = createViewerFrames();
  vi.stubGlobal('window', Object.assign(new EventTarget(), frames, { devicePixelRatio: 1, matchMedia: () => ({ matches: reducedMotion }) }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const rect = { left: 30, top: 50, width, height };
  const viewport = controls && Object.assign(new EventTarget(), {
    querySelectorAll: (selector: string) => controls.filter(control => !control.selector || selector.includes(control.selector))
      .map(control => ({ getBoundingClientRect: () => control })),
  });
  const host = Object.assign(new EventTarget(), { clientWidth: rect.width, clientHeight: rect.height, append() {},
    parentElement: viewport, getBoundingClientRect: () => rect });
  const paint = { setTransform() {}, beginPath() {}, moveTo() {}, lineTo: vi.fn<(x: number, y: number) => void>(), stroke() {}, roundRect() {}, fill() {},
    arc() {}, fillRect() {}, save() {}, restore() {}, setLineDash() {}, clearRect() {},
    fillText: vi.fn<(value: string, x: number, y: number) => void>(), measureText(text: string) { return { width: text.length * 5 }; } };
  const overlay = { width: 0, height: 0, getContext: () => paint,
    ...(controls && { getBoundingClientRect: () => ({ ...rect, left: 32, top: 54 }) }),
  } as unknown as HTMLCanvasElement;
  const onState = vi.fn<(state: ViewerState) => void>();
  const onSelect = vi.fn();
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  hooks.load.mockReturnValue(new Promise((res, fail) => { resolve = res; reject = fail; }));
  const preview = makeModel();
  hooks.preview.mockReturnValue(preview.root);
  const viewer = createViewer(host as unknown as HTMLDivElement, overlay, source, '/fixture.glb', motions, initial,
    onSelect, () => undefined, onState);
  active = viewer;
  viewer.setView('front');

  const full = makeModel();
  if (wire) { full.root.clear(); full.root.add(wire); }
  async function attach(expectedParts = wire ? 1 : 2) {
    const associations = new Map<T.Object3D, { primitives: number }>();
    full.root.traverse(object => { if (object instanceof T.Mesh) associations.set(object, { primitives: 0 }); });
    resolve({ scene: full.root, parser: { associations } });
    await vi.waitFor(() => expect(onState).toHaveBeenLastCalledWith({ phase: 'ready', parts: expectedParts }));
  }
  async function rejectGlb() {
    expect(onState).toHaveBeenLastCalledWith({ phase: 'preview', parts: 2 });
    reject(new Error('Не удалось загрузить GLB редакции.'));
    await vi.waitFor(() => expect(onState).toHaveBeenLastCalledWith({ phase: 'limited', parts: 2 }));
  }
  function tap(mesh: T.Object3D, point: Vec3, options?: {
    touch?: boolean; drag?: boolean; deferClick?: boolean; pointerId?: number; clickDetail?: number;
    multiTouch?: boolean;
  }) {
    const camera = hooks.render.mock.lastCall![0];
    const projected = mesh.localToWorld(new T.Vector3(...point)).project(camera);
    const canvas = hooks.dom.mock.lastCall![0];
    const mouse = { clientX: rect.left + (projected.x + 1) * rect.width / 2,
      clientY: rect.top + (1 - projected.y) * rect.height / 2, button: 0, isPrimary: true, pointerId: options?.pointerId ?? 1,
      pointerType: options?.touch ? 'touch' : 'mouse' };
    function down(pointer: typeof mouse) {
      const event = Object.assign(new Event('pointerdown'), pointer);
      Object.defineProperty(event, 'target', { value: canvas });
      window.dispatchEvent(event);
      canvas.dispatchEvent(Object.assign(new Event('pointerdown'), pointer));
    }
    down(mouse);
    const secondary = { ...mouse, isPrimary: false, pointerId: mouse.pointerId + 1, clientX: mouse.clientX + 15 };
    if (options?.multiTouch) down(secondary);
    if (options?.drag) canvas.dispatchEvent(Object.assign(new Event('pointermove'), { ...mouse, clientX: mouse.clientX + 30 }));
    canvas.dispatchEvent(Object.assign(new Event('pointerup'), mouse));
    if (options?.multiTouch) canvas.dispatchEvent(Object.assign(new Event('pointerup'), secondary));
    const click = (legacy = false, overrides?: Partial<PointerEvent>) => {
      const { pointerId, pointerType, ...coordinates } = mouse;
      const detail = options?.clickDetail ?? 1;
      const event = Object.assign(new Event('click', { cancelable: true }), coordinates,
        legacy ? { detail } : { detail, pointerId, pointerType }, overrides);
      if (!options?.touch) Object.defineProperty(event, 'target', { value: canvas });
      window.dispatchEvent(event);
      return event;
    };
    if (!options?.deferClick && !options?.drag && !options?.multiTouch) click();
    return click;
  }
  return { viewer, frames, preview, attach, rejectGlb, full, onSelect, paint, tap };
}

it('привязка перспективной линейки пересчитывает экранную долю ребра в мировую', () => {
  const scene = new T.Group();
  const geometry = new T.BufferGeometry().setAttribute('position',
    new T.Float32BufferAttribute([0, 0, -1, 2, 0, -3, 0, 2, -1], 3));
  const mesh = new T.Mesh(geometry);
  const outline = new T.EdgesGeometry(geometry);
  scene.add(mesh);
  const camera = new T.PerspectiveCamera(45, 1, .001, 20);
  const project = (point: T.Vector3) => {
    const ndc = point.clone().project(camera);
    return [ndc.x * 200, ndc.y * 200] as const;
  };
  const expected = new T.Vector3(.5, 0, -1.5);
  const projected = project(expected);
  const result = snapMeasurement('edge', { object: mesh, point: expected, distance: 1.5,
    face: { a: 0, b: 1, c: 2, normal: new T.Vector3(), materialIndex: 0 } }, [projected[0], projected[1] + 2],
  8, project, scene, () => outline, undefined, { near: camera.near, far: camera.far, depth: point => -point.z });
  expect(result.snap).toBe('edge');
  expect(result.point[0]).toBeCloseTo(500, 7);
  expect(result.point[2]).toBeCloseTo(-1500, 7);
});

it('проверяет лучом только близкие кандидаты при выборе и замере в большой сцене', async () => {
  const scattered = Array.from({ length: 128 }, (_, index) => {
    const x = (index + 2) * 2_000;
    return plate(`apart-${index}`, [x - 250, -250, -20], [x + 250, 250, 20]);
  });
  const f = fixture(true, 390, { ...scene, panels: [...scene.panels, ...scattered], previewParts: [{
    id: 'reference', name: 'Опорный отрезок', moduleId: 'module', materialId: 'stock',
    primitive: 'lines', role: 'component', appearanceEditable: false, min: [-100100, 900, 0], max: [-99900, 900, 0],
  }] });
  const geometry = new T.BoxGeometry(.5, .5, .04);
  const material = new T.MeshStandardMaterial();
  for (const [index, panel] of scattered.entries()) {
    const mesh = new T.Mesh(geometry, material);
    mesh.userData.partId = panel.id;
    mesh.position.x = (index + 2) * 2;
    f.full.root.add(mesh);
  }
  const wire = new T.LineSegments(new T.BufferGeometry()
    .setAttribute('position', new T.Float32BufferAttribute([-.1, 0, 0, .1, 0, 0], 3)), new T.LineBasicMaterial());
  wire.userData.partId = 'reference';
  wire.position.set(-100, .9, 0);
  f.full.root.add(wire);
  await f.attach(131);
  const frame = f.frames.tick;
  for (let time = 0; time <= 160; time += 16) frame(time);
  const intersect = vi.spyOn(T.Raycaster.prototype, 'intersectObjects');

  f.tap(f.full.board, [0, .35, -.02]);
  expect(f.onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'board' }));
  expect(intersect.mock.lastCall?.[0].length).toBeLessThan(8);
  f.tap(wire, [0, .002, 0], { touch: true });
  expect(f.onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'reference' }));

  const onPick = vi.fn<(point: ViewerMeasurementPoint) => void>();
  f.viewer.setMeasurementOptions({ enabled: true, showAuthored: false, points: [], onPick });
  f.tap(f.full.board, [0, .35, -.02]);
  expect(onPick).toHaveBeenLastCalledWith(expect.objectContaining({ partId: 'board' }));
  expect(intersect.mock.lastCall?.[0].length).toBeLessThan(8);

  f.viewer.setOptions({ ...initial, motionTargets: new Map([['slide', 1]]) });
  f.tap(f.full.board, [0, .35, -.02]);
  expect(onPick).toHaveBeenLastCalledWith(expect.objectContaining({ partId: 'board' }));
  expect(intersect.mock.lastCall?.[0].length).toBe(131);

  f.viewer.setOptions(initial);
  f.tap(f.full.board, [0, .35, -.02]);
  expect(onPick).toHaveBeenLastCalledWith(expect.objectContaining({ partId: 'board' }));
  expect(intersect.mock.lastCall?.[0].length).toBeLessThan(8);
});

it('показывает сечение модели с контуром и исключает отсечённую сторону из выбора', async () => {
  const f = fixture(true, 390, { ...scene, sectionPlane: {
    normal: [0, -1, 0], constantMm: 0, lineColor: '#000000', lineWidthPx: 3,
  } });
  await f.attach();
  const visible = { ...initial, hidden: new Set(['front']) };
  f.viewer.setOptions(visible);
  f.tap(f.full.board, [0, .35, -.02]);
  expect(f.onSelect).toHaveBeenLastCalledWith(undefined);
  f.tap(f.full.board, [0, -.35, -.02]);
  expect(f.onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'board' }));

  const world = hooks.render.mock.lastCall![1];
  const contour = world.getObjectsByProperty('isLineSegments2', true).find(line => line.visible) as LineSegments2 | undefined;
  expect(contour).toBeDefined();
  expect(contour!.material.linewidth).toBe(3);
  expect(contour!.material.color.getHexString()).toBe('000000');
  expect(contour!.material.depthTest).toBe(true);
  expect(contour!.geometry.getAttribute('instanceStart').getY(0)).toBeCloseTo(0);
  const grid = world.getObjectsByProperty('type', 'GridHelper')[0] as T.GridHelper;
  expect((grid.material as T.Material).clippingPlanes).toBeNull();
  f.frames.tick(1000);
  for (const style of ['color', 'white', 'xray', 'wire'] as const) {
    f.viewer.setOptions({ ...visible, panelStyle: style });
    const [plane] = f.full.board.material.clippingPlanes ?? [];
    expect(plane?.distanceToPoint(new T.Vector3(0, .35, 0))).toBeCloseTo(-.35);
  }
  const edge = f.full.board.children.find(child => child.type === 'LineSegments') as T.LineSegments<T.BufferGeometry, T.LineBasicMaterial> | undefined;
  expect(edge?.material.clippingPlanes?.[0].distanceToPoint(new T.Vector3(0, .35, 0))).toBeCloseTo(-.35);
  f.viewer.setOptions({ ...visible, hidden: new Set(['board', 'front']) });
  expect(f.full.board.visible).toBe(false);
  expect(contour!.visible).toBe(false);
});

it('переключает оформление заливки сечения без повторной триангуляции', async () => {
  const workers: SectionWorker[] = [];
  class SectionWorker extends EventTarget {
    constructor() { super(); workers.push(this); }
    postMessage = vi.fn();
    terminate = vi.fn();
  }
  vi.stubGlobal('Worker', SectionWorker);
  const f = fixture(true, 390, { ...scene, sectionPlane: {
    normal: [0, -1, 0], constantMm: 0, lineColor: '#000000', lineWidthPx: 3, fillColor: '#FEDCBA',
  } });
  const visible = { ...initial, hidden: new Set(['front']) };
  f.viewer.setOptions(visible);
  await f.attach();
  const worker = workers.at(-1)!;
  expect(worker.postMessage).toHaveBeenCalledOnce();
  worker.dispatchEvent(new MessageEvent('message', { data: {
    positions: new Float32Array([-.5, 0, -.02, .5, 0, -.02, .5, 0, .02, -.5, 0, .02]),
    indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
  } }));
  f.frames.tick(1000);

  const world = hooks.render.mock.lastCall![1];
  const caps = () => world.getObjectsByProperty('isMesh', true).filter((object): object is T.Mesh<T.BufferGeometry, T.MeshBasicMaterial> =>
    object instanceof T.Mesh && object.material instanceof T.MeshBasicMaterial && object.material.color.getHexString() === 'fedcba');
  const [cap] = caps();
  expect(caps()).toHaveLength(1);
  const geometry = cap.geometry;
  expect(cap.material).toMatchObject({ visible: true, transparent: false, opacity: 1, depthWrite: true });

  f.viewer.setOptions({ ...visible, panelStyle: 'wire' });
  expect(cap.material.visible).toBe(false);
  expect(world.getObjectsByProperty('isLineSegments2', true).some(line => line.visible)).toBe(true);

  f.viewer.setOptions({ ...visible, panelStyle: 'xray' });
  expect(cap.material).toMatchObject({ visible: true, transparent: true, opacity: f.full.board.material.opacity, depthWrite: false });

  f.viewer.setOptions({ ...visible, panelStyle: 'white' });
  expect(cap.material).toMatchObject({ visible: true, transparent: false, opacity: 1, depthWrite: true });
  expect(caps()).toEqual([cap]);
  expect(cap.geometry).toBe(geometry);
  expect(worker.postMessage).toHaveBeenCalledOnce();
});

it('учитывает отражение глубины и убирает контур после перемещения детали из сечения', async () => {
  const f = fixture(true, 390, { ...scene, sectionPlane: {
    normal: [0, 0, 1], constantMm: 0, lineColor: '#000000', lineWidthPx: 3,
  } });
  await f.attach();
  const visible = { ...initial, hidden: new Set(['front']) };
  f.viewer.setOptions(visible);
  const plane = f.full.board.material.clippingPlanes![0];
  expect(plane.distanceToPoint(f.full.board.localToWorld(new T.Vector3(0, 0, .01)))).toBeCloseTo(.01);
  expect(plane.distanceToPoint(f.full.board.localToWorld(new T.Vector3(0, 0, -.01)))).toBeCloseTo(-.01);
  const world = hooks.render.mock.lastCall![1];
  const contour = world.getObjectsByProperty('isLineSegments2', true).find(line => line.visible) as LineSegments2 | undefined;
  expect(contour).toBeDefined();
  const released = vi.spyOn(contour!.geometry, 'dispose');

  f.viewer.setOptions({ ...visible, motionTargets: new Map([['slide', 1]]) });
  expect(world.getObjectsByProperty('isLineSegments2', true)).toEqual([]);
  expect(released).toHaveBeenCalledOnce();
  expect(plane.distanceToPoint(f.full.board.localToWorld(new T.Vector3(0, 0, -.01)))).toBeCloseTo(.11);
});

it('привязка линейки к краю сечения пропускает скрытую вершину', async () => {
  const f = fixture(true, 390, { ...scene, sectionPlane: {
    normal: [0, -1, 0], constantMm: 495, lineColor: '#000000', lineWidthPx: 3,
  } });
  await f.attach();
  f.viewer.setOptions({ ...initial, hidden: new Set(['front']) });
  const onPick = vi.fn<(point: ViewerMeasurementPoint) => void>();
  f.viewer.setMeasurementOptions({ enabled: true, showAuthored: false, points: [], onPick });
  f.tap(f.full.board, [.497, .496, -.02]);
  expect(onPick).not.toHaveBeenCalled();
  f.tap(f.full.board, [.497, .493, -.02]);
  expect(onPick).toHaveBeenCalledOnce();
  expect(onPick.mock.lastCall![0].point[1]).toBeLessThanOrEqual(495.001);
});

const highCut: SectionPlane = { normal: [0, -1, 0], constantMm: 0, lineColor: '#236aff', lineWidthPx: 3 };
const sideCut: SectionPlane = { normal: [1, 0, 0], constantMm: 0, lineColor: '#287f59', lineWidthPx: 2 };
const sectionGroupScene: Scene = { ...scene,
  groups: [
    { id: 'cabinet', name: 'Шкаф', moduleId: 'module' },
    { id: 'inner', name: 'Вложенный узел', moduleId: 'module', parentId: 'cabinet' },
    { id: 'adjacent', name: 'Соседняя деталь', moduleId: 'module' },
  ],
  panels: [{ ...scene.panels[0], groupId: 'inner' },
    { ...plate('front', [700, -200, -270], [1100, 200, -230]), groupId: 'adjacent' }],
};

function sectionFixture(source: Scene) {
  const f = fixture(true, 390, source);
  f.full.front.position.x = .9;
  f.full.front.material = f.full.board.material;
  return f;
}

it('режет дочернюю деталь двумя плоскостями. Соседняя деталь с тем же материалом остаётся видимой', async () => {
  const f = sectionFixture({ ...sectionGroupScene, groupSectionPlanes: [
    { ...highCut, groupId: 'cabinet' }, { ...sideCut, groupId: 'inner' },
  ] });
  const shared = f.full.front.material;
  const shader = vi.fn();
  shared.onBeforeCompile = shader;
  await f.attach();
  f.frames.tick(1000);
  const board = f.full.board;
  expect(board.material).not.toBe(shared);
  expect(board.material.onBeforeCompile).toBe(shader);
  expect(board.material.clippingPlanes).toHaveLength(2);
  expect(f.full.front.material).toBe(shared);
  expect(shared.clippingPlanes).toBeNull();
  expect(board.geometry.getAttribute('position').count).toBe(24);

  f.tap(board, [.25, .35, -.02]);
  expect(f.onSelect).toHaveBeenLastCalledWith(undefined);
  f.tap(board, [-.25, -.35, -.02]);
  expect(f.onSelect).toHaveBeenLastCalledWith(undefined);
  f.tap(board, [.25, -.35, -.02]);
  expect(f.onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'board' }));
  f.tap(f.full.front, [0, .1, -.02]);
  expect(f.onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'front' }));

  const world = hooks.render.mock.lastCall![1];
  const contours = world.getObjectsByProperty('isLineSegments2', true).filter(line => line.visible) as LineSegments2[];
  expect(contours.map(line => line.material.color.getHexString()).sort()).toEqual(['236aff', '287f59']);
  const high = contours.find(line => line.material.color.getHexString() === '236aff')!;
  const side = contours.find(line => line.material.color.getHexString() === '287f59')!;
  expect(high.material.clippingPlanes).toHaveLength(1);
  expect(high.material.clippingPlanes![0].normal.distanceTo(new T.Vector3(1, 0, 0))).toBeCloseTo(0);
  expect(side.material.clippingPlanes).toHaveLength(1);
  expect(side.material.clippingPlanes![0].normal.distanceTo(new T.Vector3(0, -1, 0))).toBeCloseTo(0);

  const onPick = vi.fn<(point: ViewerMeasurementPoint) => void>();
  f.viewer.setMeasurementOptions({ enabled: true, showAuthored: false, points: [], onPick });
  f.tap(board, [.25, .35, -.02]);
  expect(onPick).not.toHaveBeenCalled();
  f.tap(board, [.25, -.35, -.02]);
  f.tap(f.full.front, [0, .1, -.02]);
  expect(onPick.mock.calls.map(([point]) => point.partId)).toEqual(['board', 'front']);

  f.viewer.setOptions({ ...initial, panelStyle: 'wire' });
  const edge = board.children.find(child => child.type === 'LineSegments') as T.LineSegments<T.BufferGeometry, T.LineBasicMaterial>;
  const edgePaint = edge.material;
  expect(edgePaint.clippingPlanes).toHaveLength(2);
  expect(edgePaint.color.getHexString()).toBe('43565f');
  f.viewer.setOptions({ ...initial, panelStyle: 'wire', dark: true });
  expect(edge.material).toBe(edgePaint);
  expect(edgePaint.color.getHexString()).toBe('b3c5cd');
});

it('сохраняет общую плоскость вместе с местной и освобождает клон материала без общей карты', async () => {
  const f = sectionFixture({ ...sectionGroupScene, sectionPlane: sideCut,
    groupSectionPlanes: [{ ...highCut, groupId: 'cabinet' }],
  });
  const shared = f.full.front.material;
  shared.map = new T.Texture();
  const disposeMap = vi.spyOn(shared.map, 'dispose');
  await f.attach();
  const inside = f.full.board.material, outside = f.full.front.material;
  expect(inside.clippingPlanes).toHaveLength(2);
  expect(outside.clippingPlanes).toHaveLength(1);
  expect(inside.map).toBe(shared.map);
  expect(outside.map).toBe(shared.map);
  expect(shared.clippingPlanes).toBeNull();
  const disposeInside = vi.spyOn(inside, 'dispose'), disposeOutside = vi.spyOn(outside, 'dispose');
  shared.dispose();
  expect(disposeInside).toHaveBeenCalledOnce();
  expect(disposeOutside).toHaveBeenCalledOnce();
  expect(disposeMap).not.toHaveBeenCalled();
  f.viewer.close();
  active = undefined;
  expect(disposeInside).toHaveBeenCalledOnce();
  expect(disposeOutside).toHaveBeenCalledOnce();
  expect(disposeMap).toHaveBeenCalledOnce();
});

it('открывает меню детали при click тача, который завершает её выбор', async () => {
  const f = fixture(true, 390);
  await f.attach();
  f.viewer.setOptions({ ...initial, hidden: new Set(['front']) });
  const click = f.tap(f.full.board, [0, -.25, -.02], { touch: true, deferClick: true });
  expect(f.onSelect).not.toHaveBeenCalled();
  expect(click().defaultPrevented).toBe(true);
  expect(f.onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'board', touch: true }));
  expect(click().defaultPrevented).toBe(false);
  expect(f.onSelect).toHaveBeenCalledOnce();
});

it('принимает совместимый click WebKit в той же точке касания', async () => {
  const f = fixture(true, 390);
  await f.attach();
  f.viewer.setOptions({ ...initial, hidden: new Set(['front']) });
  const tap = { touch: true, deferClick: true, pointerId: 0 };
  const mouse = { pointerType: 'mouse', pointerId: 1 };
  const distant = f.tap(f.full.board, [0, -.25, -.02], tap);
  expect(distant(false, { ...mouse, clientX: -50 }).defaultPrevented).toBe(false);
  expect(f.onSelect).not.toHaveBeenCalled();
  const nearby = f.tap(f.full.board, [0, -.25, -.02], tap);
  expect(nearby(false, mouse).defaultPrevented).toBe(true);
  expect(nearby(false, mouse).defaultPrevented).toBe(false);
  expect(f.onSelect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'board', touch: true }));
});

it.each([false, true])('передаёт пару по правилам браузера для мыши или по интервалу касаний, touch=%s', async touch => {
  const f = fixture(true, 390);
  await f.attach();
  f.viewer.setOptions({ ...initial, hidden: new Set(['front']) });
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
  f.onSelect.mockImplementation(pick => Boolean(pick && !pick.previousPartId));
  const point: Vec3 = [0, -.25, -.02];
  f.tap(f.full.board, point, { touch, pointerId: 1 });
  expect(f.onSelect).toHaveBeenCalledOnce();
  expect(f.onSelect.mock.lastCall?.[0]).not.toHaveProperty('previousPartId');

  clock.mockReturnValue(touch ? 220 : 520);
  const next = f.tap(f.full.board, point, { touch, pointerId: touch ? 2 : 1, deferClick: touch, clickDetail: touch ? 1 : 2 });
  if (touch) {
    expect(f.onSelect).toHaveBeenCalledOnce();
    next(false, { pointerType: 'mouse', pointerId: 9 });
  }
  expect(f.onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'board', previousPartId: 'board', touch }));
  expect(f.onSelect).toHaveBeenCalledTimes(2);

  clock.mockReturnValue(touch ? 300 : 600);
  f.tap(f.full.board, point, { touch, pointerId: touch ? 3 : 1, clickDetail: touch ? 1 : 3 });
  expect(f.onSelect.mock.lastCall?.[0]).not.toHaveProperty('previousPartId');
});

it('два близких щелчка остаются одиночными при отсутствии нативной пары', async () => {
  const f = fixture(true, 390);
  await f.attach();
  f.viewer.setOptions({ ...initial, hidden: new Set(['front']) });
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
  f.onSelect.mockReturnValue(true);
  const point: Vec3 = [0, -.25, -.02];
  f.tap(f.full.board, point);
  clock.mockReturnValue(220);
  f.tap(f.full.board, point);
  expect(f.onSelect).toHaveBeenCalledTimes(2);
  expect(f.onSelect.mock.lastCall?.[0]).not.toHaveProperty('previousPartId');
});

it.each(['пауза', 'перетаскивание', 'щипок', 'другая точка'] as const)('разрывает пару касаний в сценарии «%s»', async changed => {
  const f = fixture(true, 390);
  await f.attach();
  f.viewer.setOptions({ ...initial, hidden: new Set(['front']) });
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
  f.onSelect.mockReturnValue(true);
  const point: Vec3 = [0, -.25, -.02];
  f.tap(f.full.board, point, { touch: true });
  clock.mockReturnValue(changed === 'пауза' ? 1350 : 160);
  if (changed === 'перетаскивание' || changed === 'щипок') {
    f.tap(f.full.board, point, { touch: true, drag: changed === 'перетаскивание', multiTouch: changed === 'щипок' });
    expect(f.onSelect).toHaveBeenCalledOnce();
    clock.mockReturnValue(220);
  }
  f.tap(f.full.board, changed === 'другая точка' ? [.25, -.25, -.02] : point, { touch: true });
  expect(f.onSelect).toHaveBeenCalledTimes(2);
  expect(f.onSelect.mock.lastCall?.[0]).not.toHaveProperty('previousPartId');
});

it('выбирает для площади панель за исключённым объектом и восстанавливает обычный выбор', async () => {
  const f = fixture(true, 390);
  await f.attach();
  f.viewer.setView('front');
  f.tap(f.full.front, [0, .1, -.02], { touch: true });
  expect(f.onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'front' }));

  f.viewer.setPickFilter(new Set(['board']));
  f.tap(f.full.front, [0, .1, -.02], { touch: true });
  expect(f.onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'board' }));

  f.viewer.setPickFilter(undefined);
  f.tap(f.full.front, [0, .1, -.02], { touch: true });
  expect(f.onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'front' }));
});

it('перетаскивание очищает отложенный выбор, следующий тап принимает обычный MouseEvent', async () => {
  const f = fixture(true, 390);
  await f.attach();
  f.viewer.setOptions({ ...initial, hidden: new Set(['front']) });
  const discarded = f.tap(f.full.board, [0, -.25, -.02], { touch: true, deferClick: true });
  f.tap(f.full.board, [0, -.25, -.02], { touch: true, drag: true });
  expect(discarded().defaultPrevented).toBe(false);
  expect(f.onSelect).not.toHaveBeenCalled();
  const accepted = f.tap(f.full.board, [0, -.25, -.02], { touch: true, deferClick: true });
  expect(accepted(true).defaultPrevented).toBe(true);
  expect(f.onSelect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'board', touch: true }));
});

it('показывает отдельный контур, выбирает его и различает вершину и ребро', async () => {
  const wire = new T.LineSegments(new T.BufferGeometry()
    .setAttribute('position', new T.Float32BufferAttribute([-.1, 0, 0, .1, 0, 0], 3)).setIndex([1, 0]),
  new T.LineBasicMaterial({ color: '#31554a' }));
  wire.userData.partId = 'reference';
  const source: Scene = { ...scene, panels: [], motions: undefined, authoredDimensions: undefined,
    groups: [{ id: 'group', name: 'Эскиз', moduleId: 'module' }],
    previewParts: [{ id: 'reference', name: 'Опорный отрезок', moduleId: 'module', groupId: 'group', materialId: 'stock',
      primitive: 'lines', role: 'component', appearanceEditable: false, min: [-100, 0, 0], max: [100, 0, 0] }],
  };
  const f = fixture(true, 390, source, undefined, wire);
  await f.attach();
  const original = wire.material;
  f.viewer.setMarkedParts(new Set(['reference']));
  expect(wire.material).not.toBe(original);
  f.viewer.setSelected('reference');
  f.viewer.setMarkedParts(new Set());
  expect(wire.material).not.toBe(original);
  f.viewer.setSelected(undefined);
  expect(wire.material).toBe(original);
  f.tap(wire, [0, 0, 0]);
  expect(f.onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'reference' }));

  const onPick = vi.fn<(point: ViewerMeasurementPoint) => void>();
  f.viewer.setMeasurementOptions({ enabled: true, showAuthored: false, points: [], onPick });
  f.tap(wire, [.099, 0, 0], { touch: true });
  f.tap(wire, [0, .0005, 0]);
  expect(onPick.mock.calls.map(([point]) => point.snap)).toEqual(['vertex', 'edge']);
  expect(onPick.mock.calls[0][0].point[0]).toBeCloseTo(100, 4);
  expect(onPick.mock.calls[1][0].point[1]).toBeCloseTo(0, 4);

  f.tap(wire, [0, .04, 0]);
  expect(onPick).toHaveBeenCalledTimes(2);
  f.viewer.setOptions({ ...initial, hiddenGroups: new Set(['group']) });
  expect(wire.visible).toBe(false);
  f.tap(wire, [0, 0, 0]);
  expect(onPick).toHaveBeenCalledTimes(2);
});

it('выбирает и измеряет наклонный перспективный отрезок по экранной близости', async () => {
  const line = new T.LineSegments(new T.BufferGeometry()
    .setAttribute('position', new T.Float32BufferAttribute([.01, 0, -1, .02, 0, -10], 3)).setIndex([1, 0]),
  new T.LineBasicMaterial());
  line.userData.partId = 'reference';
  const source: Scene = { ...scene, panels: [], motions: undefined, authoredDimensions: undefined,
    previewParts: [{ id: 'reference', name: 'Отрезок', moduleId: 'module', materialId: 'stock',
      primitive: 'lines', role: 'component', appearanceEditable: false, min: [10, 0, -10_000], max: [20, 0, -1_000] }],
  };
  const f = fixture(true, 800, source, undefined, line, 800);
  await f.attach();
  expect(f.viewer.setReviewCamera({ projection: 'perspective', position: [0, 0, 0], target: [0, 0, -1],
    up: [0, 1, 0], zoom: 1 }, 'reference')).toBe('bookmark');

  f.tap(line, [0, 0, -1], { touch: true });
  expect(f.onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'reference', touch: true }));
  f.tap(line, [-.02, 0, -1]);
  expect(f.onSelect).toHaveBeenLastCalledWith(undefined);

  const onPick = vi.fn<(point: ViewerMeasurementPoint) => void>();
  f.viewer.setMeasurementOptions({ enabled: true, showAuthored: false, points: [], onPick });
  f.tap(line, [0, 0, -1]);
  expect(onPick).toHaveBeenCalledOnce();
  const hit = onPick.mock.lastCall![0];
  expect(hit.snap).toBe('vertex');
  expect(hit.point[0]).toBeCloseTo(20, 4);
  expect(hit.point[2]).toBeCloseTo(-10_000, 4);
});

it('применяет местное сечение к самостоятельному отрезку и его привязкам', async () => {
  const original = new T.LineBasicMaterial();
  const line = new T.LineSegments(new T.BufferGeometry()
    .setAttribute('position', new T.Float32BufferAttribute([-.1, 0, 0, .1, 0, 0], 3)), original);
  line.userData.partId = 'reference';
  const source: Scene = { ...scene, panels: [],
    groups: [{ id: 'group', name: 'Эскиз', moduleId: 'module' }],
    groupSectionPlanes: [{ ...sideCut, groupId: 'group' }],
    previewParts: [{ id: 'reference', name: 'Отрезок', moduleId: 'module', groupId: 'group', materialId: 'stock',
      primitive: 'lines', role: 'component', appearanceEditable: false, min: [-100, 0, 0], max: [100, 0, 0] }],
  };
  const f = fixture(true, 390, source, undefined, line);
  await f.attach();
  expect(line.material.clippingPlanes).toHaveLength(1);
  expect(original.clippingPlanes).toBeNull();
  f.tap(line, [-.08, 0, 0]);
  expect(f.onSelect).toHaveBeenLastCalledWith(undefined);
  f.tap(line, [.08, 0, 0]);
  expect(f.onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'reference' }));
  const onPick = vi.fn<(point: ViewerMeasurementPoint) => void>();
  f.viewer.setMeasurementOptions({ enabled: true, showAuthored: false, points: [], onPick });
  f.tap(line, [-.08, 0, 0]);
  expect(onPick).not.toHaveBeenCalled();
  f.tap(line, [.08, 0, 0]);
  expect(onPick).toHaveBeenCalledOnce();
  expect(onPick.mock.lastCall![0].point[0]).toBeGreaterThan(0);
});

it('привязывает к вершине и настоящему ребру. Диагональ плоских треугольников остаётся поверхностью', async () => {
  const f = fixture();
  const points: ViewerMeasurementPoint[] = [];
  const onPick = vi.fn((point: ViewerMeasurementPoint) => { points.push(point); });
  f.viewer.setMeasurementOptions({ enabled: true, showAuthored: false, points: [], onPick });
  f.tap(f.preview.board, [0, 0, -.02]);
  expect(onPick).not.toHaveBeenCalled();
  expect(f.onSelect).not.toHaveBeenCalled();

  await f.attach();
  f.viewer.setOptions({ ...initial, hidden: new Set(['front']) });
  f.tap(f.full.board, [-.497, -.497, -.02]);
  f.tap(f.full.board, [-.2, -.497, -.02], { touch: true });
  f.tap(f.full.board, [0, 0, -.02]);
  expect(points.map(point => [point.partId, point.snap])).toEqual([['board', 'vertex'], ['board', 'edge'], ['board', 'surface']]);
  const expected: Vec3[] = [[-500, -500, -20], [-200, -500, -20], [0, 0, -20]];
  points.forEach(({ point }, index) => {
    expect(new T.Vector3(...point).distanceTo(new T.Vector3(...expected[index]))).toBeLessThan(.001);
  });

  f.viewer.setMeasurementOptions({ enabled: true, showAuthored: false, points: points.slice(0, 2), onPick });
  expect(f.paint.fillText.mock.calls.some(([label]) => label === '300 мм')).toBe(true);
  f.paint.fillText.mockClear();
  f.viewer.setView('iso');
  expect(f.paint.fillText.mock.calls.some(([label]) => label === '300 мм')).toBe(true);
  expect(f.onSelect).not.toHaveBeenCalled();
});

it('пропускает невидимые меши и жесты вращения, а в обычном режиме сохраняет выбор', async () => {
  const f = fixture();
  await f.attach();
  f.tap(f.full.board, [0, 0, -.02]);
  expect(f.onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'front' }));
  const onPick = vi.fn<(point: ViewerMeasurementPoint) => void>();
  f.viewer.setMeasurementOptions({ enabled: true, showAuthored: false, points: [], onPick });
  f.tap(f.full.board, [0, 0, -.02], { drag: true });
  expect(onPick).not.toHaveBeenCalled();
  f.full.frontGroup.visible = false;
  f.tap(f.full.board, [0, 0, -.02]);
  expect(onPick).toHaveBeenLastCalledWith(expect.objectContaining({ partId: 'board' }));
  f.viewer.setOptions({ ...initial, hidden: new Set(['board', 'front']) });
  f.tap(f.full.board, [0, 0, -.02]);
  expect(onPick).toHaveBeenCalledOnce();
});

it('после ошибки GLB рисует авторские размеры и блокирует измерение упрощённой геометрии', async () => {
  const f = fixture();
  const onPick = vi.fn<(point: ViewerMeasurementPoint) => void>();
  f.viewer.setOptions({ ...initial, hidden: new Set(['front']) });
  f.viewer.setMeasurementOptions({ enabled: true, showAuthored: true, points: [], onPick });
  f.tap(f.preview.board, [0, 0, -.02]);
  expect(onPick).not.toHaveBeenCalled();

  await f.rejectGlb();
  f.paint.fillText.mockClear();
  f.viewer.setView('front');
  expect(f.paint.fillText.mock.calls.some(([label]) => label === 'Размер автора')).toBe(true);
  f.tap(f.preview.board, [0, 0, -.02]);
  expect(onPick).not.toHaveBeenCalled();
});

it('рисует авторскую подпись по отдельному переключателю и блокирует выбор во время движения', async () => {
  const f = fixture(false);
  await f.attach();
  expect(f.paint.fillText.mock.calls.every(([label]) => label !== 'Размер автора')).toBe(true);
  const onPick = vi.fn();
  f.viewer.setMeasurementOptions({ enabled: true, showAuthored: true, points: [], onPick });
  expect(f.paint.fillText.mock.calls.some(([label]) => label === 'Размер автора')).toBe(true);
  vi.spyOn(performance, 'now').mockReturnValue(1_000);
  f.viewer.setOptions({ ...initial, hidden: new Set(['front']), motionTargets: new Map([['slide', 1]]) });
  f.tap(f.full.board, [0, 0, -.02]);
  expect(onPick).not.toHaveBeenCalled();
  f.frames.tick(1_320);
  f.tap(f.full.board, [0, 0, -.02]);
  expect(onPick).toHaveBeenCalledOnce();
  expect(onPick.mock.lastCall?.[0].point[2]).toBeCloseTo(100, 4);
});

it('удерживает авторскую подпись на мобильном холсте, если выносные линии пересекают его', async () => {
  const authored = scene.authoredDimensions![0];
  const f = fixture(true, 390, { ...scene, authoredDimensions: [{ ...authored,
    lineStart: [-280, 1_300, -20], lineEnd: [280, 1_300, -20], labelPosition: [0, 2_000, -20],
  }] });
  await f.attach();
  f.viewer.setMeasurementOptions({ enabled: false, showAuthored: true, points: [] });
  const label = f.paint.fillText.mock.calls.find(([text]) => text === 'Размер автора');
  expect(label?.[1]).toBeCloseTo(195);
  expect(label?.[2]).toBe(11);
  f.paint.fillText.mockClear();
  f.viewer.setMeasurementOptions({ enabled: false, showAuthored: false, points: [] });
  expect(f.paint.fillText.mock.calls.some(([text]) => text === 'Размер автора')).toBe(false);
});

it('отводит перекрытую подпись на экране 320 px и связывает её с размерной линией', async () => {
  const controls = [
    { left: 38, top: 61, right: 246, bottom: 93, width: 208, height: 32 },
    { left: 251, top: 61, right: 346, bottom: 93, width: 95, height: 32 },
  ];
  const authored = scene.authoredDimensions![0];
  const f = fixture(true, 320, { ...scene, authoredDimensions: [authored, { ...authored, id: 'upper-right',
    label: undefined, labelPosition: [1_000, 1_300, -20], valueMm: 1_000,
  }] }, controls);
  await f.attach();
  f.paint.lineTo.mockClear();
  f.viewer.setMeasurementOptions({ enabled: false, showAuthored: true, points: [] });

  const relocated = f.paint.fillText.mock.calls.find(([text]) => /1\s000 мм/u.test(text));
  expect(relocated?.[2]).toBe(51);
  expect(f.paint.lineTo).toHaveBeenCalledWith(relocated?.[1], relocated?.[2]);

  const camera = hooks.render.mock.lastCall![0];
  const original = new T.Vector3(0, .3, .02).project(camera);
  const untouched = f.paint.fillText.mock.calls.find(([text]) => text === 'Размер автора');
  expect(untouched?.[1]).toBeCloseTo((original.x + 1) * 160);
  expect(untouched?.[2]).toBeCloseTo((1 - original.y) * 240);
});

it('удерживает подпись радиуса над подсказкой управления внизу экрана', async () => {
  const [dimension] = scene.authoredDimensions!;
  const styles = [{ left: 120, top: 487, right: 349, bottom: 524, width: 229, height: 37, selector: '.viewport-help' }];
  const f = fixture(true, 320, { ...scene, authoredDimensions: [{ ...dimension, kind: 'radius', valueMm: 500,
    label: undefined, labelPosition: [2_000, -2_000, -20] }] }, styles);
  await f.attach();
  f.viewer.setMeasurementOptions({ enabled: false, showAuthored: true, points: [] });
  const label = f.paint.fillText.mock.calls.find(([text]) => text === 'R 500 мм');
  expect(label?.[2]).toBe(421);
});

it('резервирует фиксированную габаритную подпись для авторского оверлея', async () => {
  const width = 390;
  const authored = { ...scene.authoredDimensions![0] };
  const f = fixture(true, width, { ...scene, authoredDimensions: [authored] });
  await f.attach();
  f.paint.fillText.mockClear();
  f.viewer.setOptions({ ...initial, dimensions: true });
  const overall = f.paint.fillText.mock.calls.find(([text, x]) => /1\s000 мм/u.test(text) && Math.abs(x - width / 2) < 1);
  expect(overall).toBeDefined();
  const [text, x, y] = overall!;
  const camera = hooks.render.mock.lastCall![0];
  const anchor = new T.Vector3((x / width) * 2 - 1, 1 - ((y - .5) / 480) * 2, 0).unproject(camera);
  authored.labelPosition = [anchor.x * 1000, anchor.y * 1000, -20];

  f.paint.fillText.mockClear();
  f.viewer.setMeasurementOptions({ enabled: false, showAuthored: true, points: [] });
  const authorText = f.paint.fillText.mock.calls.find(([value]) => value === authored.label);
  expect(authorText).toBeDefined();
  expect(f.paint.fillText.mock.calls).toContainEqual(overall);
  const [label, ax, ay] = authorText!;
  const horizontalClearance = (text.length + label.length) * 2.5 + 10;
  expect(Math.abs(x - ax) >= horizontalClearance || Math.abs(y - .5 - ay) >= 17).toBe(true);
});

it('выносит габаритную подпись из области подсказки, сохраняя размерную линию на 320 px', async () => {
  const width = 320;
  const controls: TestRect[] = [];
  const f = fixture(true, width, scene, controls);
  await f.attach();
  f.paint.fillText.mockClear();
  f.paint.lineTo.mockClear();
  f.viewer.setOptions({ ...initial, dimensions: true });
  const original = f.paint.fillText.mock.calls.find(([text, x]) => /1\s000 мм/u.test(text) && Math.abs(x - width / 2) < 1);
  expect(original).toBeDefined();
  const [text, x, y] = original!;
  const lines = [...f.paint.lineTo.mock.calls];
  const box = { left: x + 4, top: y - 10.5, right: width - 4, bottom: y + 9.5 };
  controls.push({
    selector: '.viewport-help', left: box.left + 32, top: box.top + 54, right: box.right + 32, bottom: box.bottom + 54,
    width: box.right - box.left, height: box.bottom - box.top,
  });

  f.paint.fillText.mockClear();
  f.paint.lineTo.mockClear();
  f.viewer.setMeasurementOptions({ enabled: false, showAuthored: false, points: [] });
  const placed = f.paint.fillText.mock.calls.filter(([value]) => value === text)
    .sort((a, b) => Math.hypot(a[1] - x, a[2] - y) - Math.hypot(b[1] - x, b[2] - y))[0];
  expect(placed).toBeDefined();
  const [, px, py] = placed!;
  const half = text.length * 2.5 + 5;
  expect(px - half >= box.right || px + half <= box.left || py - 8.5 >= box.bottom || py + 7.5 <= box.top).toBe(true);
  expect(f.paint.lineTo.mock.calls).toEqual(expect.arrayContaining(lines));
  expect(f.paint.lineTo).toHaveBeenCalledWith(px, py - .5);
  expect(Math.hypot(px - x, py - y)).toBeLessThan(48);
});
