import { describe, expect, it } from 'vitest';
import { createSketchProjection } from '../src/approval-sketch-projection.js';
import { createAssemblyDocumentPlan, renderAssemblyViewSvg } from '../src/assembly-documents.js';
import type { B3dViewMesh } from '../src/b3d-view-mesh.js';
import { accessorLayout, glbParts, glbTriangles, readGlbArtifact, type GlbArtifact } from '../src/glb-artifact.js';
import { makeGlb } from '../src/glb.js';
import { calculateProductionSheet } from '../src/production-sheet.js';
import type { Scene } from '../src/spec.js';
import { verifyGlbParts } from '../src/verify-glb.js';

function base(): Scene {
  return {
    name: 'Панель и полигональная деталь', units: 'mm', bounds: { min: [0, 0, -80], max: [1200, 105, 18] },
    modules: [{ id: 'm', name: 'Изделие' }],
    groups: [{ id: 'outer', moduleId: 'm', name: 'Группа' },
      { id: 'inner', moduleId: 'm', parentId: 'outer', name: 'Вложенная группа' }],
    materials: [
      { id: 'panel', name: 'Панель', color: '#b59a79', kind: 'board', thickness: 18, unit: 'м²' },
      { id: 'layer-one', name: 'Светлый участок', color: '#f0d7b6', kind: 'component', thickness: 0, unit: 'шт' },
      { id: 'layer-two', name: 'Тёмный участок', color: '#43301b', kind: 'component', thickness: 0, unit: 'шт' },
    ],
    panels: [
      { id: 'panel-one', moduleId: 'm', groupId: 'inner', materialId: 'panel', name: 'Полка', role: 'shelf',
        plane: 'xy', min: [0, 0, 0], max: [200, 45, 18], holes: [], edges: [] },
    ],
    previewParts: [
      { id: 'part-native', moduleId: 'm', groupId: 'inner', materialId: 'layer-one', name: 'Нативная деталь',
        role: 'component', min: [1170, 45, -80], max: [1200, 105, -70], appearanceEditable: false },
    ],
  };
}

function nativeMesh(): B3dViewMesh {
  const normal = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const uv = new Float32Array([0, 0, 1, 0, 0, 0.5]);
  return {
    id: 'part-native',
    frame: { origin: [1200, 45, -80], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2] },
    primitives: [
      { name: 'Лицевая сетка', materialId: 'layer-one',
        positions: new Float32Array([999, 0, 0, 0, 0.06, 0, 0, 0, 0.03, 0, -999]).subarray(1, 10), normals: normal, uv },
      { name: 'Обратная сетка', materialId: 'layer-two',
        positions: new Float32Array([0, 0, .01, .06, 0, .01, 0, .03, .01]), normals: normal, uv },
    ],
    edges: new Float32Array([0, 0, 0, 0.06, 0, 0, 0.06, 0, 0, 0, 0.03, 0]),
  };
}

function floats(asset: ReturnType<typeof readGlbArtifact>, accessor: number, components: 2 | 3) {
  const { entry, at, stride } = accessorLayout(asset, accessor, components * 4);
  return Array.from({ length: entry.count }, (_, vertex) => Array.from({ length: components },
    (_, axis) => asset.bytes.readFloatLE(at + vertex * stride + axis * 4))).flat();
}

function alteredGlb(glb: Buffer, change: (doc: GlbArtifact['doc']) => void) {
  const { doc, start } = readGlbArtifact(glb);
  change(doc);
  const content = Buffer.from(JSON.stringify(doc));
  const json = Buffer.alloc(Math.ceil(content.length / 4) * 4, 32);
  content.copy(json);
  const header = Buffer.from(glb.subarray(0, 20));
  const binary = glb.subarray(start - 8);
  header.writeUInt32LE(header.length + json.length + binary.length, 8);
  header.writeUInt32LE(json.length, 12);
  return Buffer.concat([header, json, binary]);
}

function matrixFixture() {
  const scene = base();
  const native = nativeMesh();
  const guide: B3dViewMesh = {
    id: 'guide', frame: { origin: [2000, 0, 0], rotation: [0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)] },
    primitives: [], lineMaterialId: 'layer-one',
    edges: new Float32Array([0, .04, 0, .04, 0, 0, .01, .03, 0, .02, .02, 0, .02, .02, 0, .03, .01, 0]),
  };
  scene.groups!.push({ id: 'guide-group', moduleId: 'm', name: 'Вложенный контур', parentId: 'outer' });
  const span = 40 * Math.SQRT1_2;
  scene.previewParts!.push({ ...scene.previewParts![0], id: guide.id, name: 'Справочная линия', groupId: 'guide-group',
    primitive: 'lines', min: [2100 - span, 200 + span, 300], max: [2100 + span, 200 + span, 300] });
  const glb = alteredGlb(makeGlb(scene, undefined, [native, guide]), doc => {
    const nodeIndex = doc.nodes.findIndex(node => node.extras?.partId === guide.id);
    const group = doc.nodes.find(node => node.children?.includes(nodeIndex))!;
    group.translation = [.1, .2, .3];
  });
  return { scene, glb };
}

describe('Сверка GLB в матрице БАЗИС', () => {
  it('проверяет панель, сетку и повёрнутую вложенную линию вне габарита изделия по явному запросу', () => {
    const { scene, glb } = matrixFixture();
    expect(() => verifyGlbParts(glb, scene)).toThrow();
    expect(() => verifyGlbParts(glb, scene, { includePreviewParts: true })).not.toThrow();
  });

  it('отклоняет сдвиг вложенного контура при прежних метаданных сцены', () => {
    const { scene, glb } = matrixFixture();
    const moved = alteredGlb(glb, doc => {
      const guide = doc.nodes.findIndex(node => node.extras?.partId === 'guide');
      doc.nodes.find(node => node.children?.includes(guide))!.translation = [.1, .201, .3];
    });
    expect(() => verifyGlbParts(moved, scene, { includePreviewParts: true })).toThrow(/габариты детали «guide»/u);
  });

  it('отклоняет повторы ID между панелью и справочной геометрией', () => {
    const { scene, glb } = matrixFixture();
    scene.previewParts!.push({ ...scene.previewParts![0], id: scene.panels[0].id });
    expect(() => verifyGlbParts(glb, scene, { includePreviewParts: true })).toThrow(/Повторяется ID детали/u);
  });

  it.each(['part-native', 'panel-one'])('отклоняет подмену треугольников линиями у детали %s', partId => {
    const { scene, glb } = matrixFixture();
    const wrongMode = alteredGlb(glb, doc => {
      const node = doc.nodes.find(node => node.extras?.partId === partId)!;
      doc.meshes[node.mesh!].primitives[0].mode = 1;
    });
    expect(() => verifyGlbParts(wrongMode, scene, { includePreviewParts: true })).toThrow(/Некорректная сетка/u);
  });

  it.each([
    ['треугольники вместо линий', (doc: GlbArtifact['doc'], primitive: GlbArtifact['doc']['meshes'][number]['primitives'][number]) => { primitive.mode = 4; }],
    ['нечётное число вершин', (doc: GlbArtifact['doc'], primitive: GlbArtifact['doc']['meshes'][number]['primitives'][number]) => {
      doc.accessors[primitive.attributes.POSITION].count = 5;
    }],
    ['индексы линии', (doc: GlbArtifact['doc'], primitive: GlbArtifact['doc']['meshes'][number]['primitives'][number]) => {
      primitive.indices = primitive.attributes.POSITION;
    }],
  ])('отклоняет %s у справочного контура', (_name, change) => {
    const { scene, glb } = matrixFixture();
    const malformed = alteredGlb(glb, doc => {
      const guide = doc.nodes.find(node => node.extras?.partId === 'guide')!;
      change(doc, doc.meshes[guide.mesh!].primitives[0]);
    });
    expect(() => verifyGlbParts(malformed, scene, { includePreviewParts: true })).toThrow(/Некорректные отрезки/u);
  });
});

describe('GLB нативных сеток БАЗИС', () => {
  it('пишет вспомогательный контур как отрезки GLB в повёрнутой группе', () => {
    const scene = base();
    scene.previewParts![0].primitive = 'lines';
    const outline = { ...nativeMesh(), primitives: [], lineMaterialId: 'layer-one' };
    const asset = readGlbArtifact(makeGlb(scene, undefined, [outline]));
    const native = asset.doc.nodes.find(node => node.extras?.partId === outline.id)!;
    const [primitive] = asset.doc.meshes[native.mesh!].primitives;
    expect(primitive.mode).toBe(1);
    expect(Object.keys(primitive.attributes)).toEqual(['POSITION']);
    expect(asset.doc.materials[primitive.material].extras?.materialId).toBe('layer-one');
    expect(native.translation).toEqual([1.2, 0.045, -0.08]);
    expect(native.rotation).toEqual(outline.frame.rotation);
    expect(native.extras).not.toHaveProperty('peroNativeEdges');
    expect(floats(asset, primitive.attributes.POSITION, 3)).toEqual([...outline.edges]);
    expect(() => makeGlb(scene, undefined, [{ ...outline, edges: new Float32Array() }])).toThrow();
    expect(() => makeGlb(scene, undefined, [{ ...outline, lineMaterialId: 'layer-two' }])).toThrow();
    expect(() => makeGlb(base(), undefined, [outline])).toThrow();
  });

  it('сохраняет подтверждённые габариты эскиза и не включает вспомогательные линии в производственные документы', () => {
    const scene = base();
    scene.previewParts![0].primitive = 'lines';
    scene.previewParts![0].source = 'b3d';
    const outline = { ...nativeMesh(), primitives: [], lineMaterialId: 'layer-one' };
    const artifact = makeGlb(scene, undefined, [outline]);
    const [scope] = createAssemblyDocumentPlan(scene).scopes;
    expect(scope.partIds).toEqual(['panel-one']);
    expect(renderAssemblyViewSvg(scene, artifact, scope, scope.views[0], { id: 'check', number: 1 }))
      .toContain('Деталей на виде 1');
    expect(calculateProductionSheet(scene)).toMatchObject({ status: 'ready', nonPanelCount: 0 });
    expect(createSketchProjection(scene, artifact).views[0].autoDimensions.map(mark => mark.id))
      .toEqual(['overall-width', 'overall-height']);

    scene.unresolvedB3dSectionFill = 1;
    expect(createAssemblyDocumentPlan(scene).geometryNotes).toEqual(['Тела с неподтверждённой заливкой сечения — 1.']);
    expect(createSketchProjection(scene, artifact).views[0].autoDimensions).toEqual([]);
  });

  it('сохраняет номер видимой детали при исключении предшествующего опорного контура из сборки', () => {
    const scene = base();
    scene.previewParts![0].source = 'b3d';
    const native = nativeMesh();
    const guide = { ...native, id: 'guide', primitives: [], lineMaterialId: 'layer-one' };
    scene.previewParts!.unshift({ ...scene.previewParts![0], id: guide.id, name: 'Опорная линия', primitive: 'lines' });
    const bytes = makeGlb(scene, undefined, [guide, native]);
    const [scope] = createAssemblyDocumentPlan(scene).scopes;
    expect(scope.partIds).toEqual(['panel-one', native.id]);
    const svg = renderAssemblyViewSvg(scene, bytes, scope, scope.views[0], { id: 'labels', number: 1 });
    expect(svg).toContain('<title>Нативная деталь · 3</title>');
    expect(svg).not.toContain('SketchUp');
  });

  it('пишет независимые треугольники, UV и рёбра в локальных координатах с полным деревом детали', () => {
    const native = nativeMesh();
    const asset = readGlbArtifact(makeGlb(base(), undefined, [native]));
    const { meshes, materials } = asset.doc;
    const nodes = asset.doc.nodes as ((typeof asset.doc.nodes)[number] & { name: string })[];
    const nodeIndex = nodes.findIndex(node => node.extras?.partId === native.id);
    expect(nodeIndex).toBeGreaterThan(-1);
    const node = nodes[nodeIndex];
    expect(node.translation).toEqual([1.2, 0.045, -0.08]);
    expect(node.rotation).toEqual(native.frame.rotation);
    expect(nodes.find(item => item.name === 'Вложенная группа')?.children).toContain(nodeIndex);
    const outer = nodes.find(item => item.name === 'Группа');
    expect(outer?.children?.map(child => nodes[child].name)).toEqual(['Вложенная группа']);
    const mesh = meshes[node.mesh!];
    expect(mesh.primitives).toHaveLength(2);
    for (const [index, primitive] of mesh.primitives.entries()) {
      const source = native.primitives[index];
      expect(primitive.mode).toBe(4);
      expect(materials[primitive.material].extras?.materialId).toBe(source.materialId);
      expect((primitive as { extras?: Record<string, unknown> }).extras?.sourceName).toBe(source.name);
      expect(floats(asset, primitive.attributes.POSITION, 3)).toEqual(Array.from(source.positions));
      expect(floats(asset, (primitive.attributes as Record<string, number>).NORMAL, 3)).toEqual(Array.from(source.normals));
      expect(floats(asset, (primitive.attributes as Record<string, number>).TEXCOORD_0, 2)).toEqual(Array.from(source.uv));
    }
    const edge = (node.extras as Record<string, unknown>).peroNativeEdges;
    if (typeof edge !== 'number') throw Error('Нет буфера нативных рёбер.');
    expect(floats(asset, edge, 3)).toEqual(Array.from(native.edges));
    expect(mesh.primitives.every(primitive => !Object.values(primitive.attributes).includes(edge))).toBe(true);
    const parts = [...glbParts(asset)];
    expect(parts.map(part => part.id).sort()).toEqual(['panel-one', 'part-native']);
    const transformed = glbTriangles(asset, parts.find(part => part.id === native.id)!).next().value!;
    expect(transformed[0]).toEqual([1200, 45, -80]);
    expect(transformed[1][1]).toBeCloseTo(105, 4);
    expect(transformed[2][0]).toBeCloseTo(1170, 4);
  });

  it('помечает отсутствие исходных рёбер только у нативной сетки', () => {
    const native = { ...nativeMesh(), edges: new Float32Array() };
    const { doc } = readGlbArtifact(makeGlb(base(), undefined, [native]));
    expect(doc.nodes.find(node => node.extras?.partId === native.id)?.extras).toMatchObject({ peroNativeEdges: null });
    expect(doc.nodes.find(node => node.extras?.partId === 'panel-one')?.extras).not.toHaveProperty('peroNativeEdges');
  });

  it('отклоняет чужую сетку, некорректное положение и неверные массивы атрибутов', () => {
    const native = nativeMesh();
    const scene = base();
    expect(() => makeGlb(scene, undefined, [{ ...native, id: 'foreign-part' }])).toThrow();
    expect(() => makeGlb(scene, undefined, [{ ...native, frame: { ...native.frame, rotation: [0, 0, 0, 0] } }])).toThrow();
    expect(() => makeGlb(scene, undefined, [{ ...native, edges: new Float32Array(3) }])).toThrow();
    const [first, ...others] = native.primitives;
    const badUvs = { ...first, uv: new Float32Array([0, 1]) };
    expect(() => makeGlb(scene, undefined, [{ ...native, primitives: [badUvs, ...others] }])).toThrow();
    const invalid = { ...first, positions: first.positions.slice() };
    invalid.positions[0] = NaN;
    expect(() => makeGlb(scene, undefined, [{ ...native, primitives: [invalid, ...others] }])).toThrow();
  });

  it('ограничивает выход GLB для B3D до сборки большого буфера', () => {
    const native = nativeMesh();
    const positions = new Float32Array(4_000_005);
    const primitive = { name: 'Превышение лимита', materialId: 'layer-one', positions, normals: positions,
      uv: positions.subarray(0, positions.length / 3 * 2) };
    const large = { ...native, primitives: [primitive, primitive, primitive] };
    expect(() => makeGlb(base(), undefined, [large])).toThrow(/96 МиБ/u);
  });

  it('сохраняет старый GLB аналитических деталей при пустом списке нативных сеток', () => {
    const scene = { ...base(), previewParts: undefined };
    expect(makeGlb(scene, undefined, []).equals(makeGlb(scene))).toBe(true);
    const onlyNative = readGlbArtifact(makeGlb({ ...base(), panels: [] }, undefined, [nativeMesh()]));
    expect([...glbParts(onlyNative)].map(part => part.id)).toEqual(['part-native']);
  });

  it('использует одну каталоговую сетку и буфер рёбер у двух узлов с разными положениями', () => {
    const first = nativeMesh();
    const second: B3dViewMesh = { ...first, id: 'part-catalog-repeat',
      frame: { origin: [60, 200, 31], rotation: [0, 0, 0, 1] } };
    const scene = base();
    scene.previewParts!.push({ ...scene.previewParts![0], id: second.id, name: 'Второй экземпляр', groupId: 'outer' });
    const asset = readGlbArtifact(makeGlb(scene, undefined, [first, second]));
    const original = readGlbArtifact(makeGlb(base(), undefined, [first]));
    const nodeA = asset.doc.nodes.find(node => node.extras?.partId === first.id)!;
    const nodeB = asset.doc.nodes.find(node => node.extras?.partId === second.id)!;
    expect(nodeA.mesh).toBe(nodeB.mesh);
    const edge = (nodeA.extras as Record<string, unknown>).peroNativeEdges;
    expect(typeof edge).toBe('number');
    expect(nodeB.extras).toHaveProperty('peroNativeEdges', edge);
    expect(asset.doc.buffers[0].byteLength).toBe(original.doc.buffers[0].byteLength);
    expect(nodeB.translation).toEqual([0.06, 0.2, 0.031]);
    expect(nodeB.rotation).toEqual(second.frame.rotation);
    const parts = [...glbParts(asset)];
    expect(glbTriangles(asset, parts.find(part => part.id === first.id)!).next().value![0]).toEqual([1200, 45, -80]);
    expect(glbTriangles(asset, parts.find(part => part.id === second.id)!).next().value![0]).toEqual([60, 200, 31]);
    expect(() => makeGlb(scene, undefined, [first, { ...second, frame: { ...second.frame, rotation: [0, 0, 0, 0] } }]))
      .toThrow(/положение/u);
  });

  it('различает самостоятельные массивы треугольников и рёбер', () => {
    const first = nativeMesh();
    const differentEdges = { ...first, id: 'different-edges', edges: first.edges.slice() };
    const differentTriangles = { ...first, id: 'different-triangles', primitives: [...first.primitives] };
    const scene = base();
    scene.previewParts!.push(...[differentEdges, differentTriangles].map(mesh => ({ ...scene.previewParts![0], id: mesh.id })));
    const { doc } = readGlbArtifact(makeGlb(scene, undefined, [first, differentEdges, differentTriangles]));
    const [nodeA, nodeB, nodeC] = [first, differentEdges, differentTriangles].map(mesh =>
      doc.nodes.find(node => node.extras?.partId === mesh.id)!);
    expect(nodeB.mesh).toBe(nodeA.mesh);
    expect(nodeC.mesh).not.toBe(nodeA.mesh);
    const [edgeA, edgeB, edgeC] = [nodeA, nodeB, nodeC].map(node => (node.extras as Record<string, unknown>).peroNativeEdges);
    expect(edgeB).not.toBe(edgeA);
    expect(edgeC).toBe(edgeA);
  });

  it('включает в лимит бинарные данные каталога один раз на все экземпляры', () => {
    const mesh = nativeMesh();
    const { positions, normals, uv } = mesh.primitives[0];
    const repeated = (values: Float32Array) => {
      const buffer = new Float32Array(values.length * 1000);
      for (let offset = 0; offset < buffer.length; offset += values.length) buffer.set(values, offset);
      return buffer;
    };
    const primitives = [{ ...mesh.primitives[0], positions: repeated(positions), normals: repeated(normals), uv: repeated(uv) }];
    const meshes = Array.from({ length: 1_100 }, (_, index) => ({ ...mesh, id: `part-catalog-${index}`, primitives }));
    const model = base();
    const scene = { ...model, panels: [], previewParts: meshes.map(instance => ({ ...model.previewParts![0], id: instance.id })) };
    const { doc } = readGlbArtifact(makeGlb(scene, undefined, meshes));
    const uniqueBytes = primitives[0].positions.byteLength + primitives[0].normals.byteLength + primitives[0].uv.byteLength + mesh.edges.byteLength;
    expect(uniqueBytes * meshes.length).toBeGreaterThan(96 * 1024 * 1024);
    expect(doc.buffers[0].byteLength).toBe(uniqueBytes);
    expect(doc.meshes).toHaveLength(1);
    expect(doc.nodes.filter(node => node.extras?.partId)).toHaveLength(meshes.length);
  });
});
