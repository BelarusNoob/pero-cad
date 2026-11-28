import { createHash } from 'node:crypto';
import { measureDrawingStroke, strokeSlice, type DrawingStroke } from './drawing-ink.js';
import { readGlbTriangles } from './glb-artifact.js';
import { photoCreaselines } from './photo-creaselines.js';
import type { Scene, Vec2, Vec3 } from './spec.js';

type Row = [number, number, number, number];
export type CameraMatrix = [Row, Row, Row];
export type CalibrationLandmark = { id: string; pointMm: Vec3; imagePx: Vec2 };
export type FrozenPhotoReference = {
  imageSha256: string;
  imageSize: { width: number; height: number };
  fitLongSide: number;
  checkLongSide: number;
  camera: CameraMatrix;
  fitLandmarkIds: string[];
  contours: Vec2[][];
  ignored?: Vec2[][];
  /** Keep full geometry for distance matching. Observed transitions also exclude sample edges defined by unknown pixels. */
  matchEdgesAcrossMask?: boolean | 'observed-transitions';
  exteriorOnly?: boolean;
  /** The observable contours of selected parts, excluding holes inside individual face panels. */
  partExteriorsOnly?: boolean;
  /** Independent foreground pixels used when the contour comes from a high-confidence image segmentation. */
  evaluationMask?: { width: number; height: number; pixels: Uint8Array };
  heldOut: { id: string; imagePx: Vec2; partRole?: string; edge?: 'crease' }[];
  partIds?: readonly string[];
  drawingStrokes?: DrawingStroke[];
};
export const appearanceLimits = { silhouetteIoU: .95, boundaryFraction: .01 } as const;

export function solveProjectionLeastSquares(rows: number[][], values: number[]) {
  const n = rows[0].length;
  const system = Array.from({ length: n }, (_, i) => [
    ...Array.from({ length: n }, (_, j) => rows.reduce((sum, row) => sum + row[i] * row[j], 0)),
    rows.reduce((sum, row, j) => sum + row[i] * values[j], 0),
  ]);
  for (let column = 0; column < n; column++) {
    let pivot = column;
    for (let i = column + 1; i < n; i++) if (Math.abs(system[i][column]) > Math.abs(system[pivot][column])) pivot = i;
    [system[column], system[pivot]] = [system[pivot], system[column]];
    const factor = system[column][column];
    if (Math.abs(factor) < 1e-10) return;
    system[column] = system[column].map(value => value / factor);
    for (let i = 0; i < n; i++) if (i !== column) {
      const scalar = system[i][column];
      system[i] = system[i].map((value, j) => value - scalar * system[column][j]);
    }
  }
  return system.map(row => row[n]);
}

/** The camera matrix uses image axes right, down and forward. Its determinant fixes scene chirality. */
export function photoPreviewView(camera: unknown, bounds: Scene['bounds']) {
  if (!bounds || !Array.isArray(camera) || camera.length !== 3 ||
      !camera.every(row => Array.isArray(row) && row.length === 4 && row.every(Number.isFinite))) return;
  const matrix = camera as CameraMatrix;
  const rows = matrix.map(row => row.slice(0,3));
  const norms = rows.map(row => Math.hypot(...row));
  if (norms.some(norm => !norm)) return;
  const [[a,b,c],[d,e,f],[g,h,i]] = rows.map((row,index) => row.map(value => value / norms[index]));
  const determinant = a*(e*i-f*h) - b*(d*i-f*g) + c*(d*h-e*g);
  if (Math.abs(determinant) < 1e-6) return;
  const center = bounds.min.map((value,axis) => (value + bounds.max[axis]) / 2);
  if (matrix[2][3] + center.reduce((sum,value,axis) => sum + value * rows[2][axis],0) <= 1e-7) return;
  const eye = solveProjectionLeastSquares(rows,matrix.map(row => -row[3]));
  if (!eye?.every(Number.isFinite)) return;
  const offset = eye.map((value,axis) => value - center[axis]);
  const distance = Math.hypot(...offset);
  if (!Number.isFinite(distance) || distance < 1e-6) return;
  return { direction: offset.map(value => value / distance) as Vec3, flipDepth: determinant < 0 };
}

function project(camera: CameraMatrix, point: Vec3): Vec2 | undefined {
  const [x, y, z] = point;
  const [a, b, w] = camera.map(row => row[0] * x + row[1] * y + row[2] * z + row[3]);
  if (w <= 1e-7 || ![a, b, w].every(Number.isFinite)) return;
  return [a / w, b / w];
}

/** Fit once from known physical datums and annotated pixels, without reading candidate geometry. */
export function fitPhotoCamera(points: readonly CalibrationLandmark[], imageSize: FrozenPhotoReference['imageSize']) {
  if (points.length < 6 || new Set(points.map(point => point.id)).size !== points.length) return;
  const center = [0, 1, 2].map(axis => points.reduce((sum, point) => sum + point.pointMm[axis], 0) / points.length);
  const scale = Math.max(...points.map(point => Math.hypot(...point.pointMm.map((value, i) => value - center[i]))));
  const span = Math.max(imageSize.width, imageSize.height);
  if (!(scale > 0 && span > 0)) return;
  const rows: number[][] = [], values: number[] = [];
  for (const point of points) {
    const position = point.pointMm.map((value, i) => (value - center[i]) / scale);
    const [u, v] = point.imagePx.map(value => value / span);
    rows.push([...position, 1, 0, 0, 0, 0, ...position.map(value => -u * value)],
      [0, 0, 0, 0, ...position, 1, ...position.map(value => -v * value)]);
    values.push(u, v);
  }
  const coefficients = solveProjectionLeastSquares(rows, values);
  if (!coefficients?.every(Number.isFinite)) return;
  const matrix = [coefficients.slice(0, 4), coefficients.slice(4, 8), [...coefficients.slice(8), 1]]
    .map((row, i): Row => {
      const m = i === 2 ? 1 : span;
      const xyz = row.slice(0, 3).map(value => value * m / scale);
      return [xyz[0], xyz[1], xyz[2], row[3] * m - xyz.reduce((sum, value, axis) => sum + value * center[axis], 0)];
    }) as CameraMatrix;
  const errors = points.map(point => {
    const image = project(matrix, point.pointMm);
    return image ? Math.hypot(image[0] - point.imagePx[0], image[1] - point.imagePx[1]) : Infinity;
  });
  const rmsPx = Math.hypot(...errors) / Math.sqrt(points.length);
  if (rmsPx > span * .004) return;
  return { matrix, rmsPx };
}

function maskLoops(width: number, height: number, loops: Vec2[][], data: Uint8Array, minY = 0, maxY = height) {
  for (let py = minY; py < maxY; py++) {
    const crossings: number[] = [];
    const y = py + .5;
    for (const loop of loops) for (let i = 0; i < loop.length; i++) {
      const a = loop[i], b = loop[(i + 1) % loop.length];
      if ((a[1] > y) !== (b[1] > y))
        crossings.push(a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]));
    }
    crossings.sort((a, b) => a - b);
    for (let i = 0; i + 1 < crossings.length; i += 2) {
      const left = Math.max(0, Math.ceil(crossings[i] - .5)), right = Math.min(width, Math.ceil(crossings[i + 1] - .5));
      if (left < right) data.fill(1, py * width + left, py * width + right);
    }
  }
}

function boundary(mask: Uint8Array, ignored: Uint8Array, width: number, height: number) {
  const points: number[] = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x;
    if (!mask[i] || ignored[i]) continue;
    if (x === 0 || x === width - 1 || y === 0 || y === height - 1 ||
        [i - 1, i + 1, i - width, i + width].some(at => !mask[at] && !ignored[at]))
      points.push(i);
  }
  return points;
}

function fillInterior(mask: Uint8Array, width: number, height: number) {
  const visited = new Uint8Array(mask.length), queue = new Int32Array(mask.length);
  let write = 0;
  function mark(i: number) {
    if (!mask[i] && !visited[i]) {
      visited[i] = 1;
      queue[write++] = i;
    }
  }
  for (let x = 0; x < width; x++) { mark(x); mark((height - 1) * width + x); }
  for (let y = 0; y < height; y++) { mark(y * width); mark(y * width + width - 1); }
  for (let read = 0; read < write; read++) {
    const i = queue[read], x = i % width;
    if (x) mark(i - 1);
    if (x < width - 1) mark(i + 1);
    if (i >= width) mark(i - width);
    if (i < mask.length - width) mark(i + width);
  }
  for (let i = 0; i < mask.length; i++) if (!visited[i]) mask[i] = 1;
}

// Exact squared Euclidean distance on the evaluation grid, with a 1D transform along each axis.
function distances(points: number[], width: number, height: number) {
  const field = new Float64Array(width * height).fill(1e12);
  for (const i of points) field[i] = 0;
  const span = Math.max(width, height), index = new Int32Array(span), joints = new Float64Array(span + 1);
  const values = new Float64Array(span);
  const pass = (size: number, step: number, start: number) => {
    for (let i = 0; i < size; i++) values[i] = field[start + i * step];
    let m = 0;
    index[0] = 0;
    joints[0] = -Infinity;
    joints[1] = Infinity;
    for (let q = 1; q < size; q++) {
      const cross = () => (values[q] - values[index[m]] + q * q - index[m] * index[m]) / (2 * (q - index[m]));
      let x = cross();
      while (x <= joints[m]) { m--; x = cross(); }
      index[++m] = q;
      joints[m] = x;
      joints[m + 1] = Infinity;
    }
    m = 0;
    for (let i = 0; i < size; i++) {
      while (joints[m + 1] < i) m++;
      field[start + i * step] = values[index[m]] + (i - index[m]) ** 2;
    }
  };
  for (let y = 0; y < height; y++) pass(width, 1, y * width);
  for (let x = 0; x < width; x++) pass(height, width, x);
  return field;
}

/** Compare actual delivered GLB triangles under the frozen camera. Camera fit never reads these bytes. */
export function verifyPhotoProjection(glb: Buffer, reference: FrozenPhotoReference, source: Buffer, scene?: Scene) {
  const { width: inputWidth, height: inputHeight } = reference.imageSize;
  const span = Math.max(inputWidth, inputHeight);
  const scale = reference.checkLongSide / span;
  const width = Math.round(inputWidth * scale), height = Math.round(inputHeight * scale);
  if (createHash('sha256').update(source).digest('hex') !== reference.imageSha256 ||
      !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || Math.min(width, height) < 32 ||
      reference.checkLongSide < 256 || reference.checkLongSide > 2048 ||
      reference.fitLongSide === reference.checkLongSide || !reference.contours.length ||
      (reference.partExteriorsOnly && !reference.partIds?.length) ||
      !reference.heldOut.length || reference.heldOut.some(point => reference.fitLandmarkIds.includes(point.id)))
    throw Error('Проверка изображения требует исходные байты и отдельные контрольные точки и разрешение.');

  const expected = new Uint8Array(width * height), actual = new Uint8Array(width * height);
  const ignored = new Uint8Array(width * height);
  const scaled = ([x, y]: Vec2): Vec2 => [x * scale, y * scale];
  const contours = reference.contours.map(loop => loop.map(scaled));
  const sourceMask = reference.evaluationMask;
  if (sourceMask) {
    if (sourceMask.width !== width || sourceMask.height !== height || sourceMask.pixels.length !== expected.length)
      throw Error('Маска источника задана в другом разрешении.');
    expected.set(sourceMask.pixels);
  } else maskLoops(width, height, contours, expected);
  if (reference.ignored?.length) maskLoops(width, height, reference.ignored.map(loop => loop.map(scaled)), ignored);
  const requested = reference.partIds?.length ? new Set(reference.partIds) : undefined;
  const featureRoles = new Set(reference.heldOut.flatMap(point => point.partRole && !point.edge ? [point.partRole] : []));
  const creaseRoles = new Set(reference.heldOut.flatMap(point => point.partRole && point.edge === 'crease' ? [point.partRole] : []));
  const creases = creaseRoles.size ? photoCreaselines(reference.camera, creaseRoles) : undefined;
  const roles = featureRoles.size || creaseRoles.size ?
    new Map([...scene?.panels ?? [], ...scene?.solids ?? []].map(part => [part.id, part.role])) : undefined;
  const features = new Map([...featureRoles].map(role => [role, new Uint8Array(width * height)]));
  const partExteriors = reference.partExteriorsOnly ? new Map<string, Uint8Array>() : undefined;
  const strokes = reference.drawingStrokes?.map(stroke => ({ stroke, spans: [] as Vec2[] })) ?? [];
  for (const { partId, triangle } of readGlbTriangles(glb, scene, undefined, requested)) {
    const role = partId ? roles?.get(partId) : undefined;
    creases?.add(triangle, role);
    const points = triangle.map(point => project(reference.camera, point));
    if (!points.every(point => point !== undefined)) continue;
    const outline = points as Vec2[];
    for (const { stroke, spans } of strokes) {
      const span = strokeSlice(outline, stroke.yPx);
      if (span) spans.push(span);
    }
    const loop = outline.map(scaled);
    const ys = loop.map(point => point[1]);
    const top = Math.max(0, Math.floor(Math.min(...ys))), bottom = Math.min(height, Math.ceil(Math.max(...ys)));
    let target: Uint8Array = actual;
    if (partExteriors && partId) {
      target = partExteriors.get(partId) ?? new Uint8Array(actual.length);
      partExteriors.set(partId, target);
    }
    maskLoops(width, height, [loop], target, top, bottom);
    const feature = role ? features.get(role) : undefined;
    if (feature) maskLoops(width, height, [loop], feature, top, bottom);
  }
  for (const part of partExteriors?.values() ?? []) {
    fillInterior(part, width, height);
    for (let i = 0; i < part.length; i++) actual[i] |= part[i];
  }
  if (reference.exteriorOnly) fillInterior(actual, width, height);
  let intersection = 0, union = 0;
  for (let i = 0; i < actual.length; i++) if (!ignored[i]) {
    if (actual[i] && expected[i]) intersection++;
    if (actual[i] || expected[i]) union++;
  }
  const silhouetteIoU = union ? intersection / union : 0;
  const edgeMask = reference.matchEdgesAcrossMask ? new Uint8Array(ignored.length) : ignored;
  const fullSourceEdge = boundary(expected, edgeMask, width, height), fullGeneratedEdge = boundary(actual, edgeMask, width, height);
  const observed = reference.matchEdgesAcrossMask === 'observed-transitions';
  const sourceEdge = observed ? boundary(expected, ignored, width, height) : fullSourceEdge.filter(point => !ignored[point]);
  const generatedEdge = observed ? boundary(actual, ignored, width, height) : fullGeneratedEdge.filter(point => !ignored[point]);
  const points = reference.contours.flat();
  const side = (axis: number) => Math.max(...points.map(point => point[axis])) - Math.min(...points.map(point => point[axis]));
  const extent = Math.min(side(0), side(1)) * scale;
  if (extent < 100 || !sourceEdge.length) throw Error('Контур имеет недостаточное разрешение для допуска 1%.');
  const toGenerated = distances(fullGeneratedEdge, width, height), toSource = distances(fullSourceEdge, width, height);
  let peak = { square: 0, i: sourceEdge[0], direction: 'source-to-mesh' as 'source-to-mesh' | 'mesh-to-source' };
  for (const i of sourceEdge) if (toGenerated[i] > peak.square)
    peak = { square: toGenerated[i], i, direction: 'source-to-mesh' };
  for (const i of generatedEdge) if (toSource[i] > peak.square)
    peak = { square: toSource[i], i, direction: 'mesh-to-source' };
  const boundaryFraction = Math.sqrt(peak.square) / extent;
  const featureDistance = new Map([...features].map(([role, mask]) => {
    const edges = boundary(mask, edgeMask, width, height);
    return [role, edges.length ? distances(edges, width, height) : undefined] as const;
  }));
  const heldOut = reference.heldOut.map(point => {
    const [x, y] = scaled(point.imagePx);
    const u = Math.floor(x), v = Math.floor(y);
    const outside = u < 0 || v < 0 || u >= width || v >= height || ignored[v * width + u];
    if (point.edge === 'crease' && point.partRole) {
      const nearest = !outside ? creases?.nearest(point.partRole, point.imagePx) : undefined;
      return { id: point.id, partRole: point.partRole, predictedPx: nearest?.xy,
        ...(!nearest && { missing: true as const }),
        boundaryFraction: nearest ? nearest.distance * scale / extent : Infinity };
    }
    const edge = point.partRole ? featureDistance.get(point.partRole) : toGenerated;
    return { id: point.id, partRole: point.partRole,
      ...(!edge && { missing: true as const }),
      boundaryFraction: outside || !edge ? Infinity : Math.sqrt(edge[v * width + u]) / extent };
  });
  const drawingStrokes = strokes.map(({ stroke, spans }) => measureDrawingStroke(stroke, spans, extent / scale));
  const pass = silhouetteIoU >= appearanceLimits.silhouetteIoU && boundaryFraction <= appearanceLimits.boundaryFraction &&
    [...heldOut, ...drawingStrokes].every(point => point.boundaryFraction <= appearanceLimits.boundaryFraction);
  return { pass, silhouetteIoU, boundaryFraction, heldOut, resolution: { width, height },
    ...(drawingStrokes.length && { drawingStrokes }),
    peak: { direction: peak.direction, imagePx: [(peak.i % width + .5) / scale, (Math.floor(peak.i / width) + .5) / scale],
      distancePx: Math.sqrt(peak.square) / scale },
    scope: reference.exteriorOnly ? 'exterior' as const : 'visible-silhouette' as const };
}
