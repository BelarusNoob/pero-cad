import { Matrix4, Quaternion, Vector3 } from 'three';
import { badNative, nativeChild, nativeContour, nativeValue, readNativeArtifact, type NativePart } from './native-artifact.js';
import type { Frame, Material, Scene, ScenePanel, Segment, Solid, Vec2, Vec3 } from './spec.js';

const mm = .002;
const tau = 2 * Math.PI;
const near = (a: number, b: number) => Math.abs(a - b) <= mm;
const pointNear = (a: Vec2, b: Vec2) => near(a[0], b[0]) && near(a[1], b[1]);
const vector = (point: Vec3) => new Vector3(...point);
const partError = (id: string, text: string) => badNative('Деталь «' + id + '» — ' + text);
const basis = [new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1)];

function pose(frame: Frame) {
  return new Matrix4().compose(vector(frame.origin), new Quaternion(...frame.rotation), new Vector3(1, 1, 1));
}

function samePose(a: Matrix4, b: Matrix4) {
  return a.elements.every((value, i) => Math.abs(value - b.elements[i]) <= (i >= 12 && i < 15 ? mm : 1e-7));
}

function transform(segment: Segment, point: (p: Vec2) => Vec2, reflected: boolean): Segment {
  if (segment.type === 'circle') return { ...segment, center: point(segment.center) };
  const line = { start: point(segment.start), end: point(segment.end) };
  return segment.type === 'line' ? { type: 'line', ...line }
    : { ...segment, ...line, center: point(segment.center), clockwise: segment.clockwise !== reflected };
}

function equivalent(a: Segment, b: Segment, reverse = false) {
  if (a.type === 'circle') return b.type === 'circle' && pointNear(a.center, b.center) && near(a.radius, b.radius);
  if (b.type === 'circle' || a.type !== b.type) return false;
  return pointNear(a.start, reverse ? b.end : b.start) && pointNear(a.end, reverse ? b.start : b.end) &&
    (a.type !== 'arc' || b.type === 'arc' && pointNear(a.center, b.center) && a.clockwise === (b.clockwise !== reverse));
}

function sameRing(actual: Segment[], expected: Segment[]) {
  return actual.length === expected.length && ([false, true] as const).some(reverse => actual.some((first, index) =>
    equivalent(first, expected[0], reverse) && expected.every((segment, i) =>
      equivalent(actual[(index + (reverse ? -i : i) + actual.length) % actual.length], segment, reverse))));
}

function polygon(points: Vec2[]): Segment[] {
  return points.map((start, i) => ({ type: 'line', start, end: points[(i + 1) % points.length] }));
}

function contoursMatch(actual: Segment[], contours: Segment[][]) {
  let at = 0;
  return contours.every(expected => {
    const matching = sameRing(actual.slice(at, at + expected.length), expected);
    at += expected.length;
    return matching;
  }) && at === actual.length;
}

function sectionPolygon(parts: Segment[], thickness: number, fromNative: (p: Vec2) => Vec2): Vec2[] {
  if (parts.some((segment, i) => segment.type !== 'line' || parts[(i + 1) % parts.length].type !== 'line' ||
    !pointNear(segment.end, (parts[(i + 1) % parts.length] as Extract<Segment, { type: 'line' }>).start)))
    return badNative('сечение инструмента должно быть замкнутым многоугольником.');
  let loop = parts.map(segment => fromNative((segment as Extract<Segment, { type: 'line' }>).start));
  // Native tools extend .1 mm past a stock face. Compare only the actual cut inside stock.
  for (const [bound, direction] of [[0, 1], [thickness, -1]]) {
    const prior = loop;
    loop = prior.flatMap((a, i): Vec2[] => {
      const b = prior[(i + 1) % prior.length];
      const inside = (p: Vec2) => direction * (p[1] - bound) >= 0;
      const keep = inside(a);
      if (keep === inside(b)) return keep ? [a] : [];
      const crossing: Vec2 = [a[0] + (b[0] - a[0]) * (bound - a[1]) / (b[1] - a[1]), bound];
      return keep ? [a, crossing] : [crossing];
    });
  }
  const distinct = loop.filter((point, i) => !pointNear(point, loop[(i + loop.length - 1) % loop.length]));
  return distinct.filter((b, i) => {
    const a = distinct[(i + distinct.length - 1) % distinct.length], c = distinct[(i + 1) % distinct.length];
    return Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) >
      1e-8 * Math.max(1, Math.hypot(c[0] - a[0], c[1] - a[1]));
  });
}

function panelCoordinates(panel: ScenePanel, actual: NativePart) {
  let width: number, height: number, thickness: number, expected: Matrix4;
  const id = panel.id, bend = panel.bend;
  if (bend) {
    const { center, outerRadius, arcDegrees } = bend;
    width = outerRadius * arcDegrees * Math.PI / 180;
    height = panel.max[1] - panel.min[1];
    thickness = bend.thickness;
    expected = new Matrix4().makeTranslation(center[0], panel.min[1], center[1]);
    if (!samePose(actual.world, expected) || nativeValue(actual.node, 'Bent') !== false)
      partError(id, 'изменился центр или вид гиба.');
    const path = nativeContour(actual.node, 'BentContour');
    let angle = bend.startDegrees * Math.PI / 180;
    let total = 0;
    for (const segment of path) {
      if (segment.type !== 'arc') return partError(id, 'гиб содержит участок без дуги.');
      const start = Math.atan2(segment.start[1], segment.start[0]), end = Math.atan2(segment.end[1], segment.end[0]);
      const sweep = (end - start + tau) % tau;
      if (segment.clockwise || !pointNear(segment.center, [0, 0]) ||
          !near(Math.hypot(...segment.start), outerRadius) || !near(Math.hypot(...segment.end), outerRadius) ||
          Math.abs(Math.sin(start - angle)) > 1e-7 || Math.cos(start - angle) < 0 || sweep <= 0 || sweep > Math.PI / 2 + 1e-7)
        partError(id, 'изменился радиус или дуга гиба.');
      angle += sweep;
      total += sweep;
    }
    if (Math.abs(total - arcDegrees * Math.PI / 180) > 1e-7) partError(id, 'изменился угол гиба.');
  } else if (panel.frame) {
    ({ width, height, thickness } = panel.frame);
    expected = pose(panel.frame);
  } else {
    const [u, v, n] = panel.plane === 'xy' ? [0, 1, 2] : panel.plane === 'xz' ? [0, 2, 1] : [1, 2, 0];
    const size = panel.max.map((value, i) => value - panel.min[i]);
    [width, height, thickness] = [size[u], size[v], size[n]];
    expected = new Matrix4().makeBasis(basis[u], basis[v], basis[n]).setPosition(vector(panel.min));
  }
  if (!bend && nativeChild(actual.node, 'Bent')) partError(id, 'плоская панель стала гнутой.');
  const matrix = new Matrix4().multiplyMatrices(expected.invert(), actual.world).elements;
  if (Math.abs(matrix[8]) > 1e-7 || Math.abs(matrix[9]) > 1e-7 || Math.abs(matrix[10] - 1) > 1e-7 ||
      Math.abs(matrix[2]) > 1e-7 || Math.abs(matrix[6]) > 1e-7 || Math.abs(matrix[14]) > mm)
    partError(id, 'изменилось положение лицевой плоскости.');
  const projected = ([u, v]: Vec2): Vec2 => [matrix[0] * u + matrix[4] * v + matrix[12], matrix[1] * u + matrix[5] * v + matrix[13]];
  const reflected = matrix[0] * matrix[5] - matrix[1] * matrix[4] < 0;
  return { width, height, thickness, reflected, projected };
}

function checkBands(panel: ScenePanel, node: NativePart['node'], contour: Segment[], expected: Segment[][],
  materials: ReadonlyMap<string, Material>) {
  const bands = nativeChild(node, 'Butts')?.children ?? [];
  if (bands.length !== panel.edges.length) partError(panel.id, 'изменилось количество кромок.');
  const used = new Set<number>();
  const remaining = [...panel.edges];
  for (const band of bands) {
    const elem = nativeValue(band, 'Elem');
    if (typeof elem !== 'number' || !Number.isSafeInteger(elem) || !contour[elem] || used.has(elem))
      return partError(panel.id, 'кромка ссылается на неверный участок.');
    used.add(elem);
    const match = remaining.findIndex(edge => {
      const segment = expected[edge.contourIndex ?? 0]?.[edge.segmentIndex];
      return segment && (equivalent(contour[elem], segment) || equivalent(contour[elem], segment, true));
    });
    if (match < 0) return partError(panel.id, 'кромка перенесена на другой участок.');
    const [edge] = remaining.splice(match, 1);
    const material = materials.get(edge.materialId), width = nativeValue(band, 'Width');
    if (!material || nativeValue(band, 'Mat') !== material.name || nativeValue(band, 'Sign') !== material.name ||
      !near(Number(nativeValue(band, 'Thick')), edge.thickness) ||
      (edge.width === undefined ? width !== undefined : !near(Number(width), edge.width)))
      partError(panel.id, 'изменились материал или размер кромки.');
  }
}

function checkPanel(panel: ScenePanel, native: NativePart, materials: ReadonlyMap<string, Material>) {
  if (native.kind !== 'panel' || nativeValue(native.node, 'Type') !== 4002) partError(panel.id, 'изменился тип панели.');
  const { width, height, thickness, reflected, projected } = panelCoordinates(panel, native);
  if (!near(Number(nativeValue(native.node, 'Thick')), thickness)) partError(panel.id, 'изменилась толщина панели.');
  const contour = nativeContour(native.node, 'Contour').map(segment => transform(segment, projected, reflected));
  const expected = panel.contours ?? [polygon([[0, 0], [width, 0], [width, height], [0, height]])];
  if (!contoursMatch(contour, expected))
    partError(panel.id, 'изменился внешний контур или вырез.');
  checkBands(panel, native.node, contour, expected, materials);

  const expectedCuts = new Map((panel.milling ?? []).map(cut => ['PERO_MILLING_V1:' + cut.id, cut]));
  const holes = [...panel.holes];
  for (const cut of nativeChild(native.node, 'Cuts')?.children ?? []) {
    const sign = nativeValue(cut, 'Sign');
    const originalPath = nativeContour(cut, 'Trajectory');
    const path = originalPath.map(segment => transform(segment, projected, reflected));
    const section = nativeContour(cut, 'Contour');
    if (sign === 'BAZIS_AUTO_CIRCULAR_MILLING_V1') {
      const circle = path.length === 1 && path[0].type === 'circle' ? path[0] : undefined;
      const i = holes.findIndex(hole => circle && pointNear(hole.center, circle.center) && near(hole.diameter, 2 * circle.radius));
      if (i < 0) return partError(panel.id, 'не совпадает центр или диаметр отверстия.');
      const [hole] = holes.splice(i, 1);
      const low = hole.face === 'min' ? 0 : thickness - hole.depth;
      const high = hole.face === 'min' ? hole.depth : thickness;
      const width = hole.diameter / 2;
      const expected = polygon([[0, low], [width, low], [width, high], [0, high]]);
      if (!sameRing(polygon(sectionPolygon(section, thickness, p => p)), expected))
        partError(panel.id, 'изменилась глубина или сторона отверстия.');
      continue;
    }
    const expected = typeof sign === 'string' ? expectedCuts.get(sign) : undefined;
    if (!expected || nativeValue(cut, 'Name') !== expected.name) return partError(panel.id, 'лишняя или переименованная обработка.');
    expectedCuts.delete(sign as string);
    if (path.length !== expected.path.length || path.some((segment, i) => !equivalent(segment, expected.path[i])))
      partError(panel.id, 'изменилась траектория обработки «' + expected.name + '».');
    const reverseOffset = reflected && path[0]?.type !== 'circle';
    const cutter = polygon(sectionPolygon(section, thickness,
      ([u, v]) => [reverseOffset ? -u : u, expected.face === 'min' ? v : thickness - v]));
    const shape = polygon(sectionPolygon(polygon(expected.profile), thickness, p => p));
    if (!sameRing(cutter, shape)) partError(panel.id, 'изменилось сечение обработки «' + expected.name + '».');
  }
  if (expectedCuts.size || holes.length) partError(panel.id, 'потеряна фрезеровка или присадка.');
}

function checkSolid(solid: Solid, native: NativePart) {
  const shape = solid.geometry;
  if (native.kind !== 'solid' || !samePose(native.world, pose(solid.frame))) partError(solid.id, 'изменилось положение тела.');
  const contour = nativeContour(native.node, 'Contour');
  if (shape.kind === 'extrusion') {
    if (nativeValue(native.node, 'Type') !== 2004 || !near(Number(nativeValue(native.node, 'Thickness')), shape.height) ||
        !contoursMatch(contour, shape.contours)) partError(solid.id, 'изменилась экструзия.');
  } else {
    const trajectory = nativeContour(native.node, 'Trajectory');
    const sweep = trajectory.length === 1 && trajectory[0].type === 'circle' ? trajectory[0] : undefined;
    if (nativeValue(native.node, 'Type') !== 2001 || !sweep || !pointNear(sweep.center, [0, 0]) || !(sweep.radius > 0))
      return partError(solid.id, 'изменилась ось тела вращения.');
    const meridian = shape.kind === 'turned' ? shape.profile :
      polygon([[0, 0], [shape.bottomRadius, 0], [shape.topRadius, shape.height], [0, shape.height]]);
    if (!sameRing(contour.map(segment => transform(segment, ([x, h]) => [sweep.radius - x, h], true)), meridian))
      partError(solid.id, 'изменилось сечение тела вращения.');
  }
}

function checkMaterial(id: string, native: NativePart, expected: Material | undefined) {
  const props = native.properties;
  if (!expected || props.get('PERO_MATERIAL_ID') !== expected.id || props.get('PERO_MATERIAL_COLOR') !== expected.color ||
      nativeValue(native.node, 'Mat') !== (expected.baseMaterialId ? expected.name + ' [' + expected.id + ']' : expected.name) ||
      expected.product && props.get('PERO_MATERIAL_ARTICLE') !== expected.product.article)
    partError(id, 'изменился материал.');
  const layers = expected?.panelLayers;
  if (layers && (props.get('PERO_MATERIAL_PANEL_CORE') !== layers.core ||
      props.get('PERO_MATERIAL_FRONT_FACE') !== layers.front ||
      props.get('PERO_MATERIAL_BACK_FACE') !== layers.back))
    partError(id, 'изменились основа или облицовка панели.');
}

/** Compare the delivered native objects, cuts and poses with their engineering definitions. */
export function verifyB3dParts(bytes: Buffer, scene: Scene): void {
  const parts = readNativeArtifact(bytes);
  const materials = new Map(scene.materials.map(entry => [entry.id, entry]));
  if (parts.size !== scene.panels.length + (scene.solids?.length ?? 0)) badNative('изменилось число деталей.');
  for (const part of [...scene.panels, ...(scene.solids ?? [])]) {
    const native = parts.get(part.id);
    if (!native) return partError(part.id, 'деталь отсутствует в файле.');
    checkMaterial(part.id, native, materials.get(part.materialId));
    if ('geometry' in part) checkSolid(part, native);
    else checkPanel(part, native, materials);
  }
}
