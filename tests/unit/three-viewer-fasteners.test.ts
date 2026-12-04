import * as T from 'three';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { afterEach, expect, it, vi } from 'vitest';
import { sceneParts } from '../../apps/web/src/geometry.js';
import { fastenerPartIds } from '../../apps/web/src/part-tree.js';
import { createViewer } from '../../apps/web/src/three-viewer.js';
import type { DisplayOptions, ViewerState } from '../../apps/web/src/three-viewer.js';
import type { Panel, PreviewPart, Scene, Solid } from '../../apps/web/src/types.js';

const hooks = vi.hoisted(() => ({
  load: vi.fn(),
  preview: vi.fn(),
  loadTexture: vi.fn(),
  animate: vi.fn<(frame: ((time: number) => void) | null) => void>(),
}));

vi.mock('three', async importOriginal => {
  const actual = await importOriginal<typeof T>();
  class Renderer {
    domElement = Object.assign(new EventTarget(), { style: {}, setAttribute() {}, remove() {} });
    setAnimationLoop = hooks.animate;
    setPixelRatio() {}
    getPixelRatio() { return 1; }
    setClearColor() {}
    setSize() {}
    render() {}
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
    update() { return false; }
    dispose() {}
  }
  return { OrbitControls: Controls };
});

vi.mock('../../apps/web/src/three-assets', async importOriginal => ({
  ...await importOriginal<typeof import('../../apps/web/src/three-assets.js')>(), loadLocalGlb: hooks.load,
  loadReviewTexture: hooks.loadTexture,
}));

vi.mock('../../apps/web/src/scene-preview', async importOriginal => ({
  ...await importOriginal<typeof import('../../apps/web/src/scene-preview.js')>(), createScenePreview: hooks.preview,
}));

const initial: DisplayOptions = {
  groups: { board: true, front: true, back: true, component: true }, hidden: new Set(), hiddenGroups: new Set(),
  dimensions: false, dark: false, panelStyle: 'color', motionTargets: new Map(),
};

const createPart = (id: string, groupId?: string): PreviewPart => ({
  id, moduleId: 'module', groupId, name: id, materialId: 'stock', min: [0, 0, 0], max: [10, 10, 10],
  role: 'component', appearanceEditable: false,
});

const scene: Scene = {
  name: 'Пробный проект', units: 'mm', modules: [{ id: 'module', name: 'Проект' }], materials: [], panels: [],
  previewParts: [createPart('one', 'subgroup'), createPart('two')], groups: [
    { id: 'group', name: 'Группа', moduleId: 'module' },
    { id: 'subgroup', parentId: 'group', name: 'Подгруппа', moduleId: 'module' },
  ],
};

let active: ReturnType<typeof createViewer> | undefined;

afterEach(() => {
  active?.close();
  active = undefined;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function fixture(firstGeometry?: T.BufferGeometry, viewerScene = scene, ids = ['one', 'one', 'two', 'unlisted']) {
  const window = Object.assign(new EventTarget(), { devicePixelRatio: 1, matchMedia: () => ({ matches: true }) });
  vi.stubGlobal('window', window);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const host = Object.assign(new EventTarget(), { clientWidth: 520, clientHeight: 420, append() {} });
  const overlay = { getContext: () => null };
  const onState = vi.fn<(state: ViewerState) => void>();
  let resolve!: (value: unknown) => void;
  hooks.load.mockReturnValue(new Promise(res => { resolve = res; }));
  const viewer = createViewer(host as unknown as HTMLDivElement, overlay as unknown as HTMLCanvasElement,
    viewerScene, '/fixture.glb', [], initial, () => undefined, () => undefined, onState);
  active = viewer;

  const group = new T.Group();
  const meshes = ids.map((id, index) => {
    const material = new T.MeshStandardMaterial({ map: new T.Texture() });
    const geometry = index === 0 && firstGeometry ? firstGeometry : new T.BoxGeometry(.01, .01, .01);
    const mesh = new T.Mesh(geometry, material);
    mesh.userData.partId = id;
    group.add(mesh);
    return { mesh, material };
  });
  async function attach(parser?: Pick<GLTF['parser'], 'json' | 'getDependency'>) {
    const associations = new Map(meshes.map(({ mesh }) => [mesh, { primitives: 0 }]));
    resolve({ scene: group, parser: { associations, ...parser } });
    await vi.waitFor(() => expect(onState).toHaveBeenLastCalledWith({ phase: 'ready', parts: sceneParts(viewerScene).length }));
    const frame = hooks.animate.mock.lastCall?.[0];
    expect(frame).toBeTypeOf('function');
    for (let i = 0; i < meshes.length; i++) frame?.(performance.now());
  }
  return { viewer, meshes, group, attach, close() { viewer.close(); active = undefined; } };
}

function edges(mesh: T.Mesh) {
  const line = mesh.children.find((child): child is T.LineSegments<T.EdgesGeometry, T.LineBasicMaterial> =>
    child instanceof T.LineSegments);
  if (!line) throw new Error('В загруженной детали нет контура.');
  return line;
}

const constructorPanel = (id: string, role = 'side'): Panel => ({
  ...createPart(id), role, plane: 'xy', holes: [], edges: [],
});

it('в рентгене показывает крепёж и выбор чётко, сохраняет видимость и возвращает материалы', async () => {
  const catalogue: PreviewPart = { ...createPart('one'), source: 'b3d', role: 'fastener' };
  const legacy: Solid = { ...createPart('legacy'), role: 'hardware_proxy',
    frame: { origin: [0, 0, 0], rotation: [0, 0, 0, 1] }, geometry: { kind: 'extrusion', height: 10, contours: [] } };
  const mixed: Scene = { ...scene, previewParts: [catalogue, createPart('two', 'subgroup')],
    solids: [legacy], panels: [constructorPanel('panel'), constructorPanel('fitting', 'hardware')] };
  const f = fixture(undefined, mixed, ['one', 'two', 'two', 'legacy', 'panel', 'fitting']);
  const [hardware, skp, skpSecondPrimitive, old, panel, fitting] = f.meshes;
  skpSecondPrimitive.mesh.material = skp.material;
  f.viewer.setFastenerHighlight(['one']);
  await f.attach();
  const highlightedEdge = edges(hardware.mesh).material;
  const xray = { ...initial, panelStyle: 'xray' as const };
  f.viewer.setOptions(xray);
  const ghost = skp.mesh.material;
  expect(skpSecondPrimitive.mesh.material).toBe(ghost);
  for (const { mesh, material } of [skp, panel]) {
    expect(mesh.material).not.toBe(material);
    expect(mesh.material.transparent).toBe(true);
    expect(mesh.material.opacity).toBeGreaterThan(0);
    expect(mesh.material.opacity).toBeLessThan(material.opacity);
    expect(mesh.material.depthWrite).toBe(false);
    expect(mesh.material.map).toBe(material.map);
  }
  for (const { mesh, material } of [hardware, old, fitting]) expect(mesh.material).toBe(material);
  expect(edges(hardware.mesh).material).toBe(highlightedEdge);

  f.viewer.setOptions({ ...xray, selected: 'two', hidden: new Set(['panel']) });
  expect(skp.mesh.material.opacity).toBe(1);
  expect(skp.mesh.material.transparent).toBe(false);
  expect(panel.mesh.visible).toBe(false);
  f.viewer.setOptions({ ...xray, hiddenGroups: new Set(['group']) });
  expect(skp.mesh.visible).toBe(false);
  expect(edges(skp.mesh).visible).toBe(false);
  f.viewer.setOptions(xray);
  expect(skp.mesh.visible).toBe(true);
  expect(skp.mesh.material).toBe(ghost);

  const releaseGhost = vi.spyOn(ghost, 'dispose');
  const releaseMap = vi.spyOn(skp.material.map!, 'dispose');
  f.viewer.setOptions(initial);
  expect(skp.mesh.material).toBe(skp.material);
  expect(panel.mesh.material).toBe(panel.material);
  expect(skp.material.transparent).toBe(false);
  expect(skp.material.depthWrite).toBe(true);
  expect(releaseGhost).toHaveBeenCalledOnce();
  expect(releaseMap).not.toHaveBeenCalled();
});

it('сохраняет шейдер проекции декора в рентгене и освобождает копию при смене декора', async () => {
  const appearance: Scene = { ...scene, previewParts: [{ ...createPart('one'), appearanceEditable: true }],
    materials: [{ id: 'stock', name: 'Плита', kind: 'board', thickness: 18, color: '#667788', unit: 'м²' }] };
  const texture = new T.Texture();
  hooks.loadTexture.mockResolvedValueOnce(texture);
  const releaseTexture = vi.spyOn(texture, 'dispose');
  const f = fixture(undefined, appearance, ['one']);
  const [part] = f.meshes;
  await f.attach();
  const source = { url: '/appearance.png', scaleMm: 300, scaleMmY: 450, rotationDeg: 90 };
  f.viewer.setReviewAppearance(new Map([['one', source]]));
  await vi.waitFor(() => expect(part.mesh.material.map).toBe(texture));
  const paint = part.mesh.material;
  const xray = { ...initial, panelStyle: 'xray' as const };
  f.viewer.setOptions(xray);
  const ghost = part.mesh.material;
  expect(ghost).not.toBe(paint);
  expect(ghost.map).toBe(texture);
  expect(ghost.onBeforeCompile).toBe(paint.onBeforeCompile);
  expect(ghost.customProgramCacheKey()).toBe('pero-review-panel-uv');
  const releaseGhost = vi.spyOn(ghost, 'dispose');
  f.viewer.setReviewAppearance(new Map([['one', { ...source, rotationDeg: 180 }]]));
  expect(part.mesh.material).not.toBe(ghost);
  expect(part.mesh.material.map).toBe(texture);
  expect(part.mesh.material.transparent).toBe(true);
  expect(releaseGhost).toHaveBeenCalledOnce();
  f.viewer.setOptions(initial);
  expect(part.mesh.material.map).toBe(texture);
  expect(part.mesh.material.transparent).toBe(false);
  expect(releaseTexture).not.toHaveBeenCalled();
});

it('освобождает материалы рентгена при установке GLB и закрытии просмотра', async () => {
  const previewPaint = new T.MeshStandardMaterial({ map: new T.Texture() });
  const previewMesh = new T.Mesh(new T.BoxGeometry(.01, .01, .01), previewPaint);
  previewMesh.userData.partId = 'one';
  hooks.preview.mockReturnValueOnce(new T.Group().add(previewMesh));
  const f = fixture(undefined, { ...scene, panels: [constructorPanel('one')], previewParts: undefined }, ['one']);
  f.viewer.setOptions({ ...initial, panelStyle: 'xray' });
  const previewGhost = previewMesh.material;
  expect(previewGhost).not.toBe(previewPaint);
  const releasePreview = vi.spyOn(previewGhost, 'dispose');
  const releasePreviewMap = vi.spyOn(previewPaint.map!, 'dispose');

  await f.attach();
  expect(previewMesh.material).toBe(previewPaint);
  expect(releasePreview).toHaveBeenCalledOnce();
  expect(releasePreviewMap).toHaveBeenCalledOnce();
  const [{ material, mesh }] = f.meshes;
  expect(mesh.material).not.toBe(material);
  expect(mesh.material.map).toBe(material.map);
  const releaseModelGhost = vi.spyOn(mesh.material, 'dispose');
  const releaseModelMap = vi.spyOn(material.map!, 'dispose');
  expect(releaseModelMap).not.toHaveBeenCalled();
  f.close();
  expect(releaseModelGhost).toHaveBeenCalledOnce();
  expect(releaseModelMap).toHaveBeenCalledOnce();
});

it('подсвечивает каталоговый preview-крепёж и старое тело крепежа по общим ролям', async () => {
  const catalogue: PreviewPart = { ...createPart('one', 'subgroup'), source: 'b3d', role: 'fastener' };
  const legacy: Solid = { ...createPart('legacy'), role: 'hardware_proxy',
    frame: { origin: [0, 0, 0], rotation: [0, 0, 0, 1] }, geometry: { kind: 'extrusion', height: 10, contours: [] } };
  const mixed: Scene = { ...scene, previewParts: [catalogue, createPart('two')], solids: [legacy] };
  const f = fixture(undefined, mixed, ['one', 'two', 'legacy', 'unlisted']);
  const [hardware, ordinary, old] = f.meshes.map(item => item.mesh);
  hardware.userData.peroNativeEdges = 0;
  const native = new T.Float32BufferAttribute([0, 0, 0, .01, 0, 0], 3);
  const dependency = vi.fn().mockResolvedValue(native);
  const highlights = fastenerPartIds(sceneParts(mixed));
  expect(new Set(highlights)).toEqual(new Set(['one', 'legacy']));
  f.viewer.setFastenerHighlight(highlights);
  await f.attach({ getDependency: dependency, json: {
    accessors: [{ bufferView: 0, componentType: 5126, count: 2, type: 'VEC3' }],
    bufferViews: [{ buffer: 0, byteLength: 24 }], buffers: [{ byteLength: 24 }],
  } });

  const catalogueLine = edges(hardware);
  const legacyLine = edges(old);
  const normal = edges(ordinary).material;
  const highlight = catalogueLine.material;
  expect(catalogueLine.geometry.getAttribute('position')).toBe(native);
  expect(legacyLine.material).toBe(highlight);
  expect(highlight).not.toBe(normal);

  f.viewer.setOptions({ ...initial, selected: catalogue.id });
  expect(catalogueLine.material).not.toBe(highlight);
  expect(catalogueLine.material).not.toBe(normal);
  expect(legacyLine.material).toBe(highlight);
  f.viewer.setOptions({ ...initial, hiddenGroups: new Set(['subgroup']) });
  expect(catalogueLine.visible).toBe(false);
  expect(legacyLine.visible).toBe(true);
  f.viewer.setOptions(initial);
  f.viewer.setFastenerHighlight([]);
  expect(catalogueLine.material).toBe(normal);
  expect(legacyLine.material).toBe(normal);
  expect(hardware.material).toBe(f.meshes[0].material);
});

it('показывает один нативный контур у общего узла и сохраняет технический режим примитивов', async () => {
  const f = fixture();
  const [first, second, empty] = f.meshes.map(item => item.mesh);
  const anchor = new T.Group();
  anchor.position.set(.03, 0, 0);
  anchor.userData = { partId: 'one', peroNativeEdges: 0 };
  delete first.userData.partId;
  delete second.userData.partId;
  anchor.add(first, second);
  f.group.add(anchor);
  empty.userData.peroNativeEdges = null;

  const native = new T.Float32BufferAttribute([0, 0, 0, .01, 0, 0], 3);
  const dependency = vi.fn().mockResolvedValue(native);
  await f.attach({ getDependency: dependency, json: {
    accessors: [{ bufferView: 0, componentType: 5126, count: 2, type: 'VEC3' }],
    bufferViews: [{ buffer: 0, byteLength: 24 }], buffers: [{ byteLength: 24 }],
  } });

  expect(dependency).toHaveBeenCalledExactlyOnceWith('accessor', 0);
  const lines = anchor.children.filter((child): child is T.LineSegments<T.BufferGeometry, T.LineBasicMaterial> => child instanceof T.LineSegments);
  expect(lines).toHaveLength(1);
  expect(lines[0].geometry.getAttribute('position')).toBe(native);
  expect(lines[0].getWorldPosition(new T.Vector3()).x).toBeCloseTo(.03);
  expect([first, second, empty].every(mesh => !mesh.children.some(child => child instanceof T.LineSegments))).toBe(true);

  f.viewer.setOptions({ ...initial, panelStyle: 'wire' });
  expect(first.material.visible).toBe(false);
  expect(second.material.visible).toBe(false);
  expect(empty.material.visible).toBe(true);
  const wirePaint = lines[0].material;
  f.viewer.setOptions({ ...initial, panelStyle: 'wire', selected: 'one' });
  expect(lines[0].material).not.toBe(wirePaint);
  f.viewer.setOptions({ ...initial, hiddenGroups: new Set(['subgroup']) });
  expect(lines[0].visible).toBe(false);
  f.viewer.setOptions(initial);
  expect(lines[0].visible).toBe(true);

  const dispose = vi.spyOn(lines[0].geometry, 'dispose');
  f.close();
  expect(dispose).toHaveBeenCalledOnce();
});

it('показывает контур только у переданных деталей, включая позднюю загрузку всех примитивов GLB', async () => {
  const f = fixture();
  const [hardware, hardwareSecondPrimitive, ordinary, unrelated] = f.meshes;
  f.viewer.setFastenerHighlight(['one', 'one', 'group', 'unlisted']);
  await f.attach();

  const line = edges(hardware.mesh);
  const geometry = line.geometry;
  const highlight = line.material;
  const normal = edges(ordinary.mesh).material;
  expect(highlight.color.getHex()).not.toBe(normal.color.getHex());
  expect(edges(hardwareSecondPrimitive.mesh).material).toBe(highlight);
  expect(unrelated.mesh.children).toHaveLength(0);
  for (const { mesh, material } of f.meshes) expect(mesh.material).toBe(material);

  const selectedStyle = { ...initial, selected: 'one' };
  f.viewer.setOptions(selectedStyle);
  const selected = line.material;
  expect(selected).not.toBe(highlight);
  expect(selected).not.toBe(normal);

  f.viewer.setOptions({ ...initial, hiddenGroups: new Set(['group']) });
  expect(hardware.mesh.visible).toBe(false);
  expect(line.material).toBe(normal);
  f.viewer.setOptions({ ...initial, hidden: new Set(['one']) });
  expect(hardware.mesh.visible).toBe(false);
  expect(line.material).toBe(normal);
  f.viewer.setOptions({ ...initial, groups: { ...initial.groups, component: false } });
  expect(hardware.mesh.visible).toBe(false);
  expect(line.material).toBe(normal);

  f.viewer.setOptions({ ...initial, panelStyle: 'wire' });
  expect(hardware.mesh.visible).toBe(true);
  expect(line.material).toBe(highlight);
  expect(edges(ordinary.mesh).material).not.toBe(highlight);
  f.viewer.setOptions(initial);
  expect(hardware.mesh.material).toBe(hardware.material);

  const release = vi.fn();
  highlight.addEventListener('dispose', release);
  f.viewer.setFastenerHighlight([]);
  expect(line.material).toBe(normal);
  expect(line.geometry).toBe(geometry);
  expect(release).not.toHaveBeenCalled();
  f.viewer.setFastenerHighlight(['one']);
  expect(line.material).toBe(highlight);
  f.close();
  expect(release).toHaveBeenCalledOnce();
});

it('сброс до завершения загрузки не оставляет подсветку и не заменяет текстуру', async () => {
  const f = fixture();
  f.viewer.setFastenerHighlight(['one']);
  f.viewer.setFastenerHighlight([]);
  await f.attach();
  const [one, , two] = f.meshes;
  expect(edges(one.mesh).material).toBe(edges(two.mesh).material);
  expect(one.mesh.material).toBe(one.material);
  expect(two.mesh.material).toBe(two.material);
});

it('показывает крепёж без резких рёбер и удаляет дополнительный каркас при отключении', async () => {
  const surface = new T.SphereGeometry(.005, 32, 24);
  const f = fixture(surface);
  const [hardware, , ordinary] = f.meshes;
  await f.attach();
  expect(edges(hardware.mesh).geometry.getAttribute('position').count).toBe(0);
  const overlay = () => hardware.mesh.children.find((child): child is T.Mesh<T.BufferGeometry, T.MeshBasicMaterial> =>
    child instanceof T.Mesh);
  expect(overlay()).toBeUndefined();

  f.viewer.setFastenerHighlight(['one']);
  const wire = overlay();
  expect(wire?.geometry === surface).toBe(true);
  expect(wire?.material.wireframe).toBe(true);
  expect(hardware.mesh.material).toBe(hardware.material);
  expect(ordinary.mesh.children).toEqual([edges(ordinary.mesh)]);
  f.viewer.setOptions({ ...initial, hidden: new Set(['one']) });
  expect(overlay()).toBeUndefined();
  f.viewer.setOptions(initial);
  expect(overlay()?.material).toBe(wire?.material);
  f.viewer.setOptions({ ...initial, selected: 'one' });
  expect(overlay()).toBeUndefined();
  f.viewer.setOptions(initial);
  expect(overlay()).toBeDefined();

  f.viewer.setFastenerHighlight([]);
  expect(overlay()).toBeUndefined();
  expect(hardware.mesh.material).toBe(hardware.material);
  const releaseSurface = vi.fn(), releaseWire = vi.fn();
  surface.addEventListener('dispose', releaseSurface);
  wire?.material.addEventListener('dispose', releaseWire);
  f.viewer.setFastenerHighlight(['one']);
  f.close();
  expect(releaseSurface).toHaveBeenCalledOnce();
  expect(releaseWire).toHaveBeenCalledOnce();
});
