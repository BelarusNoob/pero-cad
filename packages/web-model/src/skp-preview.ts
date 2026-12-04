import { Box3, Matrix4, Quaternion, Vector3 } from 'three';
import { z } from 'zod';
import { accessorLayout, glbParts, glbTriangles, readGlbArtifact } from './glb-artifact.js';
import type { GlbArtifact, GlbPart } from './glb-artifact.js';
import { rectangle } from './contours.js';
import { isReviewDecorMaterial } from './review-decor-material.js';
import { sceneBounds } from './scene-edits.js';
import type { Scene, ScenePanel, Vec2, Vec3 } from './spec.js';

const maxParts = 3_000;
// Лимиты автономного конвертера. Сцена содержит группы экземпляров, детали и корневой узел.
const maxGroups = 6_000;
const maxNodes = maxGroups + maxParts + 1;
const maxSurfaceMaterials = 4_096 + 1; // Исходные материалы и материал SketchUp по умолчанию.
const maxMaterials = maxSurfaceMaterials + 1; // Один общий материал опорных линий.
const maxMaterialVariants = maxSurfaceMaterials * 2 + 1;
const maxTriangles = 800_000;
const maxLineSegments = 120_000;
const toleranceMm = .25;
const maxSceneBytes = 32 * 1024 * 1024;
const maxGlbBytes = 96 * 1024 * 1024;
const minAbsTextureQ = Math.fround(1e-6);
const maxAbsTextureQ = 1e6;
const maxAbsProjectiveUv = 1_000_001;
const maxTextureFaceId = 2 ** 24;
const worldOrigin = new Matrix4();
const stableId = z.string().regex(/^[A-Za-z0-9._~:/-]{1,200}$/u);
const name = z.string().min(1).max(255).refine(value => value.trim() !== '' && !/[\x00-\x1f\x7f]/u.test(value));
const coordinate = z.number().finite().min(-1_000_000).max(1_000_000);
const pointMm = z.tuple([coordinate, coordinate, coordinate]);
const bounds = z.object({ min: pointMm, max: pointMm }).strict().refine(
  box => box.min.every((minimum, axis) => minimum <= box.max[axis]),
);
const identity = z.object({ id: stableId, name }).strict();
const positiveMeasure = z.number().finite().positive().max(1_000_000);
const allowance = z.number().finite().min(0).max(1_000_000);
const production = z.object({
  origin: pointMm,
  axes: z.tuple([pointMm, pointMm, pointMm]),
  sizeMm: z.tuple([positiveMeasure, positiveMeasure, positiveMeasure]),
  allowanceMm: z.tuple([allowance, allowance, allowance]),
  grained: z.boolean(),
  edges: z.array(z.object({ segmentIndex: z.number().int().min(0).max(3), materialId: stableId,
    thicknessMm: positiveMeasure, widthMm: positiveMeasure, decrement: z.boolean(),
    lengthIncreaseMm: allowance.optional().catch(undefined) }).strict()).max(4),
}).strict();
const authoredDimension = z.object({
  id: stableId, source: z.literal('skp'), kind: z.enum(['linear', 'radius', 'diameter']),
  start: pointMm, end: pointMm, lineStart: pointMm, lineEnd: pointMm,
  valueMm: z.number().finite().positive().max(4_000_000), label: name.optional(), labelPosition: pointMm.optional(),
}).strict();
const float = z.number().finite();
const unitVector = z.tuple([float, float, float]).refine(direction => Math.abs(Math.hypot(...direction) - 1) <= 1e-6);
const auxiliaryObjects = z.array(z.discriminatedUnion('kind', [
  z.object({ id: stableId, kind: z.literal('point'), positionMm: pointMm }).strict(),
  z.object({ id: stableId, kind: z.literal('guide'), positionMm: pointMm, direction: unitVector }).strict(),
])).min(1).max(maxParts);
const sectionPlane = z.object({
  normal: unitVector,
  constantMm: float,
  lineColor: z.string().regex(/^#[0-9a-f]{6}$/iu),
  lineWidthPx: z.number().int().min(0).max(0xffffffff),
  fillColor: z.string().regex(/^#[0-9a-f]{6}$/iu).optional(),
}).strict();
const sceneSchema = z.object({
  units: z.literal('mm'),
  name,
  modules: z.array(identity).min(1).max(maxParts),
  materials: z.array(identity.extend({
    kind: z.enum(['board', 'front', 'finish', 'component']),
    color: z.string().regex(/^#[0-9a-f]{6}$/iu),
    thickness: z.literal(0),
    unit: z.enum(['м²', 'шт']),
  })).min(1).max(maxMaterials),
  panels: z.tuple([]),
  groups: z.array(identity.extend({ moduleId: stableId, parentId: stableId.optional() })).max(maxGroups),
  previewParts: z.array(identity.extend({
    moduleId: stableId, groupId: stableId.optional(), materialId: stableId,
    min: pointMm, max: pointMm, role: z.literal('component'), appearanceEditable: z.boolean(), primitive: z.literal('lines').optional(),
    production: production.optional(),
  })).min(1).max(maxParts),
  authoredDimensions: z.array(authoredDimension).max(maxParts).optional(),
  auxiliaryObjects: auxiliaryObjects.optional(),
  sectionPlane: sectionPlane.optional(),
  groupSectionPlanes: z.array(sectionPlane.extend({ groupId: stableId })).max(maxGroups).optional(),
  bounds,
}).strict();
const auxiliarySceneSchema = sceneSchema.extend({
  modules: z.tuple([identity]), materials: z.tuple([]), groups: z.tuple([]),
  previewParts: z.tuple([]), auxiliaryObjects,
});
const auxiliaryGlbSchema = z.object({
  asset: z.object({ version: z.literal('2.0') }).strict(),
  scene: z.literal(0),
  scenes: z.tuple([z.object({}).strict()]),
}).strict();

const index = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positiveInt = index.min(1);
const vector = z.tuple([float, float, float]);
const fraction = float.min(0).max(1);
const textureRef = z.object({ index });
const node = z.object({
  mesh: index.optional(), children: z.array(index).max(maxNodes).optional(),
  extras: z.object({ partId: stableId.optional(), materialId: stableId.optional() }).passthrough().optional(),
  matrix: z.array(float).length(16).optional(), translation: vector.optional(), scale: vector.optional(),
  rotation: z.tuple([float, float, float, float]).optional(),
}).passthrough().refine(value => !value.matrix || (!value.translation && !value.scale && !value.rotation));
const glbSchema = z.object({
  asset: z.object({ version: z.literal('2.0') }).passthrough(),
  scene: z.literal(0).optional(),
  scenes: z.tuple([z.object({ nodes: z.array(index).min(1).max(maxNodes) }).passthrough()]),
  buffers: z.tuple([z.object({ byteLength: positiveInt }).strict()]),
  nodes: z.array(node).min(1).max(maxNodes),
  meshes: z.array(z.object({
    primitives: z.array(z.object({
      mode: z.union([z.literal(1), z.literal(4)]).optional(),
      material: index, indices: index.optional(),
      attributes: z.object({
        POSITION: index, NORMAL: index.optional(), TEXCOORD_0: index.optional(),
        _PERO_Q: index.optional(), _PERO_FACE: index.optional(),
      }).strict(),
    }).passthrough()).min(1),
  }).passthrough()).min(1).max(maxParts),
  materials: z.array(z.object({
    extras: z.object({ materialId: stableId.optional() }).passthrough().optional(),
    alphaMode: z.enum(['OPAQUE', 'MASK', 'BLEND']).optional(),
    pbrMetallicRoughness: z.object({
      baseColorFactor: z.tuple([fraction, fraction, fraction, fraction]).optional(),
      baseColorTexture: textureRef.optional(), metallicRoughnessTexture: textureRef.optional(),
    }).passthrough().optional(),
    normalTexture: textureRef.optional(), occlusionTexture: textureRef.optional(), emissiveTexture: textureRef.optional(),
  }).passthrough()).min(1).max(maxMaterialVariants),
  bufferViews: z.array(z.object({
    buffer: z.literal(0), byteOffset: index.optional(), byteLength: positiveInt, byteStride: index.min(4).max(252).multipleOf(4).optional(),
  }).passthrough()).min(1),
  accessors: z.array(z.object({
    bufferView: index, byteOffset: index.optional(), normalized: z.literal(false).optional(),
    count: positiveInt.max(maxTriangles * 3),
    componentType: z.union([z.literal(5121), z.literal(5123), z.literal(5125), z.literal(5126)]),
    type: z.enum(['SCALAR', 'VEC2', 'VEC3']), min: z.array(float).max(3).optional(), max: z.array(float).max(3).optional(),
  }).passthrough()).min(1),
  images: z.array(z.object({ bufferView: index, mimeType: z.enum(['image/png', 'image/jpeg']), name: z.string().optional() }).strict()).optional(),
  textures: z.array(z.object({ source: index, sampler: index.optional() }).passthrough()).optional(),
  samplers: z.array(z.object({}).passthrough()).optional(),
}).passthrough();

type GlbDoc = z.infer<typeof glbSchema>;
type PreviewScene = z.infer<typeof sceneSchema>;
type Box = Scene['bounds'];
const noExtensions = new Set(['extensions', 'extensionsUsed', 'extensionsRequired', 'uri', 'skins', 'skin',
  'animations', 'sparse', 'targets', 'weights']);

function invalid(reason: string): never {
  throw new Error('Не удалось проверить 3D-модель SketchUp. ' + reason);
}

function sameBounds(actual: Box, expected: Box) {
  return actual.min.every((value, axis) => Number.isFinite(value) && Number.isFinite(actual.max[axis]) &&
    Math.abs(value - expected.min[axis]) <= toleranceMm &&
    Math.abs(actual.max[axis] - expected.max[axis]) <= toleranceMm);
}

function indexedById<T extends { id: string }>(items: readonly T[]) {
  const index = new Map(items.map(item => [item.id, item]));
  if (index.size !== items.length) invalid('Повторяются идентификаторы модели.');
  return index;
}

function validateScene(scene: PreviewScene, auxiliaryOnly = false) {
  indexedById([...scene.modules, ...scene.groups, ...scene.previewParts, ...(scene.authoredDimensions ?? []), ...(scene.auxiliaryObjects ?? [])]);
  for (const dimension of scene.authoredDimensions ?? []) {
    const distance = Math.hypot(...dimension.end.map((value, axis) => value - dimension.start[axis]));
    if (distance <= 0 || Math.abs(distance - dimension.valueMm) > toleranceMm ||
      dimension.lineStart.every((value, axis) => value === dimension.lineEnd[axis])) {
      invalid('Координаты авторского размера не соответствуют его значению.');
    }
  }
  const modules = new Set(scene.modules.map(item => item.id));
  const groups = indexedById(scene.groups);
  const sectionGroups = new Set<string>();
  for (const { groupId } of scene.groupSectionPlanes ?? []) {
    if (!groups.has(groupId) || sectionGroups.has(groupId)) invalid('Некорректная группа вложенного сечения.');
    sectionGroups.add(groupId);
  }
  const materials = indexedById(scene.materials);
  const checked = new Set<string>();
  for (const group of scene.groups) {
    if (!modules.has(group.moduleId)) invalid('Группа ссылается на отсутствующее изделие.');
    const chain = new Set<string>();
    let parent: typeof group | undefined = group;
    while (parent && !checked.has(parent.id)) {
      if (chain.has(parent.id)) invalid('Группы ссылаются друг на друга.');
      chain.add(parent.id);
      if (!parent.parentId) break;
      parent = groups.get(parent.parentId);
      if (!parent || parent.moduleId !== group.moduleId) invalid('Не найдена родительская группа.');
    }
    for (const id of chain) checked.add(id);
  }
  for (const part of scene.previewParts) {
    const material = materials.get(part.materialId);
    if (!modules.has(part.moduleId) || !material || (part.groupId && groups.get(part.groupId)?.moduleId !== part.moduleId))
      invalid('У детали отсутствуют изделие, группа или материал.');
    if (part.min.some((minimum, axis) => minimum > part.max[axis])) invalid('Некорректные габариты детали.');
    if (part.primitive === 'lines' && part.appearanceEditable) invalid('Отрезки не поддерживают замену отделки.');
    part.appearanceEditable &&= isReviewDecorMaterial(material);
  }
  const expectedBounds = sceneBounds(auxiliaryOnly
    ? (scene.auxiliaryObjects ?? []).map(({ positionMm }) => ({ min: positionMm, max: positionMm }))
    : scene.previewParts);
  if (!sameBounds(expectedBounds, scene.bounds) ||
      !auxiliaryOnly && scene.bounds.min.every((minimum, axis) => minimum === scene.bounds.max[axis])) invalid('Некорректные габариты модели.');
}

function validateGlbResources(doc: GlbDoc, asset: GlbArtifact) {
  const pending: unknown[] = [asset.doc];
  while (pending.length) {
    const next = pending.pop();
    if (typeof next !== 'object' || next === null) continue;
    for (const [key, value] of Object.entries(next)) {
      if (key === 'extras') continue;
      if (noExtensions.has(key)) invalid('GLB содержит внешний ресурс или неподдерживаемое расширение.');
      if (value !== null && typeof value === 'object') pending.push(value);
    }
  }
  const binLength = asset.bytes.length - asset.start;
  const byteLength = doc.buffers[0].byteLength;
  if (asset.start % 4 || binLength % 4 || binLength - byteLength > 3 ||
      doc.bufferViews.some(view => (view.byteOffset ?? 0) + view.byteLength > byteLength))
    invalid('Нарушены границы буферов GLB.');

  for (const image of doc.images ?? []) {
    const view = doc.bufferViews[image.bufferView];
    if (!view) invalid('Не найдено изображение в буфере GLB.');
    const offset = asset.start + (view.byteOffset ?? 0);
    const signature = image.mimeType === 'image/png'
      ? asset.bytes.subarray(offset, offset + 8).toString('hex') === '89504e470d0a1a0a'
      : asset.bytes.subarray(offset, offset + 3).toString('hex') === 'ffd8ff';
    if (!signature || view.byteLength < 8) invalid('Некорректное изображение в GLB.');
  }
  for (const texture of doc.textures ?? []) {
    if (!doc.images?.[texture.source] || (texture.sampler !== undefined && !doc.samplers?.[texture.sampler]))
      invalid('Не найден ресурс текстуры GLB.');
  }
  for (const material of doc.materials) {
    const pbr = material.pbrMetallicRoughness;
    for (const texture of [pbr?.baseColorTexture, pbr?.metallicRoughnessTexture,
      material.normalTexture, material.occlusionTexture, material.emissiveTexture]) {
      if (texture && !doc.textures?.[texture.index]) invalid('Не найдена текстура материала GLB.');
    }
  }
}

function validateGlbParts(doc: GlbDoc, asset: GlbArtifact, scene: PreviewScene) {
  const parts = indexedById(scene.previewParts);
  const meshCount = doc.nodes.filter(item => item.mesh !== undefined).length;
  if (meshCount !== parts.size || doc.nodes.some(item => item.mesh === undefined && item.extras?.partId !== undefined))
    invalid('Количество деталей в GLB расходится с метаданными.');

  let triangles = 0;
  let floatValues = 0;
  const attributes = new Map<number, { min: number[]; max: number[] } | null>();
  function floatLayout(index: number, components: 1 | 2 | 3, expectedCount?: number) {
    const layout = accessorLayout(asset, index, 4 * components);
    const { entry, at, stride } = layout;
    const type = components === 1 ? 'SCALAR' : 'VEC' + components;
    if (entry.type !== type || entry.componentType !== 5126 || at % 4 || stride % 4 ||
        (expectedCount !== undefined && entry.count !== expectedCount)) invalid('Некорректные атрибуты сетки.');
    if (!attributes.has(index)) {
      floatValues += entry.count * components;
      if (floatValues > maxGlbBytes / 4) invalid('Слишком много атрибутов вершин GLB.');
      attributes.set(index, null);
    }
    return layout;
  }
  function attribute(index: number, components: 2 | 3, expectedCount?: number) {
    const { entry, at, stride } = floatLayout(index, components, expectedCount);
    let range = attributes.get(index);
    if (!range) {
      const min = Array<number>(components).fill(Infinity);
      const max = Array<number>(components).fill(-Infinity);
      for (let vertex = 0; vertex < entry.count; vertex++) for (let axis = 0; axis < components; axis++) {
        const value = asset.bytes.readFloatLE(at + vertex * stride + axis * 4);
        if (!Number.isFinite(value)) invalid('Нечисловые атрибуты сетки.');
        min[axis] = Math.min(min[axis], value);
        max[axis] = Math.max(max[axis], value);
      }
      range = { min, max };
      attributes.set(index, range);
    }
    if (expectedCount === undefined) {
      const { min, max } = entry;
      if (min?.length !== 3 || max?.length !== 3 ||
          range.min.some((value, axis) => value !== Math.fround(min[axis]) || range.max[axis] !== Math.fround(max[axis])))
        invalid('Габариты буфера вершин GLB расходятся с сеткой.');
    }
    return { count: entry.count, range };
  }
  function validateProjectiveAttributes(qIndex: number, faceIndex: number | undefined, count: number) {
    const q = floatLayout(qIndex, 1, count);
    const face = faceIndex === undefined ? undefined : floatLayout(faceIndex, 1, count);
    let hasProjectiveFace = false;
    for (let triangle = 0; triangle < count; triangle += 3) {
      const negative = asset.bytes.readFloatLE(q.at + triangle * q.stride) < 0;
      const id = face ? asset.bytes.readFloatLE(face.at + triangle * face.stride) : 0;
      if (!Number.isInteger(id) || id < 0 || id > maxTextureFaceId)
        invalid('Некорректный идентификатор стороны грани проективной текстуры GLB.');
      hasProjectiveFace ||= id > 0;
      for (let vertex = triangle; vertex < triangle + 3; vertex++) {
        const value = asset.bytes.readFloatLE(q.at + vertex * q.stride);
        const magnitude = Math.abs(value);
        if (!Number.isFinite(value) || magnitude < minAbsTextureQ || magnitude > maxAbsTextureQ || (value < 0) !== negative)
          invalid('Некорректный знаменатель проективной текстуры GLB.');
        if (face) {
          if (asset.bytes.readFloatLE(face.at + vertex * face.stride) !== id)
            invalid('Некорректный идентификатор стороны грани проективной текстуры GLB.');
          if (id === 0 && value !== 1) invalid('Аффинный треугольник проективного примитива должен иметь единичный знаменатель GLB.');
        }
      }
    }
    if (face && !hasProjectiveFace) invalid('В примитиве GLB отсутствует ненулевой идентификатор проективной грани.');
  }
  function indexCount(index: number) {
    const entry = doc.accessors[index];
    const width = entry?.componentType === 5121 ? 1 : entry?.componentType === 5123 ? 2 : entry?.componentType === 5125 ? 4 : 0;
    if (!width || entry.type !== 'SCALAR') invalid('Некорректный индекс сетки GLB.');
    const { at, stride } = accessorLayout(asset, index, width);
    if (at % width || stride !== width) invalid('Некорректное выравнивание индексов GLB.');
    return entry.count;
  }
  let lineSegments = 0;
  function meshes(part: GlbPart, lines: boolean): Box {
    const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
    const baked = part.world.equals(worldOrigin);
    for (const primitive of part.primitives as GlbDoc['meshes'][number]['primitives']) {
      const { POSITION, NORMAL, TEXCOORD_0, _PERO_Q, _PERO_FACE } = primitive.attributes;
      if ((primitive.mode === 1) !== lines || lines &&
          (primitive.indices !== undefined || NORMAL !== undefined || TEXCOORD_0 !== undefined ||
            _PERO_Q !== undefined || _PERO_FACE !== undefined))
        invalid('Вид примитива GLB не соответствует детали.');
      const positions = attribute(POSITION, 3);
      if (NORMAL !== undefined) attribute(NORMAL, 3, positions.count);
      const uv = TEXCOORD_0 === undefined ? undefined : attribute(TEXCOORD_0, 2, positions.count);
      const material = doc.materials[primitive.material];
      if (!material) invalid('Не найден материал сетки GLB.');
      if (lines) {
        const { count } = positions;
        if (count % 2 || (lineSegments += count / 2) > maxLineSegments) invalid('Слишком много отрезков или линии повреждены.');
        const { at, stride } = accessorLayout(asset, POSITION, 12);
        const endpoints = [new Vector3(), new Vector3()];
        for (let i = 0; i < count; i += 2) {
          for (const [j, end] of endpoints.entries()) {
            const offset = at + (i + j) * stride;
            end.set(asset.bytes.readFloatLE(offset), asset.bytes.readFloatLE(offset + 4), asset.bytes.readFloatLE(offset + 8))
              .applyMatrix4(part.world).multiplyScalar(1000);
            for (let axis = 0; axis < 3; axis++) {
              const coordinate = end.getComponent(axis);
              min[axis] = Math.min(min[axis], coordinate);
              max[axis] = Math.max(max[axis], coordinate);
            }
          }
          if (endpoints[0].equals(endpoints[1])) invalid('Отрезок содержит совпадающие концы.');
        }
        continue;
      }
      const count = primitive.indices === undefined ? positions.count : indexCount(primitive.indices);
      if (count % 3 || (triangles += count / 3) > maxTriangles) invalid('Слишком много треугольников или сетка повреждена.');
      if (_PERO_FACE !== undefined && _PERO_Q === undefined) invalid('Идентификатор проективной грани GLB задан без знаменателя.');
      if (_PERO_Q !== undefined) {
        if (primitive.indices !== undefined || !uv || !material.pbrMetallicRoughness?.baseColorTexture)
          invalid('Знаменатель проективной текстуры требует треугольников без индексов, UV и карты материала.');
        if (uv.range.min.some(value => value < -maxAbsProjectiveUv) || uv.range.max.some(value => value > maxAbsProjectiveUv))
          invalid('Координаты проективной текстуры GLB выходят за допустимые пределы.');
        validateProjectiveAttributes(_PERO_Q, _PERO_FACE, count);
      }
      if (baked && primitive.indices === undefined) {
        for (let axis = 0; axis < 3; axis++) {
          min[axis] = Math.min(min[axis], positions.range.min[axis] * 1000);
          max[axis] = Math.max(max[axis], positions.range.max[axis] * 1000);
        }
      } else {
        for (const triangle of glbTriangles(asset, { ...part, primitives: [primitive] })) {
          for (const point of triangle) for (let axis = 0; axis < 3; axis++) {
            min[axis] = Math.min(min[axis], point[axis]);
            max[axis] = Math.max(max[axis], point[axis]);
          }
        }
      }
    }
    return { min, max };
  }
  for (const mesh of glbParts(asset)) {
    const part = mesh.id ? parts.get(mesh.id) : undefined;
    if (!part) invalid('Узел GLB не связан с деталью.');
    const primary = doc.materials[mesh.primitives[0].material];
    const materialId = primary?.extras?.materialId;
    if ((mesh.materialId && mesh.materialId !== part.materialId) || (materialId && materialId !== part.materialId))
      invalid('Материал детали GLB расходится с метаданными.');
    if (!sameBounds(meshes(mesh, part.primitive === 'lines'), part)) invalid('Габариты детали GLB расходятся с метаданными.');
    if (primary?.alphaMode && primary.alphaMode !== 'OPAQUE') part.appearanceEditable = false;
    parts.delete(part.id);
  }
  if (parts.size) invalid('Часть деталей отсутствует в GLB.');
}

function productionPanel(part: PreviewScene['previewParts'][number], data: z.infer<typeof production>): ScenePanel {
  const [u, v, n] = data.axes.map(axis => new Vector3(...axis));
  const epsilon = 1e-6;
  if ([u, v, n].some(axis => Math.abs(axis.lengthSq() - 1) > epsilon) ||
      Math.abs(u.dot(v)) > epsilon || new Vector3().crossVectors(u, v).distanceTo(n) > epsilon)
    invalid('Оси производственной панели расходятся с прямоугольной системой.');
  const [width, height, thickness] = data.sizeMm;
  const origin = new Vector3(...data.origin);
  const box = new Box3();
  for (const x of [0, width]) for (const y of [0, height]) for (const z of [0, thickness]) {
    box.expandByPoint(origin.clone().addScaledVector(u, x).addScaledVector(v, y).addScaledVector(n, z));
  }
  if (!sameBounds({ min: box.min.toArray(), max: box.max.toArray() }, part))
    invalid('Габариты производственной панели расходятся с сохранённой GLB.');
  const decrement: Vec2 = [0, 0];
  const edgeIndexes = new Set<number>();
  const edges = data.edges.map(edge => {
    if (edgeIndexes.has(edge.segmentIndex) || edge.widthMm + toleranceMm < thickness || edge.materialId === part.materialId)
      invalid('Не удалось подтвердить торцы производственной панели.');
    edgeIndexes.add(edge.segmentIndex);
    if (edge.decrement) decrement[edge.segmentIndex % 2 ? 0 : 1] += edge.thicknessMm;
    return { contourIndex: 0, segmentIndex: edge.segmentIndex, materialId: edge.materialId,
      thickness: edge.thicknessMm, width: edge.widthMm, ...(edge.lengthIncreaseMm !== undefined &&
        { cutLengthIncreaseMm: edge.lengthIncreaseMm }) };
  });
  if (width <= decrement[0] || height <= decrement[1] || data.sizeMm.some((side, axis) => side + data.allowanceMm[axis] > 1_000_000))
    invalid('Некорректные размеры заготовки OpenCutList.');
  const rotation = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(u, v, n)).normalize().toArray();
  const { id, moduleId, groupId, name, materialId, min, max } = part;
  return { id, moduleId, groupId, name, materialId, min, max, role: 'loose', plane: 'xy',
    frame: { origin: data.origin, rotation, width, height, thickness }, contours: [rectangle(width, height)],
    edges, holes: [], openCutList: { allowanceMm: data.allowanceMm, edgeDecrementMm: decrement, grained: data.grained } };
}

function withProduction(scene: PreviewScene): Scene {
  if (!scene.previewParts.some(part => part.production)) return scene;
  const panels: ScenePanel[] = [];
  const previewParts: NonNullable<Scene['previewParts']> = [];
  const stock = new Set<string>();
  const bands = new Map<string, number>();
  const materialIds = new Set(scene.materials.map(material => material.id));
  for (const part of scene.previewParts) {
    if (!part.production) { previewParts.push(part); continue; }
    if (part.primitive === 'lines') invalid('Производственная панель должна иметь поверхности GLB.');
    const panel = productionPanel(part, part.production);
    panels.push(panel);
    stock.add(panel.materialId);
    for (const edge of panel.edges) {
      if (!materialIds.has(edge.materialId) || (bands.has(edge.materialId) && bands.get(edge.materialId) !== edge.thickness))
        invalid('Сведения о материале кромки расходятся с OpenCutList.');
      bands.set(edge.materialId, edge.thickness);
    }
  }
  for (const id of stock) if (bands.has(id)) invalid('Один материал указан как плита и как кромка OpenCutList.');
  const materials: Scene['materials'] = scene.materials.map(material => {
    if (stock.has(material.id)) return { ...material, kind: 'board', unit: 'м²' };
    const thickness = bands.get(material.id);
    return thickness === undefined ? material : { ...material, kind: 'edge', unit: 'м', thickness };
  });
  const direction: Vec3 = scene.bounds.min[1] > 1 ? [-.83, .68, 1.57] : [1.13, .78, 1.57];
  return { ...scene, materials, panels, previewParts, referenceView: { direction, flipDepth: false } };
}

/** Принимает только сопоставленную сцену и самодостаточный GLB конвертера SKP. */
export function readSkpPreview(sceneBytes: Buffer, glb: Buffer): Scene {
  if (sceneBytes.length > maxSceneBytes || glb.length > maxGlbBytes) invalid('Модель превышает допустимый размер.');
  let data: unknown;
  let asset: GlbArtifact;
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(sceneBytes));
    asset = readGlbArtifact(glb);
  } catch {
    invalid('Некорректные метаданные или контейнер GLB.');
  }
  const scene = sceneSchema.safeParse(data);
  if (!scene.success) {
    const auxiliary = auxiliarySceneSchema.safeParse(data);
    const jsonEnd = glb.readUInt32LE(12) + 20;
    if (!auxiliary.success || jsonEnd !== glb.length ||
        !auxiliaryGlbSchema.safeParse(JSON.parse(glb.toString('utf8', 20, jsonEnd))).success) {
      invalid('Некорректные поля метаданных или GLB.');
    }
    validateScene(auxiliary.data, true);
    return { ...auxiliary.data, referenceView: { direction: [1.13, .78, 1.57], flipDepth: false } };
  }
  const wire = glbSchema.safeParse(asset.doc);
  if (!wire.success) invalid('Некорректные поля метаданных или GLB.');
  validateScene(scene.data);
  validateGlbResources(wire.data, asset);
  validateGlbParts(wire.data, asset, scene.data);
  return withProduction(scene.data);
}
