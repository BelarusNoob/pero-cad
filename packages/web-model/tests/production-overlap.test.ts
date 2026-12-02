import { describe, expect, it } from 'vitest';
import { line, rectangle, transformPath } from '../src/contours.js';
import { glbParts, readGlbArtifact, type GlbArtifact } from '../src/glb-artifact.js';
import { makeGlb } from '../src/glb.js';
import { checkProductionOverlaps, createProductionPairEvaluator, measureProductionPair } from '../src/production-overlap.js';
import type { Scene, ScenePanel, Solid, Vec2, Vec3 } from '../src/spec.js';

function panel(id: string, min: Vec3 = [0, 0, 0], max: Vec3 = [100, 100, 18], options: Partial<ScenePanel> = {}): ScenePanel {
  return {
    id, name: id, min, max, moduleId: 'module', groupId: 'group', materialId: 'board',
    role: 'loose', plane: 'xy', edges: [], holes: [], ...options,
  };
}

function scene(...panels: ScenePanel[]): Scene {
  return {
    name: 'Проверка пересечений', units: 'mm', panels,
    materials: [{ id: 'board', name: 'Плита', kind: 'board', color: '#999999', thickness: 18, unit: 'м²' }],
    modules: [{ id: 'module', name: 'Изделие' }, { id: 'room-context', name: 'Помещение' }],
    groups: [{ id: 'group', name: 'Модуль', moduleId: 'module' }],
    bounds: { min: [0, 0, 0], max: [300, 100, 18] },
  };
}

function solid(id: string, x: number): Solid {
  return {
    id, name: id, moduleId: 'module', groupId: 'group', materialId: 'board',
    min: [x, 0, 0], max: [x + 100, 100, 18],
    frame: { origin: [x, 0, 0], rotation: [0, 0, 0, 1] },
    geometry: { kind: 'extrusion', height: 18, contours: [rectangle(100, 100)] },
  };
}

const outline = (vertices: Vec2[]) => vertices.map((start, i) => line(start, vertices[(i + 1) % vertices.length]));
const cutout = (x: number, y: number, width: number, height: number) =>
  transformPath(rectangle(width, height), ([u, v]) => [u + x, v + y]);

function withAlteredMetadata(glb: Buffer, change: (doc: GlbArtifact['doc']) => void) {
  const asset = readGlbArtifact(glb);
  change(asset.doc);
  const encoded = Buffer.from(JSON.stringify(asset.doc));
  const length = Math.ceil(encoded.length / 4) * 4;
  const json = Buffer.alloc(length, 32);
  encoded.copy(json);
  const head = Buffer.from(glb.subarray(0, 20));
  head.writeUInt32LE(20 + json.length + glb.length - (asset.start - 8), 8);
  head.writeUInt32LE(json.length, 12);
  return Buffer.concat([head, json, glb.subarray(asset.start - 8)]);
}

describe('производственная проверка по замкнутым объёмам', () => {
  it('подтверждает пересечение внутри одной группы и пропускает касание и помещение', () => {
    const model = scene(panel('left'), panel('right', [80, 0, 0], [180, 100, 18]),
      panel('touching', [180, 0, 0], [280, 100, 18]),
      panel('wall', [0, 0, 0], [100, 100, 18], { moduleId: 'room-context', groupId: undefined, role: 'room-wall' }));
    const glb = makeGlb(model);
    const result = checkProductionOverlaps(model, glb);
    expect(result.checks.map(check => check.coverage)).toEqual(['checked', 'checked']);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ kind: 'overlap', partIds: ['left', 'right'], severity: 'warning' });
    expect(result.findings[0].volumeMm3).toBeCloseTo(36_000, 1);
    expect(measureProductionPair(model, glb, 'right', 'touching')?.intersectionMm3).toBe(0);
  });

  it('различает зазор в косом контуре и тело внутри выреза несмотря на общие габариты', () => {
    const diagonal = outline([[0, 0], [15, 0], [85, 100], [70, 100]]);
    const angled = scene(panel('a', [0, 0, 0], [85, 100, 18], { contours: [diagonal] }),
      panel('b', [30, 0, 0], [115, 100, 18], { contours: [diagonal] }));
    const result = checkProductionOverlaps(angled, makeGlb(angled));
    expect(result.checks.find(check => check.kind === 'overlap')).toMatchObject({ coverage: 'checked', examined: 1 });
    expect(result.findings).toEqual([]);
    const withOpening = scene(panel('slab', [0, 0, 0], [100, 100, 18],
      { contours: [rectangle(100, 100), cutout(35, 35, 30, 30)] }),
    panel('post', [40, 40, 0], [60, 60, 18]));
    const pair = measureProductionPair(withOpening, makeGlb(withOpening), 'slab', 'post');
    expect(pair?.intersectionMm3).toBe(0);
    expect(pair?.firstMm3).toBeCloseTo(163_800, 1);
    expect(pair?.secondMm3).toBeCloseTo(7200, 1);
  });

  it('отделяет дубли одного занятого объёма от равных объёмов с разными сквозными вырезами', () => {
    const same = { contours: [rectangle(100, 100), cutout(20, 20, 20, 20)] };
    const distinct = { contours: [rectangle(100, 100), cutout(60, 60, 20, 20)] };
    const model = scene(panel('first', undefined, undefined, same), panel('copy', undefined, undefined, same),
      panel('other', undefined, undefined, distinct));
    const { findings } = checkProductionOverlaps(model, makeGlb(model));
    expect(findings.map(({ kind, partIds }) => ({ kind, partIds }))).toEqual([
      { kind: 'duplicate', partIds: ['first', 'copy'] },
      { kind: 'overlap', partIds: ['first', 'other'] },
      { kind: 'overlap', partIds: ['copy', 'other'] },
    ]);
    expect(findings[0].volumeMm3).toBeCloseTo(172_800, 1);
    expect(findings[1].volumeMm3).toBeCloseTo(165_600, 1);
  });

  it('использует сохранённое положение и движение конкретной части без пересборки модели', () => {
    const model = scene(panel('static'), panel('moving', [150, 0, 0], [250, 100, 18]));
    model.motions = [{ id: 'travel', label: 'Лоток', kind: 'drawer', base: 0,
      tracks: [{ type: 'slide', partIds: ['moving'], offset: [-150, 0, 0] }] }];
    const measure = createProductionPairEvaluator(model, makeGlb(model));
    expect(measure('static', 'moving')?.intersectionMm3).toBe(0);
    expect(measure('static', 'moving', new Map([['travel', .5]]))?.intersectionMm3).toBeCloseTo(45_000, 1);
    expect(measure('static', 'moving', new Map([['travel', 1]]))?.intersectionMm3).toBeCloseTo(180_000, 1);
    expect(measure('static', 'moving', new Map([['travel', 2]]))).toBeUndefined();
  });

  it('различает положения объектов, использующих один набор вершин GLB', () => {
    const model = scene();
    model.solids = [solid('original', 0), solid('attached', 100), solid('copy', 0)];
    const glb = makeGlb(model);
    const parsed = readGlbArtifact(glb);
    expect(new Set(parsed.doc.nodes.filter(node => node.extras?.partId).map(node => node.mesh)).size).toBe(1);
    expect(measureProductionPair(model, glb, 'original', 'attached')?.intersectionMm3).toBe(0);
    expect(checkProductionOverlaps(model, glb).findings.map(({ kind, partIds }) => ({ kind, partIds })))
      .toEqual([{ kind: 'duplicate', partIds: ['original', 'copy'] }]);
  });

  it.each([.01, .03])('сохраняет смещение %s мм в паре на удалении 999 000 мм', shift => {
    const model = scene();
    const distance = 999_000;
    model.solids = [solid('near-origin', 0), solid('far-a', distance), solid('far-b', distance + shift)];
    model.bounds.max = [distance + 100 + shift, 100, 18];
    const glb = makeGlb(model);
    const byId = new Map([...glbParts(readGlbArtifact(glb))].map(part => [part.id, part.world.elements[12] * 1000]));
    expect(byId.get('far-b')! - byId.get('far-a')!).toBeCloseTo(shift, 8);

    const expected = (100 - shift) * 100 * 18;
    const { findings } = checkProductionOverlaps(model, glb);
    expect(findings.map(({ kind, partIds }) => ({ kind, partIds })))
      .toEqual([{ kind: 'overlap', partIds: ['far-a', 'far-b'] }]);
    expect(findings[0].volumeMm3).toBeCloseTo(expected, 1);
    const pair = measureProductionPair(model, glb, 'far-a', 'far-b');
    expect(pair?.intersectionMm3).toBeCloseTo(expected, 1);
  });

  it('отдаёт посадку известного крепежа отдельной проверке, сохраняя доказанные дубли', () => {
    const model = scene(panel('stock'), panel('hardware', [30, 30, 8], [45, 45, 20], { role: 'fastener' }),
      panel('copy', [30, 30, 8], [45, 45, 20], { role: 'fastener' }));
    const glb = makeGlb(model);
    const { findings, checks } = checkProductionOverlaps(model, glb);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ kind: 'duplicate', partIds: ['hardware', 'copy'] });
    expect(checks.find(check => check.kind === 'overlap')).toMatchObject({ coverage: 'partial' });
    expect(checks.find(check => check.kind === 'duplicate')).toMatchObject({ coverage: 'checked' });
    expect(measureProductionPair(model, glb, 'stock', 'hardware')?.intersectionMm3).toBeCloseTo(2250, 2);
  });

  it.each([['открытой', -3], ['слишком крупной', 10_000_002]] as const)(
    'указывает частичность с %s сеткой и сохраняет подтверждённую пару', (_, change) => {
      const model = scene(panel('bad'), panel('left'), panel('right', [80, 0, 0], [180, 100, 18]));
      const glb = withAlteredMetadata(makeGlb(model), doc => {
        const node = doc.nodes.find(node => node.extras?.partId === 'bad')!;
        const index = doc.meshes[node.mesh!].primitives[0].attributes.POSITION;
        doc.accessors[index].count += change;
      });
      const result = checkProductionOverlaps(model, glb);
      expect(result.checks.map(check => check.coverage)).toEqual(['partial', 'partial']);
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]).toMatchObject({ kind: 'overlap', partIds: ['left', 'right'] });
      expect(measureProductionPair(model, glb, 'bad', 'right')).toBeUndefined();
    });

  it('возвращает недоступность для SKP с одними деталями просмотра', () => {
    const model = scene();
    model.previewParts = [{ ...panel('skp-part'), role: 'component', appearanceEditable: false }];
    const result = checkProductionOverlaps(model, Buffer.alloc(0));
    expect(result.findings).toEqual([]);
    expect(result.checks).toEqual(['overlap', 'duplicate'].map(kind => ({
      kind, coverage: 'unavailable', examined: 0, note: expect.stringMatching(/SketchUp/u),
    })));
  });

  it('отмечает неподтверждённую обработку и ограничивает число геометрических сравнений', () => {
    const model = scene(panel('left'), panel('right'));
    model.importWarnings = [{ partId: 'left', code: 'UNSUPPORTED_B3D_MACHINING', count: 1 }];
    const glb = makeGlb(model);
    expect(checkProductionOverlaps(model, glb).checks.map(check => check.coverage)).toEqual(['partial', 'partial']);
    expect(measureProductionPair(model, glb, 'left', 'right')).toBeUndefined();

    const dense = scene(...Array.from({ length: 25 }, (_, i) => panel('panel-' + i)));
    const checked = checkProductionOverlaps(dense, makeGlb(dense));
    expect(checked.findings.length).toBeGreaterThan(0);
    expect(checked.findings.length).toBeLessThan(25 * 24 / 2);
    expect(checked.checks.map(check => check.coverage)).toEqual(['partial', 'partial']);
  });
});
