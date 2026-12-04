import { describe, expect, it } from 'vitest';
import { planCutting } from '../src/cutting-layout.js';
import { createCuttingSource } from '../src/cutting-source.js';
import { makeGlb } from '../src/glb.js';
import { calculateProductionSheet } from '../src/production-sheet.js';
import type { Scene } from '../src/spec.js';
import { readSkpPreview } from '../src/skp-preview.js';

const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN7kAAAAASUVORK5CYII=', 'base64');
const partId = 'skp-part/1.2';
const stockId = 'skp-material-0';

function glb(doc: object, bytes?: Buffer) {
  const json = Buffer.from(JSON.stringify(doc));
  const jsonLength = Math.ceil(json.length / 4) * 4;
  const binLength = bytes ? Math.ceil(bytes.length / 4) * 4 : 0;
  const out = Buffer.alloc(20 + jsonLength + (bytes ? 8 + binLength : 0));
  out.write('glTF', 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(jsonLength, 12);
  out.write('JSON', 16);
  out.fill(32, 20, 20 + jsonLength);
  json.copy(out, 20);
  if (bytes) {
    out.writeUInt32LE(binLength, 20 + jsonLength);
    out.write('BIN\u0000', 24 + jsonLength, 'latin1');
    bytes.copy(out, 28 + jsonLength);
  }
  return out;
}

function fixture() {
  const bounds = { min: [0, 0, 0], max: [500, 1000, 0] };
  const scene = {
    units: 'mm', name: 'Шкаф',
    modules: [{ id: 'skp-model', name: 'Модель' }],
    materials: [{ id: stockId, name: 'Дуб', kind: 'front', color: '#b7a680', thickness: 0, unit: 'м²' }],
    panels: [],
    groups: [{ id: 'skp-group-1', moduleId: 'skp-model', name: 'Корпус', parentId: undefined as string | undefined }],
    previewParts: [{
      id: partId, moduleId: 'skp-model', groupId: 'skp-group-1', name: 'Дверь',
      materialId: stockId, ...structuredClone(bounds), role: 'component', appearanceEditable: true,
    }],
    bounds,
  };
  const values = [0, 0, 0, .5, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
  const bytes = Buffer.alloc(96 + image.length);
  values.forEach((value, index) => bytes.writeFloatLE(value, 4 * index));
  image.copy(bytes, 96);
  const doc = {
    asset: { version: '2.0' },
    scene: 0, scenes: [{ nodes: [0] }],
    buffers: [{ byteLength: bytes.length, uri: undefined as string | undefined }],
    nodes: [
      { children: [1], extras: { groupId: 'skp-group-1' } },
      { mesh: 0, extras: { partId, materialId: stockId } },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, material: 0 }] }],
    materials: [{
      name: 'Дуб', extras: { materialId: stockId },
      pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: .7 },
    }],
    images: [{ bufferView: 3, mimeType: 'image/png', uri: undefined as string | undefined }],
    textures: [{ source: 0 }],
    accessors: [
      { type: 'VEC3', componentType: 5126, count: 3, bufferView: 0, min: [0, 0, 0], max: [.5, 1, 0] },
      { type: 'VEC3', componentType: 5126, count: 3, bufferView: 1, min: undefined, max: undefined },
      { type: 'VEC2', componentType: 5126, count: 3, bufferView: 2, min: undefined, max: undefined },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 36 },
      { buffer: 0, byteOffset: 72, byteLength: 24 },
      { buffer: 0, byteOffset: 96, byteLength: image.length },
    ],
  };
  return { scene, doc, bytes };
}

type Fixture = ReturnType<typeof fixture>;
function read(model: Fixture) {
  return readSkpPreview(Buffer.from(JSON.stringify(model.scene)), glb(model.doc, model.bytes));
}

const nativeHelpers = [
  { id: 'skp-point-4742', kind: 'point', positionMm: [1000, 3000, -2000] },
  { id: 'skp-guide-4740', kind: 'guide', positionMm: [1139.498361583704, 0, -1000], direction: [1, 0, 0] },
];
const emptyDocument = { asset: { version: '2.0' }, scene: 0, scenes: [{}] };

function helpersOnly() {
  return {
    units: 'mm', name: 'Разметка', modules: [{ id: 'skp-model', name: 'Модель' }],
    materials: [], panels: [], groups: [], previewParts: [],
    auxiliaryObjects: nativeHelpers,
    bounds: { min: [1000, 0, -2000], max: [1139.498361583704, 3000, -1000] },
  };
}

it('открывает вспомогательные объекты SKP с пустым GLB и сохраняет оси модели', () => {
  const scene = helpersOnly();
  const result = readSkpPreview(Buffer.from(JSON.stringify(scene)), glb(emptyDocument));
  expect(result).toMatchObject({
    auxiliaryObjects: nativeHelpers, bounds: scene.bounds, panels: [], previewParts: [], referenceView: { flipDepth: false },
  });
});

it('сохраняет вспомогательные объекты смешанной сцены вне состава деталей', () => {
  const model = fixture();
  const scene = { ...model.scene, auxiliaryObjects: nativeHelpers };
  const result = readSkpPreview(Buffer.from(JSON.stringify(scene)), glb(model.doc, model.bytes));
  expect(result.auxiliaryObjects).toEqual(nativeHelpers);
  expect(result.previewParts).toHaveLength(1);
  expect(result.bounds).toEqual(model.scene.bounds);
});

it('проверяет направление, габариты, идентификаторы и пустой GLB сцены разметки', () => {
  const scene = helpersOnly();
  const readHelpers = (value: object, doc = emptyDocument, bytes?: Buffer) =>
    readSkpPreview(Buffer.from(JSON.stringify(value)), glb(doc, bytes));
  expect(() => readHelpers({ ...scene, auxiliaryObjects: [] })).toThrow(/поля|габарит/iu);
  expect(() => readHelpers({ ...scene, auxiliaryObjects: [nativeHelpers[0], nativeHelpers[0]] })).toThrow();
  expect(() => readHelpers({ ...scene, auxiliaryObjects: [nativeHelpers[0], { ...nativeHelpers[1], direction: [0, 0, 0] }] })).toThrow();
  expect(() => readHelpers({ ...scene, bounds: { ...scene.bounds, max: [2000, 3000, -1000] } })).toThrow();
  expect(() => readHelpers(scene, emptyDocument, Buffer.alloc(0))).toThrow();
  const documentWithResources = { ...emptyDocument, images: [{ uri: 'https://example.test/texture.png' }] };
  expect(() => readHelpers(scene, documentWithResources)).toThrow();
  expect(() => readHelpers(scene, { ...emptyDocument, materials: [{ name: 'Лишний материал' }] })).toThrow();
  expect(() => readHelpers(scene, { ...emptyDocument, nodes: { unexpected: true } })).toThrow();
  expect(() => readHelpers(scene, { ...emptyDocument, scenes: [{ nodes: [] }] })).toThrow();
});

function appendScalar(model: Fixture, values: number[]) {
  const start = Math.ceil(model.bytes.length / 4) * 4;
  const count = values.length;
  const bytes = Buffer.alloc(start + 4 * count);
  model.bytes.copy(bytes);
  values.forEach((value, index) => bytes.writeFloatLE(value, start + 4 * index));
  model.bytes = bytes;
  model.doc.buffers[0].byteLength = bytes.length;
  const bufferView = model.doc.bufferViews.push({ buffer: 0, byteOffset: start, byteLength: 4 * count }) - 1;
  return model.doc.accessors.push({
    componentType: 5126, count, type: 'SCALAR', bufferView, min: undefined, max: undefined,
  }) - 1;
}

function projectiveFixture(q = [1, .6, .4]) {
  const model = fixture();
  if (q.length > 3) {
    let offset = 0;
    model.bytes = Buffer.concat(model.doc.bufferViews.map((view, index) => {
      const source = model.bytes.subarray(view.byteOffset, view.byteOffset + view.byteLength);
      const bytes = index < 3 ? Buffer.concat(Array<Buffer>(q.length / 3).fill(source)) : source;
      view.byteOffset = offset;
      view.byteLength = bytes.length;
      offset += bytes.length;
      return bytes;
    }));
    model.doc.accessors.forEach(accessor => { accessor.count = q.length; });
  }
  Object.assign(model.doc.meshes[0].primitives[0].attributes, { _PERO_Q: appendScalar(model, q) });
  return model;
}

function faceFixture(ids: number[], q?: number[]) {
  const model = projectiveFixture(q);
  Object.assign(model.doc.meshes[0].primitives[0].attributes, { _PERO_FACE: appendScalar(model, ids) });
  return model;
}

function lineFixture() {
  const model = fixture();
  const bounds = { min: [125, 0, -500], max: [625, 0, -500] };
  model.scene.bounds = bounds;
  Object.assign(model.scene.previewParts[0], { ...structuredClone(bounds), primitive: 'lines', appearanceEditable: false });
  Object.assign(model.doc.nodes[0], { translation: [.125, 0, -.5] });
  Object.assign(model.doc.meshes[0].primitives[0], { mode: 1, attributes: { POSITION: 0 } });
  Object.assign(model.doc.accessors[0], { count: 2, max: [.5, 0, 0] });
  return model;
}

function manufacturingFixture() {
  const bounds = { min: [0, 0, 0], max: [400, 250, 18] } satisfies Scene['bounds'];
  const board: Scene = { name: 'Проверенная плита SketchUp', units: 'mm', bounds,
    modules: [{ id: 'm', name: 'Изделие' }],
    materials: [{ id: 'stock', name: 'Контрольная плита', kind: 'component', color: '#b2a292', thickness: 0, unit: 'м²' },
      { id: 'band', name: 'Контрольная кромка', kind: 'component', color: '#536f65', thickness: 0, unit: 'шт' }],
    panels: [{ id: partId, name: 'Плита', moduleId: 'm', materialId: 'stock', role: 'loose', plane: 'xy',
      ...bounds, holes: [], edges: [] }],
  };
  const artifact = makeGlb(board);
  return { artifact, scene: { ...board, panels: [], groups: [], previewParts: [{ id: partId, name: 'Плита',
    moduleId: 'm', materialId: 'stock', role: 'component', appearanceEditable: true, ...bounds, production: {
      origin: [0, 0, 0], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], sizeMm: [400, 250, 18],
      allowanceMm: [5, 0, 0], grained: true,
      edges: [{ segmentIndex: 0, materialId: 'band', thicknessMm: 1, widthMm: 22, decrement: true },
        { segmentIndex: 1, materialId: 'band', thicknessMm: 1, widthMm: 22, decrement: true }],
    },
  }] } };
}

describe('проверка представления SketchUp', () => {
  it('передаёт плоскость сечения без изменения GLB и габаритов детали', () => {
    const model = fixture();
    const whole = read(model);
    const sectionPlane = { normal: [0, -1, 0], constantMm: 500, lineColor: '#000000', lineWidthPx: 3 };
    Object.assign(model.scene, { sectionPlane });
    const section = read(model);
    expect(section.sectionPlane).toEqual(sectionPlane);
    expect(section.bounds).toEqual(whole.bounds);
    expect(section.previewParts).toEqual(whole.previewParts);
    expect(section.panels).toEqual(whole.panels);
  });

  it('передаёт сохранённый цвет заливки отдельно от цвета линии', () => {
    const model = fixture();
    const whole = read(model);
    const sectionPlane = { normal: [0, -1, 0], constantMm: 500, lineColor: '#ABCDEF', lineWidthPx: 5,
      fillColor: '#FEDCBA' };
    Object.assign(model.scene, { sectionPlane });
    const { sectionPlane: section, ...preview } = read(model);
    expect(section).toEqual(sectionPlane);
    expect(preview).toEqual(whole);
  });

  it('сохраняет плоскость сечения группы и исходные габариты её детали', () => {
    const model = fixture();
    const whole = read(model);
    const groupSectionPlanes = [{ groupId: 'skp-group-1', normal: [0, -1, 0],
      constantMm: 500, lineColor: '#000000', lineWidthPx: 3 }];
    Object.assign(model.scene, { groupSectionPlanes });
    const { groupSectionPlanes: sections, ...preview } = read(model);
    expect(sections).toEqual(groupSectionPlanes);
    expect(preview).toEqual(whole);
  });

  it.each([{ label: 'повторную плоскость группы', groupIds: ['skp-group-1', 'skp-group-1'] },
    { label: 'плоскость отсутствующей группы', groupIds: ['unknown'] }])(
    'отклоняет $label', ({ groupIds }) => {
      const model = fixture();
      Object.assign(model.scene, { groupSectionPlanes: groupIds.map(groupId => ({
        groupId, normal: [0, -1, 0], constantMm: 500, lineColor: '#000000', lineWidthPx: 3,
      })) });
      expect(() => read(model)).toThrow('Некорректная группа вложенного сечения.');
    });

  it.each([
    { name: 'вложенное', sectionPlane: undefined },
    { name: 'совместное', sectionPlane: { normal: [0, 0, 1], constantMm: 300, lineColor: '#222222',
      lineWidthPx: 3, fillColor: '#26AB59' } },
  ])('сохраняет $name сечение с заливкой и исходную геометрию', ({ sectionPlane }) => {
    const model = fixture();
    const whole = read(model);
    const groupSectionPlanes = [{ groupId: 'skp-group-1', normal: [0, -1, 0], constantMm: 500,
      lineColor: '#000000', lineWidthPx: 3, fillColor: '#26AB59' }];
    Object.assign(model.scene, { sectionPlane, groupSectionPlanes });
    const { sectionPlane: root, groupSectionPlanes: scopes, ...preview } = read(model);
    expect(root).toEqual(sectionPlane);
    expect(scopes).toEqual(groupSectionPlanes);
    expect(preview).toEqual(whole);
  });

  it.each([{ normal: [0, 0, 0] }, { normal: [0, 2, 0] }, { constantMm: Number.NaN },
    { lineColor: 'red' }, { lineWidthPx: -1 }, { lineWidthPx: 0.5 }, { fill: true },
    { fillColor: 'orange' }, { fillColor: '#FEDCBAFF' }])(
    'отклоняет неподтверждённые параметры сечения %j', patch => {
      const model = fixture();
      Object.assign(model.scene, { sectionPlane: {
        normal: [0, -1, 0], constantMm: 500, lineColor: '#000000', lineWidthPx: 3, ...patch,
      } });
      expect(() => read(model)).toThrow('Не удалось проверить 3D-модель SketchUp');
    });

  it('передаёт подтверждённую плиту OpenCutList в ведомость и раскрой с исходным ID', () => {
    const { artifact, scene } = manufacturingFixture();
    for (const edge of scene.previewParts[0].production.edges) Object.assign(edge, { lengthIncreaseMm: 2 });
    const result = readSkpPreview(Buffer.from(JSON.stringify(scene)), artifact);
    expect(result.previewParts).toHaveLength(0);
    expect(result.panels[0]).toMatchObject({ id: partId, materialId: 'stock', frame: { width: 400, height: 250, thickness: 18 },
      edges: [{ contourIndex: 0, segmentIndex: 0, materialId: 'band', thickness: 1, width: 22, cutLengthIncreaseMm: 2 },
        { contourIndex: 0, segmentIndex: 1, materialId: 'band', thickness: 1, width: 22, cutLengthIncreaseMm: 2 }] });
    expect(calculateProductionSheet(result).totals).toMatchObject({ edgeLengthMm: 650, edgeCutLengthMm: 654 });
    expect(result.referenceView?.flipDepth).toBe(false);
    const cutting = createCuttingSource(result);
    expect(cutting.parts[0]).toMatchObject({ partId, widthMm: 405, heightMm: 249,
      thicknessMm: 18, grain: 'u' });
    const settings = { kerfMm: 3, allowanceMm: 0, trimMm: 0, minOffcutMm: 100, grainByPart: {},
      stock: [{ id: 'stock-1', label: 'Лист', kind: 'sheet' as const, materialId: 'stock',
        thicknessMm: 18, widthMm: 260, heightMm: 460, quantity: 1, grain: 'x' as 'x' | 'y' }] };
    expect(planCutting(cutting, settings).unplacedPartIds).toEqual([partId]);
    settings.stock[0].grain = 'y';
    expect(planCutting(cutting, settings).unplacedPartIds).toEqual([]);
  });

  it('сохраняет подтверждённый ноль и геометрию со старым или неподтверждённым припуском', () => {
    const { artifact, scene } = manufacturingFixture();
    const legacy = readSkpPreview(Buffer.from(JSON.stringify(scene)), artifact);
    expect(calculateProductionSheet(legacy).totals).not.toHaveProperty('edgeCutLengthMm');

    const [first, second] = scene.previewParts[0].production.edges;
    Object.assign(first, { lengthIncreaseMm: 0 });
    Object.assign(second, { lengthIncreaseMm: '2mm' });
    const mixed = readSkpPreview(Buffer.from(JSON.stringify(scene)), artifact);
    expect(mixed.panels[0].edges[0].cutLengthIncreaseMm).toBe(0);
    expect(mixed.panels[0].edges[1]).not.toHaveProperty('cutLengthIncreaseMm');
    expect(createCuttingSource(mixed)).toEqual(createCuttingSource(legacy));
    expect(calculateProductionSheet(mixed).totals).not.toHaveProperty('edgeCutLengthMm');
  });

  it('отклоняет повёрнутую систему панели, расходящуюся с сохранённой GLB', () => {
    const { artifact, scene } = manufacturingFixture();
    scene.previewParts[0].production.axes = [[0, 1, 0], [-1, 0, 0], [0, 0, 1]];
    expect(() => readSkpPreview(Buffer.from(JSON.stringify(scene)), artifact)).toThrow(/поля|габарит/iu);
  });

  it('сверяет габариты отдельного отрезка после группового смещения', () => {
    const model = lineFixture();
    const result = read(model);
    expect(result.panels).toEqual([]);
    expect(result.previewParts).toEqual(model.scene.previewParts);
    expect(result.bounds).toEqual({ min: [125, 0, -500], max: [625, 0, -500] });
  });

  it.each([
    ['неподтверждённый тип детали', (m: Fixture) => { Object.assign(m.scene.previewParts[0], { primitive: undefined }); }],
    ['заменяемую отделку линий', (m: Fixture) => { m.scene.previewParts[0].appearanceEditable = true; }],
    ['атрибуты поверхности у отрезков', (m: Fixture) => { m.doc.meshes[0].primitives[0].attributes.NORMAL = 1; }],
    ['непарные вершины', (m: Fixture) => { Object.assign(m.doc.accessors[0], { count: 3, max: [.5, 1, 0] }); }],
    ['отрезок с совпадающими концами', (m: Fixture) => {
      m.bytes.writeFloatLE(0, 12);
      m.doc.accessors[0].max = [0, 0, 0];
    }],
    ['несогласованное смещение', (m: Fixture) => { Object.assign(m.doc.nodes[0], { translation: [.5, 0, 0] }); }],
  ])('отклоняет %s в представлении отрезков', (_label, damage) => {
    const model = lineFixture();
    damage(model);
    expect(() => read(model)).toThrow();
  });

  it('принимает допустимое конвертером число групп, узлов и вариантов материалов', () => {
    const model = fixture();
    for (let n = 2; n <= 6_000; n++) {
      const id = 'skp-group-' + n;
      model.scene.groups.push({ id, moduleId: 'skp-model', name: id, parentId: undefined });
      model.doc.scenes[0].nodes.push(model.doc.nodes.length);
      model.doc.nodes.push({ children: [], extras: { groupId: id } });
    }
    const original = model.doc.materials[0];
    for (let n = 1; n <= 4_096; n++) {
      const id = 'skp-material-' + n;
      model.scene.materials.push({ ...model.scene.materials[0], id });
      model.doc.materials.push({ ...original, extras: { materialId: id } }, { ...original, extras: { materialId: id } });
    }
    const scene = read(model);
    expect(scene.groups).toHaveLength(6_000);
    expect(scene.materials).toHaveLength(4_097);
  });

  it('принимает плоскую деталь с нормалями, UV, группой и вложенной текстурой', () => {
    const model = fixture();
    const scene = read(model);
    expect(scene.previewParts).toEqual(model.scene.previewParts);
    expect(scene.bounds).toEqual(model.scene.bounds);
    expect(scene.panels).toEqual([]);
  });

  it('принимает конечный проективный знаменатель с одинаковым знаком внутри треугольника', () => {
    for (const q of [[1, .6, .4], [-1, -.6, -.4]] as const) {
      const model = projectiveFixture([...q]);
      const scene = read(model);
      expect(scene.previewParts).toEqual(model.scene.previewParts);
      expect(scene.bounds).toEqual(model.scene.bounds);
    }
  });

  it('принимает общую сторону проекции и аффинный треугольник в одном примитиве', () => {
    const model = faceFixture([2 ** 24, 2 ** 24, 2 ** 24, 2 ** 24, 2 ** 24, 2 ** 24, 0, 0, 0],
      [1, .6, .4, .6, .4, .2, 1, 1, 1]);
    expect(read(model).previewParts).toEqual(model.scene.previewParts);
  });

  it.each([
    [1, 1, 2], [.5, .5, .5], [-1, -1, -1], [16_777_218, 16_777_218, 16_777_218],
    [Infinity, Infinity, Infinity], [NaN, NaN, NaN],
  ])('отклоняет недопустимые идентификаторы стороны %s, %s, %s', (a, b, c) => {
    expect(() => read(faceFixture([a, b, c]))).toThrow(/идентификатор.*грани/iu);
  });

  it('отклоняет нулевую сторону у проективного треугольника', () => {
    const model = faceFixture([1, 1, 1, 0, 0, 0], [1, .6, .4, 1, .8, 1]);
    expect(() => read(model)).toThrow(/Аффинный треугольник/u);
    expect(() => read(faceFixture([0, 0, 0], [1, 1, 1]))).toThrow(/отсутствует ненулевой идентификатор/u);
  });

  it('отклоняет сторону грани без знаменателя или с несовместимым буфером', () => {
    const withoutQ = faceFixture([1, 1, 1]);
    Object.assign(withoutQ.doc.meshes[0].primitives[0].attributes, { _PERO_Q: undefined });
    expect(() => read(withoutQ)).toThrow(/без знаменателя/u);
    for (const patch of [{ componentType: 5123 }, { type: 'VEC2' }, { count: 2 }]) {
      const model = faceFixture([1, 1, 1]);
      Object.assign(model.doc.accessors[4], patch);
      expect(() => read(model)).toThrow();
    }
  });

  it.each([NaN, Infinity, 0, -0.5, 1e-10, 1e8])('отклоняет недопустимый знаменатель %s', invalid => {
    expect(() => read(projectiveFixture([1, invalid, .4]))).toThrow();
  });

  it.each([
    { type: 'VEC2' }, { componentType: 5123 }, { count: 2 },
  ])('отклоняет несовместимый буфер знаменателя %j', patch => {
    const model = projectiveFixture();
    Object.assign(model.doc.accessors[3], patch);
    expect(() => read(model)).toThrow();
  });

  it('отклоняет знаменатель без UV или с посторонним атрибутом GLB', () => {
    const missingUv = projectiveFixture();
    Object.assign(missingUv.doc.meshes[0].primitives[0].attributes, { TEXCOORD_0: undefined });
    expect(() => read(missingUv)).toThrow();
    const unknownAttribute = projectiveFixture();
    Object.assign(unknownAttribute.doc.meshes[0].primitives[0].attributes, { _UNSUPPORTED: 3 });
    expect(() => read(unknownAttribute)).toThrow();
  });

  it('проверяет карту материала и диапазон UV у проективного примитива', () => {
    const missingTexture = projectiveFixture();
    Object.assign(missingTexture.doc.materials[0].pbrMetallicRoughness, { baseColorTexture: undefined });
    expect(() => read(missingTexture)).toThrow(/карты материала/u);
    const invalidUv = projectiveFixture();
    invalidUv.bytes.writeFloatLE(1e20, invalidUv.doc.bufferViews[2].byteOffset);
    expect(() => read(invalidUv)).toThrow(/Координаты проективной текстуры/u);
  });

  it('принимает авторский размер SketchUp с исходной подписью и сверяет мировые точки', () => {
    const model = fixture();
    const dimension = { id: 'skp-dimension-91', source: 'skp', kind: 'linear',
      start: [0, 0, 0], end: [500, 0, 0], lineStart: [0, -20, 0], lineEnd: [500, -20, 0],
      valueMm: 500, label: 'Проём', labelPosition: [250, -20, 0] };
    Object.assign(model.scene, { authoredDimensions: [dimension] });
    expect(read(model).authoredDimensions).toEqual([dimension]);
    Object.assign(model.scene, { authoredDimensions: [{ ...dimension, valueMm: 700 }] });
    expect(() => read(model)).toThrow(/размер/iu);
    Object.assign(model.scene, { authoredDimensions: [dimension, dimension] });
    expect(() => read(model)).toThrow(/идентификатор/iu);
  });

  it('сохраняет геометрию стекла без разрешения заменять его декор', () => {
    const model = fixture();
    model.scene.materials[0].name = 'Стекло';
    expect(read(model).previewParts?.[0].appearanceEditable).toBe(false);
  });

  it('сверяет границы индексированной детали после смещения группы', () => {
    const model = fixture();
    const end = Math.ceil(model.bytes.length / 4) * 4;
    const indexed = Buffer.alloc(end + 6);
    model.bytes.copy(indexed);
    for (let index = 0; index < 3; index++) indexed.writeUInt16LE(index, end + 2 * index);
    model.bytes = indexed;
    model.doc.buffers[0].byteLength = indexed.length;
    model.doc.bufferViews.push({ buffer: 0, byteOffset: end, byteLength: 6 });
    model.doc.accessors.push({ componentType: 5123, count: 3, type: 'SCALAR', bufferView: 4, min: undefined, max: undefined });
    Object.assign(model.doc.meshes[0].primitives[0], { indices: 3 });
    Object.assign(model.doc.nodes[0], { translation: [.125, 0, -.5] });
    model.scene.bounds = { min: [125, 0, -500], max: [625, 1000, -500] };
    Object.assign(model.scene.previewParts[0], structuredClone(model.scene.bounds));
    expect(read(model).bounds).toEqual(model.scene.bounds);
    indexed.writeUInt16LE(4, end);
    expect(() => read(model)).toThrow();
  });

  it.each([
    ['повтор детали', (m: Fixture) => m.scene.previewParts.push(structuredClone(m.scene.previewParts[0]))],
    ['пропавший материал', (m: Fixture) => { m.scene.previewParts[0].materialId = 'missing'; }],
    ['циклическую группу', (m: Fixture) => { m.scene.groups[0].parentId = m.scene.groups[0].id; }],
    ['несогласованные габариты модели', (m: Fixture) => { m.scene.bounds.max[0] = 900; }],
    ['несовпадающий размер сетки', (m: Fixture) => { m.scene.bounds.max[0] = m.scene.previewParts[0].max[0] = 900; }],
    ['несопоставленный узел', (m: Fixture) => { m.doc.nodes[1].extras.partId = 'skp-part/other'; }],
    ['отключённую сетку', (m: Fixture) => { m.doc.nodes[0].children = []; }],
    ['отсутствующий UV-буфер', (m: Fixture) => { m.doc.accessors[2].bufferView = 19; }],
    ['выход изображения за буфер', (m: Fixture) => { m.doc.bufferViews[3].byteLength += 10; }],
    ['внешний буфер', (m: Fixture) => { m.doc.buffers[0].uri = 'geometry.bin'; }],
    ['внешнюю текстуру', (m: Fixture) => { m.doc.images[0].uri = 'preview.png'; }],
    ['неподдерживаемое расширение', (m: Fixture) => { Object.assign(m.doc, { extensionsRequired: ['KHR_draco_mesh_compression'] }); }],
    ['нечисловую координату', (m: Fixture) => { m.bytes.writeFloatLE(NaN, 0); }],
  ])('отклоняет %s', (_label, damage) => {
    const model = fixture();
    damage(model);
    expect(() => read(model)).toThrow();
  });
});
