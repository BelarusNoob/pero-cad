import { describe, expect, it } from 'vitest';
import { readSkpPreview } from '../src/skp-preview.js';

const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN7kAAAAASUVORK5CYII=', 'base64');
const partId = 'skp-part/1.2';
const stockId = 'skp-material-0';

function glb(doc: object, bytes: Buffer) {
  const json = Buffer.from(JSON.stringify(doc));
  const jsonLength = Math.ceil(json.length / 4) * 4;
  const binLength = Math.ceil(bytes.length / 4) * 4;
  const out = Buffer.alloc(28 + jsonLength + binLength);
  out.write('glTF', 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(jsonLength, 12);
  out.write('JSON', 16);
  out.fill(32, 20, 20 + jsonLength);
  json.copy(out, 20);
  out.writeUInt32LE(binLength, 20 + jsonLength);
  out.write('BIN\u0000', 24 + jsonLength, 'latin1');
  bytes.copy(out, 28 + jsonLength);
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

describe('проверка представления SketchUp', () => {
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
