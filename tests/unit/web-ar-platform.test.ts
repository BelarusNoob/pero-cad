import { BoxGeometry, BufferGeometry, Float32BufferAttribute, Group, Mesh, MeshBasicMaterial, MeshStandardMaterial, Quaternion, Scene, Vector3 } from 'three';
import { unzipSync, strFromU8 } from 'three/addons/libs/fflate.module.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderArUsdZ, startArPlacement, supportsQuickLook, supportsWebXr } from '../../apps/web/src/ar-platform';
import type { ArModel } from '../../apps/web/src/ar-types';

type Frame = { getHitTestResults: () => { getPose: () => { transform: { position: Vector3; orientation: Quaternion } } }[] };
type FrameLoop = (time: number, frame: Frame) => void;

const graphics = vi.hoisted(() => ({
  render: vi.fn(), animation: vi.fn<(_: FrameLoop | null) => void>(), rendererDispose: vi.fn(), removeCanvas: vi.fn(),
  setSession: vi.fn(async () => {}), getReferenceSpace: vi.fn(() => ({})),
}));

vi.mock('three', async importOriginal => {
  const original = await importOriginal<typeof import('three')>();
  class TestRenderer {
    domElement = { style: {}, remove: graphics.removeCanvas };
    xr = { enabled: false, setReferenceSpaceType: vi.fn(), setSession: graphics.setSession, getReferenceSpace: graphics.getReferenceSpace };
    render = graphics.render;
    setAnimationLoop = graphics.animation;
    setClearColor = vi.fn();
    dispose = graphics.rendererDispose;
    forceContextLoss = vi.fn();
  }
  return { ...original, WebGLRenderer: TestRenderer };
});

function makeModel(): ArModel {
  const group = new Group();
  const mesh = new Mesh(new BoxGeometry(2, 1, 0.6), new MeshStandardMaterial());
  mesh.position.set(0, 0.5, 0);
  group.add(mesh);
  return { group, sizeM: [2, 1, 0.6], dispose: vi.fn() };
}

class TestSession extends EventTarget {
  hit = { cancel: vi.fn() };
  requestHitTestSource = vi.fn(async () => this.hit);
  requestReferenceSpace = vi.fn(async () => ({}));
  end = vi.fn(async () => { this.dispatchEvent(new Event('end')); });
}

function stubXr(requestSession: (...args: unknown[]) => Promise<TestSession>) {
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('navigator', { xr: { requestSession, isSessionSupported: vi.fn(async () => true) } });
}

function host() {
  return { appendChild: vi.fn() } as unknown as HTMLElement;
}

const emptyFrame: Frame = { getHitTestResults: () => [] };

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('Проверка AR на устройстве', () => {
  it('проверяет поддержку AR-ссылки и immersive-ar отдельно', async () => {
    const supportedRel = vi.fn(() => true);
    vi.stubGlobal('document', { createElement: vi.fn(() => ({ relList: { supports: supportedRel } })) });
    stubXr(async () => new TestSession());
    expect(supportsQuickLook()).toBe(true);
    expect(supportedRel).toHaveBeenCalledWith('ar');
    expect(await supportsWebXr()).toBe(true);
    vi.stubGlobal('isSecureContext', false);
    expect(await supportsWebXr()).toBe(false);
  });

  it('упаковывает локальный USDZ в метрах и сохраняет локальную геометрию модели', async () => {
    const model = makeModel();
    const blob = await renderArUsdZ(model, new AbortController().signal);
    expect(blob.type).toBe('model/vnd.usdz+zip');
    const files = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    const scene = strFromU8(files['model.usda']);
    expect(scene).toContain('metersPerUnit = 1');
    expect(scene).toContain('preliminary:planeAnchoring:alignment = "horizontal"');
    expect(scene).toContain('(0, 0.5, 0, 1)');
    const geometry = strFromU8(Object.entries(files).find(([name]) => name.startsWith('geometries/'))![1]);
    expect(geometry).toContain('(1.000000, 0.5000000, 0.3000000)');
    expect(model.group.children[0].position.toArray()).toEqual([0, 0.5, 0]);
    expect(model.dispose).not.toHaveBeenCalled();
  });

  it('переносит отражение из мирового преобразования USDZ в вершины и исправляет порядок обхода', async () => {
    const group = new Group();
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    const mesh = new Mesh(geometry, new MeshStandardMaterial());
    mesh.scale.set(-1, 1, 1);
    mesh.position.x = 2;
    group.add(mesh);
    const blob = await renderArUsdZ({ group, sizeM: [1, 1, 0], dispose: vi.fn() }, new AbortController().signal);
    const files = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    const scene = strFromU8(files['model.usda']);
    const baked = strFromU8(Object.entries(files).find(([name]) => name.startsWith('geometries/'))![1]);
    expect(scene).toContain('( (1, 0, 0, 0), (0, 1, 0, 0), (0, 0, 1, 0), (2, 0, 0, 1) )');
    expect(baked).toContain('faceVertexIndices = [0, 2, 1]');
    expect(baked).toContain('(-1.000000, 0.000000, 0.000000)');
    expect(baked).toContain('normal3f[] normals = [(0.000000, 0.000000, 1.000000)');
    expect(geometry.index).toBeNull();
    expect(geometry.getAttribute('normal')).toBeUndefined();
    expect(mesh.scale.x).toBe(-1);
  });

  it('возвращает ошибку, если USDZ пропустил бы часть изделия с неподдерживаемым материалом', async () => {
    const model = makeModel();
    model.group.add(new Mesh(new BoxGeometry(), new MeshBasicMaterial()));
    await expect(renderArUsdZ(model, new AbortController().signal)).rejects.toThrow('материал');
  });
});

describe('Нативная сессия WebXR', () => {
  it('запрашивает разрешение сразу и закрывает сессию, полученную после отмены', async () => {
    const controller = new AbortController();
    const session = new TestSession();
    let permit!: (value: TestSession) => void;
    const request = vi.fn(() => new Promise<TestSession>(resolve => { permit = resolve; }));
    stubXr(request);
    const container = host();
    const launch = startArPlacement(makeModel(), container, { signal: controller.signal, onStatus: vi.fn() });
    expect(request).toHaveBeenCalledWith('immersive-ar', expect.objectContaining({ requiredFeatures: ['hit-test', 'local-floor'] }));
    controller.abort();
    permit(session);
    await expect(launch).rejects.toHaveProperty('name', 'AbortError');
    expect(session.end).toHaveBeenCalledOnce();
    expect(container.appendChild).not.toHaveBeenCalled();
  });

  it('отменяет поиск поверхности, если его источник завершил настройку после выхода', async () => {
    const controller = new AbortController();
    const session = new TestSession();
    let provideSource!: (source: TestSession['hit']) => void;
    session.requestHitTestSource.mockImplementation(() => new Promise(resolve => { provideSource = resolve; }));
    stubXr(async () => session);
    const container = host();
    const launch = startArPlacement(makeModel(), container, { signal: controller.signal, onStatus: vi.fn() });
    await vi.waitFor(() => expect(session.requestHitTestSource).toHaveBeenCalledOnce());
    controller.abort();
    provideSource(session.hit);
    await expect(launch).rejects.toHaveProperty('name', 'AbortError');
    expect(session.end).toHaveBeenCalledOnce();
    expect(session.hit.cancel).toHaveBeenCalledOnce();
    expect(container.appendChild).not.toHaveBeenCalled();
  });

  it('учитывает закрытие из обработчика статуса до запуска кадров', async () => {
    const controller = new AbortController();
    const session = new TestSession();
    stubXr(async () => session);
    const onStatus = vi.fn((status: string) => { if (status === 'searching') controller.abort(); });
    await expect(startArPlacement(makeModel(), host(), { signal: controller.signal, onStatus }))
      .rejects.toHaveProperty('name', 'AbortError');
    expect(session.end).toHaveBeenCalledOnce();
    expect(graphics.animation.mock.calls.every(([loop]) => loop === null)).toBe(true);
    expect(graphics.rendererDispose).toHaveBeenCalledOnce();
  });

  it('показывает изделие после выбора горизонтальной поверхности и не меняет масштаб', async () => {
    const session = new TestSession();
    stubXr(async () => session);
    const model = makeModel();
    const onStatus = vi.fn();
    const overlay = new EventTarget() as HTMLElement;
    const placement = await startArPlacement(model, host(), { signal: new AbortController().signal, onStatus, overlay });
    expect(onStatus).toHaveBeenLastCalledWith('searching');
    expect(session.requestReferenceSpace).toHaveBeenCalledWith('viewer');
    expect(session.requestHitTestSource).toHaveBeenCalledWith(expect.objectContaining({ entityTypes: ['plane'] }));
    const draw = graphics.animation.mock.calls.find(([loop]) => typeof loop === 'function')?.[0];
    expect(draw).toBeTypeOf('function');
    const frame = (orientation: Quaternion): Frame => ({
      getHitTestResults: () => [{ getPose: () => ({ transform: { position: new Vector3(1, -0.02, -3), orientation } }) }],
    });
    draw!(0, emptyFrame);
    const scene = graphics.render.mock.lastCall?.[0] as Scene;
    const placed = scene.children.find(object => object instanceof Group) as Group;
    expect(placed.visible).toBe(false);
    draw!(1, frame(new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 2)));
    session.dispatchEvent(new Event('select'));
    expect(placed.visible).toBe(false);
    const heading = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), 0.8);
    draw!(2, frame(heading));
    expect(onStatus).toHaveBeenLastCalledWith('surface-ready');
    expect(placed.visible).toBe(false);
    session.dispatchEvent(new Event('select'));
    expect(placed.visible).toBe(true);
    expect(placed.position.toArray()).toEqual([1, -0.02, -3]);
    expect(placed.quaternion.angleTo(heading)).toBeCloseTo(0);
    expect(placed.scale.toArray()).toEqual([1, 1, 1]);
    expect(placed.children[0]).not.toBe(model.group);
    expect(onStatus).toHaveBeenLastCalledWith('placed');
    placement.stop();
    placement.stop();
    await vi.waitFor(() => expect(graphics.rendererDispose).toHaveBeenCalledOnce());
    expect(session.end).toHaveBeenCalledOnce();
    expect(session.hit.cancel).toHaveBeenCalledOnce();
    expect(graphics.animation).toHaveBeenLastCalledWith(null);
    expect(graphics.removeCanvas).toHaveBeenCalledOnce();
    expect(onStatus).toHaveBeenLastCalledWith('ended');
    expect(model.dispose).not.toHaveBeenCalled();
  });

  it('закрывает сессию по системному выходу и освобождает только ресурсы размещения', async () => {
    const session = new TestSession();
    stubXr(async () => session);
    const model = makeModel();
    const onStatus = vi.fn();
    const controller = new AbortController();
    const placement = await startArPlacement(model, host(), { signal: controller.signal, onStatus });
    session.dispatchEvent(new Event('end'));
    placement.stop();
    controller.abort();
    await vi.waitFor(() => expect(graphics.rendererDispose).toHaveBeenCalledOnce());
    expect(session.end).not.toHaveBeenCalled();
    expect(session.hit.cancel).toHaveBeenCalledOnce();
    expect(onStatus.mock.calls.filter(([status]) => status === 'ended')).toHaveLength(1);
    expect(model.dispose).not.toHaveBeenCalled();
  });
});
