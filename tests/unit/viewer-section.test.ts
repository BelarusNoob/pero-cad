import { BoxGeometry, BufferGeometry, ExtrudeGeometry, Group, Mesh, MeshBasicMaterial, Path, Scene, Shape, Vector2, Vector3 } from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { createViewerSection } from '../../apps/web/src/viewer-section';
import { buildSectionFill } from '../../apps/web/src/viewer-section-fill';
import type { SectionFillRequest } from '../../apps/web/src/viewer-section-fill';

let section: ReturnType<typeof createViewerSection> | undefined;

afterEach(() => {
  section?.close();
  section = undefined;
  vi.unstubAllGlobals();
});

function viewer(separateAnchors = false, constantMm = 0, wake?: () => void) {
  const world = new Scene();
  const frame = new Group();
  world.add(frame);
  const firstAnchor = new Group(), secondAnchor = separateAnchors ? new Group() : firstAnchor;
  frame.add(firstAnchor);
  if (separateAnchors) frame.add(secondAnchor);
  const a = new BoxGeometry(), b = new BoxGeometry();
  a.setDrawRange(0, 24);
  b.setDrawRange(24, 12);
  const first = new Mesh(a), second = new Mesh(b);
  firstAnchor.add(first);
  secondAnchor.add(second);

  const workers: SectionWorker[] = [];
  class SectionWorker extends EventTarget {
    requests: SectionFillRequest[] = [];
    constructor() { super(); workers.push(this); }
    postMessage(input: SectionFillRequest) { this.requests.push(input); }
    terminate = vi.fn();
    answer(request: SectionFillRequest) {
      const data = request.slices.length === 2 ? {
        positions: new Float32Array([-.5, 0, -.5, .5, 0, -.5, .5, 0, .5, -.5, 0, .5]),
        indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
      } : undefined;
      this.dispatchEvent(new MessageEvent('message', { data }));
    }
  }
  vi.stubGlobal('Worker', SectionWorker);
  const rendering = { normal: [0, 1, 0] as const, constantMm, lineColor: '#010203', lineWidthPx: 3, fillColor: '#FEDCBA' };
  const instance = createViewerSection(rendering, frame, world, object => {
    return object.visible && (object.parent?.visible ?? true);
  }, undefined, wake);
  section = instance;
  instance.bind([first, second], mesh => mesh === first ? firstAnchor : secondAnchor);

  function draw() {
    for (let frameNumber = 0; frameNumber < 50 && instance.pending(); frameNumber++) instance.renderOutline();
  }

  function caps() {
    // Заливка находится вне модели с исходными мешами, как и контур сечения.
    return world.children.filter(object => object !== frame).flatMap(object => object.children)
      .filter((object): object is Mesh => object instanceof Mesh && object.type === 'Mesh');
  }

  draw();
  return { instance, workers, firstAnchor, secondAnchor, draw, caps };
}

it('закрашивает и скрывает деталь, разрез которой собран из нескольких материалов', () => {
  const wake = vi.fn();
  const { instance, workers, firstAnchor, draw, caps } = viewer(false, 0, wake);
  expect(workers).toHaveLength(1);
  const [worker] = workers;
  expect(worker.requests).toHaveLength(1);
  expect(worker.requests[0].slices).toHaveLength(2);
  expect(instance.pending()).toBe(false);
  expect(wake).not.toHaveBeenCalled();
  worker.answer(worker.requests[0]);
  expect(wake).toHaveBeenCalledOnce();
  draw();
  expect(caps()).toHaveLength(1);
  const [cap] = caps();
  expect(cap.material).toBeInstanceOf(MeshBasicMaterial);
  expect((cap.material as MeshBasicMaterial).color.getHexString()).toBe('fedcba');
  expect((cap.material as MeshBasicMaterial).transparent).toBe(false);
  expect(cap.visible).toBe(true);

  firstAnchor.visible = false;
  instance.renderOutline();
  expect(caps().some(mesh => mesh.visible)).toBe(false);
});

it('не закрашивает контур, который замкнулся бы только между независимыми деталями', () => {
  const wake = vi.fn<() => void>();
  const { instance, workers, draw, caps } = viewer(true, 0, wake);
  expect(workers).toHaveLength(1);
  const [worker] = workers;
  expect(wake).not.toHaveBeenCalled();
  wake.mockImplementation(draw);
  for (let i = 0; i < 2; i++) {
    expect(worker.requests[i].slices).toHaveLength(1);
    expect(instance.pending()).toBe(false);
    worker.answer(worker.requests[i]);
    expect(wake).toHaveBeenCalledTimes(i + 1);
  }
  expect(worker.requests).toHaveLength(2);
  expect(caps()).toEqual([]);
  instance.close();
  worker.answer(worker.requests[1]);
  expect(wake).toHaveBeenCalledTimes(2);
});

it('отбрасывает запоздалый результат после движения детали из сечения', () => {
  const wake = vi.fn();
  const { instance, workers, firstAnchor, draw, caps } = viewer(false, 0, wake);
  expect(workers).toHaveLength(1);
  const [worker] = workers;
  firstAnchor.position.y = 2;
  instance.moved();
  draw();
  expect(instance.pending()).toBe(false);
  expect(wake).not.toHaveBeenCalled();
  worker.answer(worker.requests[0]);
  expect(wake).toHaveBeenCalledOnce();
  draw();
  expect(caps()).toEqual([]);
  expect(worker.requests).toHaveLength(1);
  instance.close();
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it('не раскрывает заливку после скрытия детали во время расчёта', () => {
  const { instance, workers, firstAnchor, draw, caps } = viewer();
  const [worker] = workers;
  firstAnchor.visible = false;
  instance.renderOutline();
  worker.answer(worker.requests[0]);
  draw();
  expect(caps()).toEqual([]);
  expect(worker.requests).toHaveLength(1);

  firstAnchor.visible = true;
  instance.renderOutline();
  draw();
  expect(worker.requests).toHaveLength(2);
  worker.answer(worker.requests[1]);
  draw();
  expect(caps()).toHaveLength(1);
});

it('пропускает расчёт заливки, когда плоскость касается только внешней грани', () => {
  const { workers, caps } = viewer(false, -500);
  expect(workers).toEqual([]);
  expect(caps()).toEqual([]);
});

function scopedViewer(rootCut?: 'perpendicular' | 'coincident' | 'nearby') {
  const world = new Scene();
  const frame = new Group();
  world.add(frame);
  const groups = ['inner', 'second', 'outside'];
  const corners = (r: number) => [new Vector2(-r, -r), new Vector2(r, -r), new Vector2(r, r), new Vector2(-r, r)];
  const ring = new Shape(corners(1));
  ring.holes.push(new Path(corners(.5)));
  const hollow = new ExtrudeGeometry(ring, { depth: 2, bevelEnabled: false }).translate(0, 0, -1).rotateX(Math.PI / 2);
  const meshes = [new Mesh(hollow), new Mesh(new BoxGeometry(2, 2, 2)), new Mesh(new BoxGeometry(2, 2, 2))];
  const anchors = meshes.map((mesh, i) => {
    const anchor = new Group();
    anchor.position.x = 3 * i;
    anchor.add(mesh);
    frame.add(anchor);
    return anchor;
  });
  const workers: SectionWorker[] = [];
  class SectionWorker extends EventTarget {
    requests: SectionFillRequest[] = [];
    answered = 0;
    constructor() { super(); workers.push(this); }
    postMessage(input: SectionFillRequest) { this.requests.push(input); }
    terminate = vi.fn();
    answer() {
      expect(this.requests.length - this.answered).toBe(1);
      const { plane, slices } = this.requests[this.answered++];
      this.dispatchEvent(new MessageEvent('message', { data: buildSectionFill(plane, slices) }));
    }
  }
  vi.stubGlobal('Worker', SectionWorker);
  const base = { normal: [0, 1, 0] as const, constantMm: 0, lineColor: '#010203', lineWidthPx: 3, fillColor: '#FEDCBA' };
  const root = rootCut === 'perpendicular' ? { ...base, normal: [0, 0, 1] as const, fillColor: '#164e63' }
    : { ...base, constantMm: rootCut === 'nearby' ? .000001 : 0 };
  const id = (mesh: Mesh) => groups[meshes.findIndex(candidate => candidate === mesh)];
  const instance = createViewerSection(rootCut ? root : undefined, frame, world, object => object.visible && !!object.parent?.visible,
    { planes: [{ ...base, groupId: 'parent' }, { ...base, groupId: 'second' }],
      ancestors: partId => partId === 'inner' ? ['inner', 'parent'] : [partId] });
  section = instance;
  instance.bind(meshes, mesh => mesh.parent!, id);

  function draw() {
    for (let frameNumber = 0; frameNumber < 50 && instance.pending(); frameNumber++) instance.renderOutline();
  }
  function settle() {
    draw();
    expect(workers).toHaveLength(1);
    const [worker] = workers;
    for (let jobs = 0; jobs < 6 && worker.answered < worker.requests.length; jobs++) {
      worker.answer();
      draw();
    }
    expect(worker.answered).toBe(worker.requests.length);
  }
  function caps() {
    return world.children.filter(object => object !== frame).flatMap(object => object.children)
      .filter((object): object is Mesh<BufferGeometry, MeshBasicMaterial> =>
        object instanceof Mesh && object.material instanceof MeshBasicMaterial);
  }
  const outlines = () => world.getObjectsByProperty('isLineSegments2', true).filter(object => object.visible);
  return { instance, workers, anchors, draw, settle, caps, outlines };
}

function capBoundsAndArea({ geometry }: Mesh) {
  geometry.computeBoundingBox();
  const { min, max } = geometry.boundingBox!;
  const indices = geometry.index!, positions = geometry.getAttribute('position');
  const a = new Vector3(), b = new Vector3(), c = new Vector3();
  let area = 0;
  for (let i = 0; i < indices.count; i += 3) {
    a.fromBufferAttribute(positions, indices.getX(i));
    b.fromBufferAttribute(positions, indices.getX(i + 1)).sub(a);
    c.fromBufferAttribute(positions, indices.getX(i + 2)).sub(a);
    area += b.cross(c).length() / 2;
  }
  return { x: (min.x + max.x) / 2, area };
}

it('закрашивает два экземпляра в областях вложенных плоскостей. Отверстие и внешняя деталь остаются открытыми', () => {
  const { instance, workers, anchors, draw, settle, caps } = scopedViewer();
  draw();
  expect(workers).toHaveLength(1);
  const [worker] = workers;
  anchors[0].visible = false;
  instance.renderOutline();
  worker.answer();
  settle();
  expect(caps().map(capBoundsAndArea)).toEqual([{ x: 3, area: 4 }]);

  anchors[0].visible = true;
  instance.renderOutline();
  settle();
  expect(caps().map(capBoundsAndArea).sort((a, b) => a.x - b.x)).toEqual([{ x: 0, area: 3 }, { x: 3, area: 4 }]);
  expect(worker.requests).toHaveLength(3);
  expect(caps().every(cap => cap.material.clippingPlanes === null)).toBe(true);
});

it('ограничивает крышки корневой и вложенной плоскостей их собственными областями и обновляет все материалы', () => {
  const { instance, workers, anchors, settle, caps } = scopedViewer('perpendicular');
  // Режим выбирается до ответа Worker, поэтому он должен применяться и к новым крышкам.
  instance.setFillOpacity(0);
  settle();
  expect(workers[0].requests).toHaveLength(5);
  const local = caps().filter(cap => cap.material.color.getHexString() === 'fedcba');
  const root = caps().filter(cap => cap.material.color.getHexString() === '164e63');
  expect(local.map(capBoundsAndArea).sort((a, b) => a.x - b.x)).toEqual([{ x: 0, area: 3 }, { x: 3, area: 4 }]);
  expect(root.map(capBoundsAndArea).sort((a, b) => a.x - b.x)).toEqual([{ x: 0, area: 2 }, { x: 3, area: 4 }, { x: 6, area: 4 }]);
  for (const cap of local) {
    expect(cap.material.clippingPlanes).toHaveLength(1);
    expect(cap.material.clippingPlanes![0].normal.distanceTo(new Vector3(0, 0, 1))).toBeCloseTo(0);
  }
  for (const cap of root) {
    if (capBoundsAndArea(cap).x === 6) expect(cap.material.clippingPlanes).toBeNull();
    else {
      expect(cap.material.clippingPlanes).toHaveLength(1);
      expect(cap.material.clippingPlanes![0].normal.distanceTo(new Vector3(0, 1, 0))).toBeCloseTo(0);
    }
  }
  expect(caps().every(cap => !cap.material.visible)).toBe(true);
  const before = caps();
  instance.setFillOpacity(.22);
  for (const cap of before) {
    expect(cap.material).toMatchObject({ visible: true, opacity: .22, transparent: true, depthWrite: false });
  }
  instance.setFillOpacity(1);
  for (const cap of before) {
    expect(cap.material).toMatchObject({ visible: true, opacity: 1, transparent: false, depthWrite: true });
  }
  expect(caps()).toEqual(before);
  expect(workers[0].requests).toHaveLength(5);

  const movedCap = local.find(cap => capBoundsAndArea(cap).x === 0)!;
  const stationaryCap = local.find(cap => capBoundsAndArea(cap).x === 3)!;
  const releaseMovedGeometry = vi.spyOn(movedCap.geometry, 'dispose');
  anchors[0].position.y = 2;
  instance.moved();
  settle();
  expect(caps().filter(cap => cap.material.color.getHexString() === 'fedcba')).toEqual([stationaryCap]);
  expect(caps().filter(cap => cap.material.color.getHexString() === '164e63')).toHaveLength(3);
  expect(releaseMovedGeometry).toHaveBeenCalledOnce();

  const paints = [...new Set(before.map(cap => cap.material))].map(material => vi.spyOn(material, 'dispose'));
  instance.close();
  expect(workers[0].terminate).toHaveBeenCalledOnce();
  for (const release of paints) expect(release).toHaveBeenCalledOnce();
});

it.each([['coincident', 3], ['nearby', 5]] as const)(
  'не дублирует заливку или линию в режиме рентгена для точно совпавших плоскостей (%s)',
  (rootCut, expected) => {
    const { instance, workers, settle, caps, outlines } = scopedViewer(rootCut);
    instance.setFillOpacity(.22);
    settle();
    expect(workers[0].requests).toHaveLength(expected);
    expect(caps()).toHaveLength(expected);
    expect(outlines()).toHaveLength(expected);
    for (const cap of caps()) expect(cap.material).toMatchObject({ opacity: .22, transparent: true });
  },
);
