import { Box3, BufferGeometry, Float32BufferAttribute, Group, Mesh, MeshStandardMaterial, Texture, Vector3 } from 'three';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createArScopes, prepareArModel } from '../../apps/web/src/ar-model';
import type { ArContext } from '../../apps/web/src/ar-types';
import type { Panel, Scene } from '../../apps/web/src/types';
import { rectangle } from '../../packages/web-model/src/contours.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import { readGlbArtifact } from '../../packages/web-model/src/glb-artifact.js';
import type { Scene as WebScene } from '../../packages/web-model/src/spec.js';

const assets = vi.hoisted(() => ({ load: vi.fn(), texture: vi.fn() }));
vi.mock('../../apps/web/src/three-assets', async importOriginal => ({
  ...await importOriginal<typeof import('../../apps/web/src/three-assets')>(),
  loadLocalGlb: assets.load, loadReviewTexture: assets.texture,
}));

const origin = 'https://cad.example.test';
const glbUrl = '/api/web/cad/revision.glb';
const materials: WebScene['materials'] = [
  { id: 'm', name: 'Плита', color: '#b2a292', unit: 'м²', kind: 'board', thickness: 18 },
  { id: 'edge', name: 'Кромка', color: '#457895', unit: 'м', kind: 'edge', thickness: 1 },
];
function panel(id: string, moduleId = 'left', values: Partial<Panel> = {}): WebScene['panels'][number] {
  return {
    id, moduleId, name: id, min: [0, 0, 0], max: [800, 600, 18], materialId: 'm', role: 'loose',
    plane: 'xy', ...values, edges: [], holes: [],
  };
}
function scene(...panels: WebScene['panels']): WebScene {
  return {
    name: 'Изделие', units: 'mm', panels, materials, bounds: { min: [-1000, -1000, -1000], max: [9000, 9000, 9000] },
    modules: [{ id: 'left', name: 'Левый шкаф' }, { id: 'right', name: 'Правый шкаф' },
      { id: 'room-context', name: 'Помещение' }],
  };
}
function bytesOf(source: WebScene) {
  return Uint8Array.from(makeGlb(source)).buffer;
}
function contextOf(source: WebScene, bytes = bytesOf(source)): ArContext {
  return { scene: source as Scene, glbUrl, preloadedGlb: bytes };
}
function mockMesh(id: string, material = new MeshStandardMaterial({ color: '#b2a292' })) {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute([0, 0, 0, .4, 0, 0, 0, .2, 0], 3));
  geometry.setAttribute('normal', new Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
  geometry.setAttribute('uv', new Float32BufferAttribute([.1, .1, .1, .1, .1, .1], 2));
  const object = new Mesh(geometry, material);
  object.userData.partId = id;
  return object;
}
function fakeGlb(...meshes: Mesh[]) {
  const root = new Group();
  root.add(...meshes);
  return { scene: root, scenes: [root],
    parser: { associations: new Map(meshes.map(mesh => [mesh, { primitives: 0 }])) },
  } as unknown as GLTF;
}

function alteredGlb(glb: ArrayBuffer, change: (doc: ReturnType<typeof readGlbArtifact>['doc']) => void) {
  const bytes = Buffer.from(glb), asset = readGlbArtifact(bytes);
  change(asset.doc);
  const encoded = Buffer.from(JSON.stringify(asset.doc));
  const json = Buffer.alloc(Math.ceil(encoded.length / 4) * 4, 32);
  encoded.copy(json);
  const bin = bytes.subarray(asset.start - 8);
  const head = Buffer.from(bytes.subarray(0, 20));
  head.writeUInt32LE(head.length + json.length + bin.length, 8);
  head.writeUInt32LE(json.length, 12);
  return Uint8Array.from(Buffer.concat([head, json, bin])).buffer;
}

describe('реальная геометрия режима AR', () => {
  beforeEach(() => {
    assets.load.mockReset();
    assets.texture.mockReset();
    vi.stubGlobal('window', { location: new URL(origin + '/') });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('использует узлы по исходным идентификаторам и не повторяет одинаковый состав', () => {
    const source = scene(panel('left-base', 'left', { groupId: 'root' }),
      panel('left-inner', 'left', { groupId: 'deep' }), panel('right-base', 'right'), panel('wall', 'room-context'));
    source.groups = [
      { id: 'root', name: 'Левый шкаф', moduleId: 'left' },
      { id: 'inner', name: 'Полки', moduleId: 'left', parentId: 'root' },
      { id: 'deep', name: 'Тот же состав', moduleId: 'left', parentId: 'inner' },
      { id: 'empty', name: 'Пусто', moduleId: 'left' },
    ];
    expect(createArScopes(source as Scene)).toMatchObject([
      { id: 'product', partIds: ['left-base', 'left-inner', 'right-base'] },
      { id: 'module:left', partIds: ['left-base', 'left-inner'] },
      { id: 'module:right', partIds: ['right-base'] },
      { id: 'group:inner', partIds: ['left-inner'] },
    ]);
  });

  it('сохраняет мировой поворот и реальный размер модуля без стен', async () => {
    const source = scene(panel('wall', 'room-context', { min: [-9000, 0, 0], max: [9000, 2500, 180], role: 'room-wall' }));
    const detail = { kind: 'extrusion' as const, height: 100, contours: [rectangle(800, 400)] };
    source.solids = [
      { id: 'body', name: 'Тело', moduleId: 'left', materialId: 'm',
        min: [400, 225, -400], max: [500, 625, 400], geometry: detail,
        frame: { origin: [400, 225, 400], rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] } },
      { id: 'other', name: 'Тело', moduleId: 'right', materialId: 'm',
        min: [2000, 0, 0], max: [2800, 400, 100], geometry: detail,
        frame: { origin: [2000, 0, 0], rotation: [0, 0, 0, 1] } },
    ];
    const original = await vi.importActual<typeof import('../../apps/web/src/three-assets')>('../../apps/web/src/three-assets');
    assets.load.mockImplementation(original.loadLocalGlb);
    const context = contextOf(source);
    const [product, left] = createArScopes(context.scene);
    const module = await prepareArModel(context, left, new AbortController().signal);
    expect(module.sizeM[0]).toBeCloseTo(.1, 6);
    expect(module.sizeM[1]).toBeCloseTo(.4, 6);
    expect(module.sizeM[2]).toBeCloseTo(.8, 6);
    expect(module.group.scale.toArray()).toEqual([1, 1, 1]);
    const bounds = new Box3().setFromObject(module.group, true), center = bounds.getCenter(new Vector3());
    expect(bounds.min.y).toBeCloseTo(0, 8);
    expect(center.x).toBeCloseTo(0, 8);
    expect(center.z).toBeCloseTo(0, 8);
    expect(module.group.children.map(node => node.userData.partId)).toEqual(['body']);
    const full = await prepareArModel(context, product, new AbortController().signal);
    expect(full.sizeM[0]).toBeCloseTo(2.4, 6);
    expect(full.group.children.map(node => node.userData.partId).sort()).toEqual(['body', 'other']);
    module.dispose();
    full.dispose();
  });

  it('сохраняет все примитивы материала выбранной панели из настоящей GLB', async () => {
    const edgePanel: WebScene['panels'][number] = {
      ...panel('detail'), edges: [{ contourIndex: 0, segmentIndex: 0, materialId: 'edge', thickness: 1, width: 20 }],
    };
    const source = scene(edgePanel);
    const original = await vi.importActual<typeof import('../../apps/web/src/three-assets')>('../../apps/web/src/three-assets');
    assets.load.mockImplementation(original.loadLocalGlb);
    const context = contextOf(source);
    const model = await prepareArModel(context, createArScopes(context.scene)[0], new AbortController().signal);
    const colors = model.group.children.map(node => ((node as Mesh).material as MeshStandardMaterial).color.getHexString()).sort();
    expect(colors).toEqual(['457895', 'b2a292']);
    expect(model.group.children.every(node => node.userData.partId === 'detail')).toBe(true);
    model.dispose();
  });

  it('размещает известную панель в AR, если та же GLB содержит опорные линии', async () => {
    const source = scene(panel('detail'));
    source.previewParts = [{ id: 'guide', name: 'Линия', moduleId: 'right', materialId: 'm',
      role: 'component', source: 'b3d', primitive: 'lines', appearanceEditable: false,
      min: [0, 0, 0], max: [1000, 0, 0] }];
    const glb = Uint8Array.from(makeGlb(source, undefined, [{ id: 'guide', primitives: [], lineMaterialId: 'm',
      frame: { origin: [0, 0, 0], rotation: [0, 0, 0, 1] }, edges: new Float32Array([0, 0, 0, 1, 0, 0]) }])).buffer;
    const original = await vi.importActual<typeof import('../../apps/web/src/three-assets')>('../../apps/web/src/three-assets');
    assets.load.mockImplementation(original.loadLocalGlb);
    const context = contextOf(source, glb);
    const [product] = createArScopes(context.scene);
    expect(product.partIds).toEqual(['detail']);
    const model = await prepareArModel(context, product, new AbortController().signal);
    expect(model.sizeM[0]).toBeCloseTo(.8, 6);
    expect(model.group.children.map(node => node.userData.partId)).toEqual(['detail']);
    model.dispose();
  });

  it('не передаёт внешние ресурсы и сетку за пределом бюджета в загрузчик', async () => {
    const source = scene(panel('detail'));
    const valid = contextOf(source), [scope] = createArScopes(valid.scene);
    const Abort = new AbortController();
    await expect(prepareArModel({ ...valid, glbUrl: 'https://outside.test/model.glb' }, scope, Abort.signal)).rejects.toThrow();
    const external = alteredGlb(valid.preloadedGlb!, doc => {
      Object.assign(doc.buffers[0], { uri: 'https://outside.test/payload.bin' });
    });
    await expect(prepareArModel(contextOf(source, external), scope, Abort.signal)).rejects.toThrow(/ресурс|GLB/iu);
    const tooBig = alteredGlb(valid.preloadedGlb!, doc => { doc.accessors[0].count = 9_000_000; });
    await expect(prepareArModel(contextOf(source, tooBig), scope, Abort.signal)).rejects.toThrow(/предел|размер|GLB/iu);
    const invalidLayout = alteredGlb(valid.preloadedGlb!, doc => { doc.accessors[0].count = 3000; });
    await expect(prepareArModel(contextOf(source, invalidLayout), scope, Abort.signal)).rejects.toThrow(/GLB/iu);
    const hiddenInstanceExtension = alteredGlb(valid.preloadedGlb!, doc => {
      Object.assign(doc.nodes[0], { extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 0 } } } });
    });
    await expect(prepareArModel(contextOf(source, hiddenInstanceExtension), scope, Abort.signal)).rejects.toThrow(/GLB/iu);
    expect(assets.load).not.toHaveBeenCalled();
  });

  it('освобождает неиспользуемые ресурсы, не закрывая общие текстуры с выбранной деталью', async () => {
    const source = scene(panel('selected', 'left'), panel('unused', 'right'));
    const shared = new Texture();
    const FakeBitmap = class { close = vi.fn(); };
    vi.stubGlobal('ImageBitmap', FakeBitmap);
    const bitmap = new FakeBitmap();
    shared.source.data = bitmap;
    const selected = mockMesh('selected', new MeshStandardMaterial({ map: shared }));
    const unused = mockMesh('unused', new MeshStandardMaterial({ map: shared }));
    const geoDispose = vi.spyOn(unused.geometry, 'dispose'), sharedDispose = vi.spyOn(shared, 'dispose');
    const selectedDispose = vi.spyOn(selected.geometry, 'dispose');
    assets.load.mockResolvedValue(fakeGlb(selected, unused));
    const context = contextOf(source);
    const controller = new AbortController();
    const model = await prepareArModel(context, createArScopes(context.scene)[1], controller.signal);
    expect(geoDispose).toHaveBeenCalledOnce();
    expect(sharedDispose).not.toHaveBeenCalled();
    expect(bitmap.close).not.toHaveBeenCalled();
    controller.abort();
    model.dispose();
    expect(selectedDispose).toHaveBeenCalledOnce();
    expect(sharedDispose).toHaveBeenCalledOnce();
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  it('завершает отмену до разбора и освобождает сетку, загруженную уже после отмены', async () => {
    const source = scene(panel('detail'));
    const context = contextOf(source), [scope] = createArScopes(context.scene);
    const stopped = new AbortController();
    stopped.abort();
    await expect(prepareArModel(context, scope, stopped.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(assets.load).not.toHaveBeenCalled();
    let resolve!: (value: GLTF) => void;
    assets.load.mockReturnValue(new Promise<GLTF>(done => { resolve = done; }));
    const active = new AbortController();
    const pending = prepareArModel(context, scope, active.signal);
    await vi.waitFor(() => expect(assets.load).toHaveBeenCalledOnce());
    active.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    const late = mockMesh('detail');
    const dropped = vi.spyOn(late.geometry, 'dispose');
    resolve(fakeGlb(late));
    await vi.waitFor(() => expect(dropped).toHaveBeenCalledOnce());
  });

  it('запекает масштаб и поворот подтверждённого декора в UV с сохранением исходной сетки', async () => {
    const source = scene(panel('detail'));
    const mesh = mockMesh('detail');
    const texture = new Texture();
    const url = `blob:${origin}/archived-image`;
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const fetch = vi.fn(async () => new Response(Uint8Array.from(png), { headers: { 'Content-Type': 'image/png' } }));
    vi.stubGlobal('fetch', fetch);
    assets.load.mockResolvedValue(fakeGlb(mesh));
    assets.texture.mockResolvedValue(texture);
    const context = { ...contextOf(source), appearance: new Map([['detail',
      { url, rotationDeg: 90, scaleMm: 400, scaleMmY: 200, color: '#bba182' }]]) };
    const model = await prepareArModel(context, createArScopes(context.scene)[0], new AbortController().signal);
    const selected = model.group.children[0] as Mesh<BufferGeometry, MeshStandardMaterial>;
    expect(model.note).toBeUndefined();
    expect(fetch).toHaveBeenCalledOnce();
    expect(assets.texture).toHaveBeenCalledExactlyOnceWith(url);
    expect(selected.material.map).toBe(texture);
    expect(selected.material.color.getHexString()).toBe('bba182');
    expect(selected.geometry).not.toBe(mesh.geometry);
    expect(mesh.geometry.getAttribute('uv').getY(1)).toBeCloseTo(.1, 6);
    const uv = selected.geometry.getAttribute('uv');
    [0, 0, 0, -2, .5, 0].forEach((value, index) => expect(uv.array[index]).toBeCloseTo(value, 6));
    const release = vi.spyOn(texture, 'dispose');
    model.dispose();
    expect(release).toHaveBeenCalledOnce();
  });

  it('сообщает о недоступном архивном декоре и сохраняет исходный материал', async () => {
    const source = scene(panel('detail'));
    const mesh = mockMesh('detail');
    assets.load.mockResolvedValue(fakeGlb(mesh));
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const context = { ...contextOf(source), appearance: new Map([['detail',
      { url: 'https://outside.test/texture.png', rotationDeg: 0, scaleMm: 250, scaleMmY: 400 }]]) };
    const model = await prepareArModel(context, createArScopes(context.scene)[0], new AbortController().signal);
    expect(model.note).toMatch(/декор|материал/iu);
    expect((model.group.children[0] as Mesh).material).toBe(mesh.material);
    expect(fetch).not.toHaveBeenCalled();
    model.dispose();
  });
});
