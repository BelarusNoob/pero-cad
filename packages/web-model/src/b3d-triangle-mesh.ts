import type { B3dMeshPrimitive } from './b3d-view-mesh.js';
import { framePoint, identity } from './frames.js';
import { badNative, type B3dImportProfile, type NativeNode } from './native-artifact.js';
import type { Frame, Vec3 } from './spec.js';

export type B3dMeshBudget = { triangles: number; edgeSegments: number; bytes: number };
export type B3dMeshGeometry = { primitives: B3dMeshPrimitive[]; edges: Float32Array; boundsMm: { min: Vec3; max: Vec3 } };

// В записи грани идут вершины, нормали вершин и грани, UV и флаги.
const triangleBytes = 112;
const vectorBytes = 24;
const surfaceHeaderBytes = 4 + 16 * 8 + 1 + 4;
const bytesPerOutputTriangle = 96;
const bytesPerOutputSegment = 24;
const limitMm = 1_000_000;
const catalogClosedEdgeToleranceMm = 1e-9;
const materialName = new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true });

type Surface = { name: string; rows: Buffer; drawable: number };

class MeshBlock {
  private at = 0;

  constructor(private readonly data: Buffer, readonly name: 'TriData' | 'Edges') {}

  get remaining() { return this.data.length - this.at; }

  take(length: number) {
    if (length > this.remaining) badNative(`усечённая запись ${this.name} сетки 10000.`);
    const start = this.at;
    this.at += length;
    return this.data.subarray(start, this.at);
  }

  uint32() { return this.take(4).readUInt32LE(); }

  end() {
    if (this.remaining) badNative(`лишние данные ${this.name} сетки 10000.`);
  }
}

function meshBlock(node: NativeNode, name: 'TriData' | 'Edges') {
  const [property, duplicate] = node.children.filter(child => child.name === name);
  if (!property) return undefined;
  if (duplicate || !Buffer.isBuffer(property.value) || property.children.length)
    return badNative(`некорректное поле ${name} сетки 10000.`);
  return new MeshBlock(property.value, name);
}

function point32(bytes: Buffer, offset: number): Vec3 {
  return [bytes.readFloatLE(offset), bytes.readFloatLE(offset + 4), bytes.readFloatLE(offset + 8)];
}

function point64(bytes: Buffer, offset: number): Vec3 {
  return [bytes.readDoubleLE(offset), bytes.readDoubleLE(offset + 8), bytes.readDoubleLE(offset + 16)];
}

function validCoordinate(value: number) {
  return Number.isFinite(value) && Math.abs(value) <= limitMm;
}

function normalLength(normal: Vec3) {
  const length = Math.hypot(...normal);
  if (!Number.isFinite(length) || length === 0) badNative('некорректная нормаль сетки 10000.');
  return length;
}

function zeroArea([ax, ay, az]: Vec3, [bx, by, bz]: Vec3, [cx, cy, cz]: Vec3) {
  const ux = bx - ax, uy = by - ay, uz = bz - az, vx = cx - ax, vy = cy - ay, vz = cz - az;
  return uy * vz - uz * vy === 0 && uz * vx - ux * vz === 0 && ux * vy - uy * vx === 0;
}

function measureSurface(rows: Buffer, frame: Frame, bounds: B3dMeshGeometry['boundsMm']) {
  let drawable = 0;
  for (let at = 0; at < rows.length; at += triangleBytes) {
    const a = point32(rows, at), b = point32(rows, at + 12), c = point32(rows, at + 24);
    if (!a.every(validCoordinate) || !b.every(validCoordinate) || !c.every(validCoordinate))
      badNative('некорректная координата вершины сетки 10000.');
    for (let offset = at + 36; offset < at + 84; offset += 12) normalLength(point32(rows, offset));
    for (let offset = at + 84; offset < at + 108; offset += 4) {
      if (!Number.isFinite(rows.readFloatLE(offset))) badNative('некорректная текстурная координата сетки 10000.');
    }
    if (rows.readUInt32LE(at + 108) > 7) badNative('неизвестный флаг грани сетки 10000.');

    // У вырожденных граней в проверенных файлах точно нулевая площадь.
    if (zeroArea(a, b, c)) continue;
    drawable++;
    for (const point of [a, b, c]) {
      const world = framePoint(frame, point);
      if (!world.every(validCoordinate)) badNative('некорректные или слишком большие габариты сетки 10000.');
      for (let axis = 0; axis < 3; axis++) {
        bounds.min[axis] = Math.min(bounds.min[axis], world[axis]);
        bounds.max[axis] = Math.max(bounds.max[axis], world[axis]);
      }
    }
  }
  return drawable;
}

function readSurfaces(block: MeshBlock, frame: Frame, triangleLimit: number, catalog: boolean) {
  const count = block.uint32();
  if (count === 0) badNative('отсутствуют поверхности сетки 10000.');
  if (!catalog && count > triangleLimit) badNative('превышен лимит треугольников B3D.');
  if (catalog && count > Math.floor(block.remaining / surfaceHeaderBytes)) badNative('усечённая запись TriData каталога фурнитуры.');
  const boundsMm: B3dMeshGeometry['boundsMm'] = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  const surfaces: Surface[] = [];
  let triangles = 0, drawable = 0;
  for (let index = 0; index < count; index++) {
    const nameUnits = block.uint32();
    if (nameUnits > 4096) badNative('имя поверхности сетки 10000 слишком длинное.');
    const nameBytes = block.take(nameUnits * 2);
    let name: string;
    try { name = materialName.decode(nameBytes); }
    catch { return badNative('некорректное имя поверхности сетки 10000.'); }
    const matrix = block.take(16 * 8);
    for (let offset = 0; offset < matrix.length; offset += 8) {
      if (!Number.isFinite(matrix.readDoubleLE(offset))) badNative('некорректная матрица поверхности сетки 10000.');
    }
    // У наблюдаемых каталожных поверхностей с флагом 1 формат граней тот же.
    if (block.take(1)[0] > (catalog ? 1 : 0)) badNative('неизвестный флаг поверхности сетки 10000.');
    const faces = block.uint32();
    if (!catalog && faces === 0) badNative('поверхность сетки 10000 не содержит треугольников.');
    triangles += faces;
    if (triangles > triangleLimit) badNative('превышен лимит треугольников B3D.');
    const rows = block.take(faces * triangleBytes);
    const drawableCount = measureSurface(rows, frame, boundsMm);
    drawable += drawableCount;
    if (drawableCount) surfaces.push({ name, rows, drawable: drawableCount });
  }
  block.end();
  if (!drawable) badNative('сетка 10000 не содержит треугольников ненулевой площади.');
  return { surfaces, count, triangles, drawable, boundsMm };
}

// Минимум четыре разные грани и четвёртая вершина вне плоскости первой.
// Это проверка объёмности сетки, замкнутость поверхности она не доказывает.
function spansVolume(surfaces: Surface[]) {
  const first = surfaces[0].rows;
  const [x, y, z] = point32(first, 0), b = point32(first, 12), c = point32(first, 24);
  const ux = b[0] - x, uy = b[1] - y, uz = b[2] - z;
  const vx = c[0] - x, vy = c[1] - y, vz = c[2] - z;
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  const faces = new Set<string>();
  let outside = false;
  // Погрешность смешанного произведения масштабируется длинами трёх векторов.
  // У копланарных точек с дробными координатами результат может отличаться от нуля.
  const errorScale = 16 * Number.EPSILON * Math.hypot(ux, uy, uz) * Math.hypot(vx, vy, vz);
  for (const { rows } of surfaces) {
    for (let at = 0; at < rows.length; at += triangleBytes) {
      const points = [point32(rows, at), point32(rows, at + 12), point32(rows, at + 24)];
      if (faces.size < 4) faces.add(points.map(p => p.join(',')).sort().join('/'));
      for (const [px, py, pz] of points) {
        const dx = px - x, dy = py - y, dz = pz - z;
        if (Math.abs(nx * dx + ny * dy + nz * dz) > errorScale * Math.hypot(dx, dy, dz)) outside = true;
      }
      if (outside && faces.size >= 4) return true;
    }
  }
  return false;
}

// Габарит установки в мировых координатах учитывает только полные поверхности.
// Edges может содержать служебные точки или один счётчик без геометрии.
export function measureB3dCatalogSurfaces(node: NativeNode, frame: Frame, budget: Pick<B3dMeshBudget, 'triangles' | 'bytes'>) {
  const data = meshBlock(node, 'TriData');
  if (!data || data.remaining > budget.bytes) return;
  budget.bytes -= data.remaining;
  const { surfaces, count, triangles, drawable, boundsMm } = readSurfaces(data, frame, budget.triangles, true);
  budget.triangles -= triangles;
  if (triangles < 4 || drawable !== triangles || surfaces.length !== count || !spansVolume(surfaces)) return;
  return boundsMm;
}

function readEdgePaths(block: MeshBlock | undefined, segmentLimit: number, catalogProfile?: B3dImportProfile): {
  paths: Buffer[]; segments: number; unconfirmed?: true;
} {
  const paths: Buffer[] = [];
  if (!block) return { paths, segments: 0 };
  const count = block.uint32();
  const catalog = catalogProfile !== undefined;
  // В заголовке Edges каталога 10.13 БАЗИС 10.6 суммирует отрезки полилиний и опорные точки.
  const legacyCatalog = catalogProfile === '10.13';
  if (!catalog && count > segmentLimit) badNative('превышен лимит сегментов рёбер B3D.');
  if (catalog && count > Math.floor(block.remaining / (legacyCatalog ? vectorBytes : 4)))
    badNative('усечённая запись Edges каталога фурнитуры.');
  let segments = 0, referencePoints = 0;
  let unconfirmed = false;
  for (let index = 0; legacyCatalog ? block.remaining > 0 : index < count; index++) {
    const kind = block.uint32();
    if (kind > 4 || (kind === 0 && !catalog)) {
      if (catalog && !legacyCatalog) return { paths: [], segments: 0, unconfirmed: true };
      badNative('неизвестный тип ребра сетки 10000.');
    }
    if (kind === 2 || kind === 3) {
      const curve = block.take(vectorBytes * 2);
      if (!point64(curve, 0).every(validCoordinate)) badNative('некорректная координата ребра сетки 10000.');
      normalLength(point64(curve, vectorBytes));
    }
    const points = block.uint32();
    const invalidPointCount = kind === 0 ? points !== 1 : points < 2 || (kind === 1 && points !== 2);
    if (invalidPointCount) badNative('некорректное число точек ребра сетки 10000.');
    segments += points - 1;
    if (segments > segmentLimit) badNative('превышен лимит сегментов рёбер B3D.');
    const path = block.take(points * vectorBytes);
    for (let offset = 0; offset < path.length; offset += vectorBytes) {
      if (!point64(path, offset).every(validCoordinate)) badNative('некорректная координата ребра сетки 10000.');
    }
    if (kind === 3) {
      const first = point64(path, 0), last = point64(path, path.length - vectorBytes);
      const closed = catalog
        ? Math.hypot(first[0] - last[0], first[1] - last[1], first[2] - last[2]) <= catalogClosedEdgeToleranceMm
        : first.every((coordinate, axis) => coordinate === last[axis]);
      if (!closed) {
        if (!catalog || legacyCatalog) badNative('незамкнутое кольцевое ребро сетки 10000.');
        unconfirmed = true;
      }
    }
    if (kind === 0) referencePoints++;
    else if (!unconfirmed) paths.push(path);
  }
  block.end();
  if (legacyCatalog && segments + referencePoints !== count)
    badNative('некорректное число отрезков и опорных точек Edges каталога фурнитуры.');
  return unconfirmed ? { paths: [], segments: 0, unconfirmed: true } : { paths, segments };
}

function copySurface({ name, rows, drawable }: Surface): B3dMeshPrimitive {
  const positions = new Float32Array(drawable * 9), normals = new Float32Array(drawable * 9), uv = new Float32Array(drawable * 6);
  let index = 0;
  for (let at = 0; at < rows.length; at += triangleBytes) {
    const a = point32(rows, at), b = point32(rows, at + 12), c = point32(rows, at + 24);
    if (zeroArea(a, b, c)) continue;
    const vertices = [a, b, c];
    for (let vertex = 0; vertex < 3; vertex++) {
      const normal = point32(rows, at + 36 + vertex * 12), length = Math.hypot(...normal);
      const xyz = index * 9 + vertex * 3;
      for (let axis = 0; axis < 3; axis++) {
        positions[xyz + axis] = vertices[vertex][axis] / 1000;
        normals[xyz + axis] = normal[axis] / length;
      }
      const texture = index * 6 + vertex * 2;
      uv[texture] = rows.readFloatLE(at + 84 + vertex * 8);
      uv[texture + 1] = rows.readFloatLE(at + 88 + vertex * 8);
    }
    index++;
  }
  return { name, positions, normals, uv };
}

function copyEdges(paths: Buffer[], segments: number) {
  const edges = new Float32Array(segments * 6);
  let index = 0;
  for (const path of paths) {
    for (let at = 0; at + vectorBytes < path.length; at += vectorBytes) {
      for (let axis = 0; axis < 6; axis++) edges[index++] = path.readDoubleLE(at + axis * 8) / 1000;
    }
  }
  return edges;
}

function readMeshGeometry(node: NativeNode, frame: Frame, budget: B3dMeshBudget,
  catalogProfile?: B3dImportProfile): B3dMeshGeometry & { edgesUnconfirmed?: boolean } {
  const quaternionLength = Math.hypot(...frame.rotation);
  if (!frame.origin.every(validCoordinate) || !Number.isFinite(quaternionLength) || Math.abs(quaternionLength - 1) > 1e-6)
    return badNative('некорректное положение сетки 10000.');
  if (![budget.triangles, budget.edgeSegments, budget.bytes].every(value => Number.isSafeInteger(value) && value >= 0))
    return badNative('некорректный лимит сеток B3D.');

  const triData = meshBlock(node, 'TriData');
  if (!triData) return badNative('отсутствует TriData сетки 10000.');
  const { surfaces, triangles, drawable, boundsMm } = readSurfaces(triData, frame, budget.triangles, catalogProfile !== undefined);
  const { paths, segments, unconfirmed } = readEdgePaths(meshBlock(node, 'Edges'), budget.edgeSegments, catalogProfile);
  const outputBytes = drawable * bytesPerOutputTriangle + segments * bytesPerOutputSegment;
  if (outputBytes > budget.bytes) badNative('превышен лимит памяти геометрии сеток B3D.');
  budget.triangles -= triangles;
  budget.edgeSegments -= segments;
  budget.bytes -= outputBytes;
  return { primitives: surfaces.map(copySurface), edges: copyEdges(paths, segments), boundsMm,
    ...(unconfirmed && { edgesUnconfirmed: true }) };
}

export function readB3dMeshGeometry(node: NativeNode, frame: Frame, budget: B3dMeshBudget): B3dMeshGeometry {
  const [type, duplicate] = node.children.filter(child => child.name === 'Type');
  if (node.name !== 'Obj' || node.value !== undefined || duplicate || type?.value !== 10000 || type.children.length)
    return badNative('некорректная запись сетки 10000.');
  return readMeshGeometry(node, frame, budget);
}

export function readB3dCatalogMeshGeometry(node: NativeNode, budget: B3dMeshBudget,
  profile: B3dImportProfile = '23.15'): B3dMeshGeometry & { edgesUnconfirmed?: boolean } {
  if (node.value !== undefined) return badNative('некорректная запись сетки в каталоге фурнитуры.');
  return readMeshGeometry(node, { origin: [0, 0, 0], rotation: identity }, budget, profile);
}
