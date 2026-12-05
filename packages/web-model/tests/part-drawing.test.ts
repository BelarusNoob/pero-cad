import { describe, expect, it } from 'vitest';
import { arc, line, rectangle } from '../src/contours.js';
import { renderPartDrawingSvg } from '../src/part-drawing-svg.js';
import { createPartDrawing, listPanelDrawings } from '../src/part-drawing.js';
import type { DrawingSegment } from '../src/part-drawing-types.js';
import type { Milling, Scene, ScenePanel, Vec2, Vec3 } from '../src/spec.js';

const outline = [
  line([0, 0], [600, 0]), line([600, 0], [600, 375]), arc([600, 375], [575, 400], [575, 375]),
  line([575, 400], [0, 400]), line([0, 400], [0, 0]),
];
const groove: Milling = {
  id: 'm1', name: 'Паз', face: 'min', path: [line([40, 80], [40, 20])],
  profile: [[-8, 0], [8, 0], [3, 5], [-8, 5]],
};

function panel(options: Partial<ScenePanel> = {}): ScenePanel {
  return {
    id: 'panel', name: 'Панель', moduleId: 'module', materialId: 'board', role: 'loose',
    plane: 'xy', min: [0, 0, 0], max: [400, 600, 18], edges: [], holes: [], ...options,
  };
}

function scene(...panels: ScenePanel[]): Scene {
  return {
    name: 'Проверка чертежей', units: 'mm', panels,
    materials: [{ id: 'board', name: 'Дуб', kind: 'board', color: '#999999', thickness: 18, unit: 'м²' }],
    modules: [{ id: 'module', name: 'Изделие' }],
    bounds: { min: [0, 0, 0], max: [1000, 1000, 1000] },
  };
}

function rotated() {
  const cutout = [line([350, 120], [350, 195]), line([350, 195], [425, 195]),
    line([425, 195], [425, 120]), line([425, 120], [350, 120])];
  return panel({
    sourcePartNumber: '0042',
    frame: { origin: [400, 0, 0], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2],
      width: 600, height: 400, thickness: 18 },
    contours: [outline, cutout, [{ type: 'circle', center: [150, 260], radius: 25 }]],
    holes: [
      { center: [100, 70], depth: 8, diameter: 5, face: 'min' },
      { center: [500, 300], depth: 10, diameter: 8, face: 'max' },
      { center: [255, 240], depth: 18, diameter: 20, face: 'min' },
    ],
    milling: [groove],
  });
}

function openCutListPair() {
  const placed = (id: string, origin: Vec3, segmentIndex: number) => {
    const [x, y, z] = origin;
    return panel({
      id, min: [x, y, z - 250], max: [x + 400, y + 18, z],
      frame: { origin, rotation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2], width: 400, height: 250, thickness: 18 },
      contours: [rectangle(400, 250)],
      openCutList: { allowanceMm: [5, 0, 0], edgeDecrementMm: [1, 1], grained: true },
      edges: [0, segmentIndex].map(index => ({
        contourIndex: 0, segmentIndex: index, materialId: 'border', thickness: 1, width: 22, cutLengthIncreaseMm: 2,
      })),
    });
  };
  const model = scene(placed('ordinary', [650, 50, -120], 1), placed('mirrored', [1250, 160, -340], 3));
  model.materials.push({ id: 'border', name: 'Дуб & матовый', kind: 'edge', color: '#777777', thickness: 1, unit: 'м' });
  return model;
}

function svgText(drawing: NonNullable<ReturnType<typeof createPartDrawing>>) {
  const svg = renderPartDrawingSvg(drawing, { id: 'revision', number: 2 });
  return [...svg.matchAll(/<text\b[^>]*>([^<]*)<\/text>/gu)].map(match => match[1]).join(' ').replace(/\s+/gu, ' ');
}

const pointsOf = (segments: DrawingSegment[]): Vec2[] => segments.flatMap(segment =>
  segment.type === 'circle' ? [segment.center] : [segment.start, segment.end]);

describe('геометрия чертежа панели', () => {
  it('использует размеры из повёрнутой рамки, авторский номер и исходные номера прямых торцов', () => {
    const model = scene(panel({ id: 'wall', moduleId: 'room-context' }), rotated(),
      panel({ id: 'upright', plane: 'yz', max: [18, 600, 400] }));
    const [entry, legacy] = listPanelDrawings(model);
    expect(entry).toMatchObject({
      partId: 'panel', number: '0042', materialName: 'Дуб', sizeMm: [600, 400, 18], bent: false,
      edges: [{ index: 0, lengthMm: 600 }, { index: 1, lengthMm: 375 },
        { index: 3, lengthMm: 575 }, { index: 4, lengthMm: 400 }],
    });
    expect(legacy).toMatchObject({ partId: 'upright', number: '3', sizeMm: [600, 400, 18] });
    expect(createPartDrawing(model, 'wall', 'face-a')).toBeUndefined();
    expect(createPartDrawing(model, 'panel', 'edge', 2)).toBeUndefined();
    expect(createPartDrawing(model, 'panel', 'edge')?.widthMm).toBe(600);
    expect(createPartDrawing(model, 'missing', 'machining')).toBeUndefined();
  });

  it('разделяет глухую присадку и зеркалит U пласти B с сохранением точной дуги и окружности', () => {
    const model = scene(rotated());
    const faceA = createPartDrawing(model, 'panel', 'face-a')!;
    const faceB = createPartDrawing(model, 'panel', 'face-b')!;
    expect([faceA.widthMm, faceA.heightMm, faceB.widthMm, faceB.heightMm]).toEqual([600, 400, 600, 400]);
    expect(faceA.holes).toEqual([
      { operation: 1, center: [100, 70], diameterMm: 5, through: false },
      { operation: 3, center: [255, 240], diameterMm: 20, through: true },
    ]);
    expect(faceB.holes).toEqual([
      { operation: 2, center: [100, 300], diameterMm: 8, through: false },
      { operation: 3, center: [345, 240], diameterMm: 20, through: true },
    ]);
    expect(faceA.paths[0].segments[2]).toEqual({ type: 'arc', start: [600, 375], end: [575, 400],
      center: [575, 375], clockwise: false });
    expect(faceB.paths[0].segments[2]).toEqual({ type: 'arc', start: [0, 375], end: [25, 400],
      center: [25, 375], clockwise: true });
    expect(faceB.paths[2]).toEqual({ kind: 'cutout', segments: [{ type: 'circle', center: [450, 260], radius: 25 }] });
    expect(faceA.paths.filter(path => path.kind === 'milling').map(path => path.operation)).toEqual([4]);
    expect(faceB.paths.some(path => path.kind === 'milling')).toBe(false);
  });

  it('показывает сохранённый припуск и свес только у выбранного внешнего торца', () => {
    const part = rotated();
    const base = { segmentIndex: 1, materialId: 'border', thickness: 1, width: 22 };
    part.edges = [
      { ...base, contourIndex: 1, allowanceMm: 15, overhangMm: 2 },
      { ...base, contourIndex: 0, allowanceMm: 1.25, overhangMm: .5 },
      { ...base, contourIndex: 0, segmentIndex: 3 },
    ];
    const model = scene(part);
    const edge = createPartDrawing(model, 'panel', 'edge', 1)!;
    expect(edge.notes).toEqual(['Припуск 1,25 мм · Свес 0,5 мм.']);
    expect(edge.widthMm).toBe(375);
    expect(edge.paths[0].segments).toEqual(rectangle(375, 18));
    expect(createPartDrawing(model, 'panel', 'edge', 3)?.notes).toEqual([]);
    expect(renderPartDrawingSvg(edge, { id: 'revision', number: 2 })).toContain(edge.notes[0]);
  });

  it('показывает кромку OpenCutList в SVG соответствующего торца обычной и зеркальной плит', () => {
    const model = openCutListPair();
    for (const [id, banded, plain] of [['ordinary', 1, 3], ['mirrored', 3, 1]] as const) {
      const drawing = createPartDrawing(model, id, 'edge', banded)!;
      expect(drawing.paths[0].segments).toEqual(rectangle(250, 18));
      const text = svgText(drawing);
      for (const label of [`Торец ${banded + 1}`, 'Кромка «Дуб &amp; матовый»', 'Толщина 1 мм',
        'Ширина полосы 22 мм', 'Длина по контуру 250 мм', 'Длина для нарезки 252 мм', 'Продольный припуск 2 мм']) {
        expect(text).toContain(label);
      }
      const opposite = svgText(createPartDrawing(model, id, 'edge', plain)!);
      expect(opposite).toContain(`Торец ${plain + 1}`);
      expect(opposite).not.toContain('Кромка');
      expect(opposite).not.toContain('Длина для нарезки');
      expect(svgText(createPartDrawing(model, id, 'edge', 0)!)).toContain('Длина для нарезки 402 мм');
    }
  });

  it('оставляет известную кромку при неизвестном продольном припуске и учитывает явный ноль', () => {
    const model = openCutListPair();
    const edge = model.panels[0].edges[1];
    delete edge.cutLengthIncreaseMm;
    const unknown = svgText(createPartDrawing(model, 'ordinary', 'edge', 1)!);
    expect(unknown).toContain('Кромка «Дуб &amp; матовый»');
    expect(unknown).toContain('Длина по контуру 250 мм');
    expect(unknown).not.toContain('Длина для нарезки');
    expect(unknown).not.toContain('Продольный припуск');

    edge.cutLengthIncreaseMm = 0;
    const zero = svgText(createPartDrawing(model, 'ordinary', 'edge', 1)!);
    expect(zero).toContain('Длина для нарезки 250 мм');
    expect(zero).toContain('Продольный припуск 0 мм');
    edge.cutLengthIncreaseMm = .004;
    expect(svgText(createPartDrawing(model, 'ordinary', 'edge', 1)!)).toContain('Продольный припуск менее 0,01 мм');
  });

  it('требует однозначную кромку и материал соответствующего вида', () => {
    const model = openCutListPair();
    const { edges } = model.panels[0];
    const band = edges[1];
    const read = () => createPartDrawing(model, 'ordinary', 'edge', 1)!;
    edges.push({ ...band });
    expect(read().notes).toEqual([]);
    edges.pop();
    band.materialId = model.panels[0].materialId;
    const plain = read();
    expect(plain.notes).toEqual([]);
    expect(plain.paths[0].segments).toEqual(rectangle(250, 18));
  });

  it('показывает общий нулевой отрез двенадцати дуг на обеих пластях без торцевого вида', () => {
    const center: Vec2 = [200, 200];
    const points = Array.from({ length: 12 }, (_, index): Vec2 => {
      const angle = Math.PI * index / 6;
      return [center[0] + 200 * Math.cos(angle), center[1] + 200 * Math.sin(angle)];
    });
    const arcs = points.map((start, index) => arc(start, points[(index + 1) % points.length], center));
    const edges = arcs.map((_, segmentIndex) => ({
      contourIndex: 0, segmentIndex, materialId: 'border', thickness: 1, width: 22, cutIndex: 0, allowanceMm: 1,
    }));
    const model = scene(panel({ max: [400, 400, 18], contours: [arcs], edges }));
    for (const view of ['face-a', 'face-b'] as const) {
      const face = createPartDrawing(model, 'panel', view)!;
      expect(face.notes).toEqual(['Отрез B3D с индексом 0 · 12 сегментов контура · Припуск 1 мм.']);
      expect(face.paths[0].segments).toHaveLength(12);
      expect(renderPartDrawingSvg(face, { id: 'revision', number: 2 })).toContain(face.notes[0]);
    }
    expect(createPartDrawing(model, 'panel', 'edge')).toBeUndefined();
  });

  it('показывает обработки обеих пластей в общей проекции с номерами, сечениями и глубиной', () => {
    const model = scene(rotated());
    model.importWarnings = [{ partId: 'panel', code: 'UNSUPPORTED_B3D_MACHINING', count: 2 }];
    const drawing = createPartDrawing(model, 'panel', 'machining')!;
    expect(drawing.holes.map(hole => [hole.operation, hole.center])).toEqual([
      [1, [100, 70]], [2, [500, 300]], [3, [255, 240]],
    ]);
    expect(drawing.operations).toEqual([
      { number: 1, kind: 'hole', face: 'A', depthMm: 8, diameterMm: 5, through: false },
      { number: 2, kind: 'hole', face: 'B', depthMm: 10, diameterMm: 8, through: false },
      { number: 3, kind: 'hole', face: 'A', depthMm: 18, diameterMm: 20, through: true },
      { number: 4, kind: 'milling', face: 'A', depthMm: 5, profile: groove.profile },
    ]);
    expect(drawing.paths.find(path => path.kind === 'milling')).toEqual({ kind: 'milling', operation: 4, segments: groove.path });
    expect(drawing.notes.join(' ')).toMatch(/B3D.*2|2.*B3D/u);
  });

  it('просит сверить отверстия с исходником во всех видах детали без замены её геометрии', () => {
    const model = scene(rotated());
    const partial = { ...model, unresolvedB3dFasteners: 10 };
    for (const view of ['face-a', 'face-b', 'edge', 'machining'] as const) {
      const drawing = createPartDrawing(partial, 'panel', view)!;
      const previous = createPartDrawing(model, 'panel', view)!;
      expect(drawing.notes).toContain('Крепёж всего изделия без подтверждённой геометрии — 10 экз.');
      expect(drawing.notes).toContain('Сверьте отверстия под крепёж с исходным B3D.');
      expect({ ...drawing, notes: previous.notes }).toEqual(previous);
    }
  });

  it('сохраняет номер и сечение фрезеровки B при смене проекции', () => {
    const part = rotated();
    const back: Milling = { ...groove, id: 'm2', name: 'Паз с B', face: 'max',
      path: [line([560, 360], [560, 310])] };
    part.milling = [groove, back];
    const model = scene(part);
    const all = createPartDrawing(model, 'panel', 'machining')!;
    const a = createPartDrawing(model, 'panel', 'face-a')!;
    const b = createPartDrawing(model, 'panel', 'face-b')!;
    expect(a.paths.filter(path => path.kind === 'milling').map(path => path.operation)).toEqual([4]);
    expect(all.paths.find(path => path.operation === 5)?.segments).toEqual(back.path);
    expect(b.paths.find(path => path.operation === 5)?.segments).toEqual([line([40, 360], [40, 310])]);
    expect(b.operations.find(operation => operation.number === 5)).toMatchObject({
      kind: 'milling', face: 'B', depthMm: 5, profile: groove.profile,
    });
  });

  it.each([['min', 'A'], ['max', 'B']] as const)(
    'показывает сквозную фрезеровку с %s с сохранением номера и стороны входа', (face, source) => {
      const part = rotated();
      const cut: Milling = { ...groove, face, path: [line([200, 80], [275, 80])],
        profile: [[-8, 0], [8, 0], [8, 18], [-8, 18]] };
      part.milling = [cut];
      const model = scene(part);
      const a = createPartDrawing(model, 'panel', 'face-a')!;
      const b = createPartDrawing(model, 'panel', 'face-b')!;
      const machining = createPartDrawing(model, 'panel', 'machining')!;
      expect(a.paths.find(path => path.operation === 4)?.segments).toEqual(cut.path);
      expect(b.paths.find(path => path.operation === 4)?.segments).toEqual([line([400, 80], [325, 80])]);
      for (const drawing of [a, b, machining]) {
        expect(drawing.operations.find(operation => operation.number === 4)).toMatchObject({
          kind: 'milling', face: source, depthMm: 18, through: true, profile: cut.profile,
        });
      }
    },
  );

  it('поясняет ограничение противоположной проекции при контакте профиля одной вершиной', () => {
    const part = rotated();
    part.milling = [{ ...groove, face: 'max', path: [line([200, 80], [275, 80])],
      profile: [[-8, 0], [8, 0], [0, 18]] }];
    const model = scene(part);
    const a = createPartDrawing(model, 'panel', 'face-a')!;
    const b = createPartDrawing(model, 'panel', 'face-b')!;
    expect(a.paths.some(path => path.operation === 4)).toBe(false);
    expect(a.notes.join(' ')).toMatch(/№4.*противоположн|противоположн.*№4/iu);
    expect(b.paths.find(path => path.operation === 4)?.segments).toEqual([line([400, 80], [325, 80])]);
    expect(b.operations.find(operation => operation.number === 4)?.through).toBeUndefined();
  });

  it('строит на выбранном торце только подтверждённое пересечение профильной выборки', () => {
    const edgeOpen: Milling = {
      id: 'edge-a', name: 'Захват с A', face: 'min', boundary: 'edge-open',
      path: [line([100, 396], [330, 396])], profile: [[-7, 0], [7, 0], [7, 8], [-7, 1]],
    };
    const rear: Milling = {
      id: 'edge-b', name: 'Захват с B', face: 'max', boundary: 'edge-open',
      path: [line([400, 396], [500, 396])], profile: [[-7, 0], [7, 0], [7, 7], [-7, 7]],
    };
    const unresolved: Milling = {
      ...groove, name: 'Без привязки', id: 'untied', boundary: 'edge-open',
    };
    const model = scene(panel({ max: [600, 400, 18], contours: [rectangle(600, 400)],
      holes: [{ face: 'min', center: [200, 200], diameter: 5, depth: 8 }],
      milling: [groove, edgeOpen, rear, unresolved],
    }));
    const drawing = createPartDrawing(model, 'panel', 'edge', 2)!;
    expect(drawing).toMatchObject({ widthMm: 600, heightMm: 18, holes: [] });
    expect(drawing.operations.map(({ number, face, edgeIndex, depthMm }) => ({ number, face, edgeIndex, depthMm })))
      .toEqual([{ number: 3, face: 'A', edgeIndex: 2, depthMm: 8 }, { number: 4, face: 'B', edgeIndex: 2, depthMm: 7 }]);
    const paths = drawing.paths.filter(path => path.kind === 'milling');
    expect(paths.map(path => path.operation)).toEqual([3, 4]);
    expect(pointsOf(paths[0].segments)).toContainEqual([270, 0]);
    expect(pointsOf(paths[0].segments)).toContainEqual([500, 6.5]);
    expect(pointsOf(paths[1].segments)).toContainEqual([100, 11]);
    expect(pointsOf(paths[1].segments)).toContainEqual([200, 18]);
    expect(createPartDrawing(model, 'panel', 'edge', 0)?.operations).toEqual([]);
    expect(createPartDrawing(model, 'panel', 'machining')?.operations.some(operation => operation.number === 5)).toBe(false);
  });

  it('показывает наружную развёртку гиба и даёт ноль сечений для preview-only сцены', () => {
    const bent = scene(panel({ max: [200, 140, 200], bend: { center: [0, 0],
      outerRadius: 200, thickness: 8, arcDegrees: 90, startDegrees: 0 } }));
    expect(listPanelDrawings(bent)[0]).toMatchObject({ bent: true, edges: [] });
    const drawing = createPartDrawing(bent, 'panel', 'face-a')!;
    expect(drawing.widthMm).toBeCloseTo(100 * Math.PI, 8);
    expect(drawing.heightMm).toBe(140);
    expect(drawing.notes.join(' ')).toMatch(/наружная развёртка/iu);
    expect(createPartDrawing(bent, 'panel', 'edge', 0)).toBeUndefined();

    const preview: Scene = { ...scene(), previewParts: [{ ...panel(), role: 'component', appearanceEditable: false }] };
    expect(listPanelDrawings(preview)).toEqual([]);
    expect(createPartDrawing(preview, 'panel', 'face-a')).toBeUndefined();
  });
});
