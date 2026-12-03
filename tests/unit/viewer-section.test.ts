import { BoxGeometry, Group, Mesh, MeshBasicMaterial, Scene } from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { createViewerSection } from '../../apps/web/src/viewer-section';
import type { SectionFillRequest } from '../../apps/web/src/viewer-section-fill';

let section: ReturnType<typeof createViewerSection> | undefined;

afterEach(() => {
  section?.close();
  section = undefined;
  vi.unstubAllGlobals();
});

function viewer(separateAnchors = false, constantMm = 0) {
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
  });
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
  const { instance, workers, firstAnchor, draw, caps } = viewer();
  expect(workers).toHaveLength(1);
  const [worker] = workers;
  expect(worker.requests).toHaveLength(1);
  expect(worker.requests[0].slices).toHaveLength(2);
  worker.answer(worker.requests[0]);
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
  const { workers, draw, caps } = viewer(true);
  expect(workers).toHaveLength(1);
  const [worker] = workers;
  for (let i = 0; i < 2; i++) {
    expect(worker.requests[i].slices).toHaveLength(1);
    worker.answer(worker.requests[i]);
    draw();
  }
  expect(worker.requests).toHaveLength(2);
  expect(caps()).toEqual([]);
});

it('отбрасывает запоздалый результат после движения детали из сечения', () => {
  const { instance, workers, firstAnchor, draw, caps } = viewer();
  expect(workers).toHaveLength(1);
  const [worker] = workers;
  firstAnchor.position.y = 2;
  instance.moved();
  draw();
  worker.answer(worker.requests[0]);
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
