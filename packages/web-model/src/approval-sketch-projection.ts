import type { SketchDimension, SketchMaterial, SketchPoint, SketchProjection, SketchView, SketchViewId } from './approval-sketch-types.js';
import { unresolvedFastenersNote } from './b3d-fastener-coverage.js';
import { b3dBodyCoverageNotes } from './b3d-preview-coverage.js';
import { glbParts, glbTriangles, readGlbArtifact, type GlbArtifact, type GlbPart, type WorldTriangle } from './glb-artifact.js';
import type { PreviewPart, Scene, ScenePanel, Solid, Vec3 } from './spec.js';

type SourcePart = ScenePanel | Solid | PreviewPart;
type SourceMesh = { part: SourcePart; triangles: WorldTriangle[]; fill: string };
type ModelView = Exclude<SketchViewId, 'blank'>;
type Extents = { left: SketchPoint; right: SketchPoint; top: SketchPoint; bottom: SketchPoint };
type DrawnTriangle = { points: [SketchPoint, SketchPoint, SketchPoint]; depth: number; fill: string };
type PlaneMesh = { part: SourcePart; extents: Extents; triangles: DrawnTriangle[] };
type Frame = { widthMm: number; heightMm: number; margin: number; local: (point: SketchPoint) => SketchPoint };

const viewTitles = { front: 'Фронт', top: 'План', interior: 'Наполнение', blank: 'Чистый лист' } as const;
const modelViews = ['front', 'top', 'interior'] as const;
const blankSize = { widthMm: 1000, heightMm: 650 };
const maxGlbBytes = 96 * 1024 * 1024;
const maxGlbMetadataBytes = 8 * 1024 * 1024;
const maxNodes = 24_000;
const maxParts = 5000;
const maxTriangles = 12_000;
const maxCoordinateMm = 2_000_000;
const maxViewSideMm = 1_000_000;
const maxAnchors = 512;
const maxModuleViews = 12;
const maxTrianglesPerPath = 128;
const minProjectedArea = 1e-8;
const facadeRoles = new Set(['front', 'drawer-front', 'facade', 'door']);
const structuralRoles = new Set(['shelf', 'back', 'back_panel', 'partition', 'side', 'countertop', 'fixed-fascia']);
const safeColor = /^#[0-9a-f]{6}$/iu;
const defaultFill = '#c5ced6';

function emptyView(id: SketchViewId, note?: string): SketchView {
  return { id, title: viewTitles[id], ...blankSize, paths: [], anchors: [], autoDimensions: [], ...(note && { note }) };
}

export function createBlankSketchProjection(): SketchProjection {
  return { views: [emptyView('blank')], materials: [] };
}

function unavailable(note: string): SketchProjection {
  return { views: modelViews.map(id => emptyView(id, note)), materials: [] };
}

function isRoom(part: SourcePart): boolean {
  return part.moduleId === 'room-context' || part.role === 'room-wall' || part.role === 'room-floor';
}

function countsById<T extends { id: string }>(items: readonly T[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { id } of items) counts.set(id, (counts.get(id) ?? 0) + 1);
  return counts;
}

function triangleCount(asset: GlbArtifact, part: GlbPart, remaining: number): number | undefined {
  let triangles = 0;
  for (const primitive of part.primitives) {
    const count = asset.doc.accessors[primitive.indices ?? primitive.attributes.POSITION]?.count;
    if (!Number.isSafeInteger(count) || count < 3 || count % 3) return undefined;
    triangles += count / 3;
    if (triangles > remaining) return undefined;
  }
  return triangles;
}

function coordinateIsSafe(value: number): boolean {
  return Number.isFinite(value) && Math.abs(value) <= maxCoordinateMm;
}

function readTriangles(asset: GlbArtifact, mesh: GlbPart): WorldTriangle[] | undefined {
  const triangles: WorldTriangle[] = [];
  try {
    for (const triangle of glbTriangles(asset, mesh)) {
      if (!triangle.every(point => point.every(coordinateIsSafe))) return undefined;
      const [a, b, c] = triangle;
      const [x, y, z] = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const [u, v, w] = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      if (Math.hypot(y * w - z * v, z * u - x * w, x * v - y * u) > minProjectedArea) triangles.push(triangle);
    }
    return triangles;
  } catch {
    return undefined;
  }
}

function savedMeshes(scene: Scene, parts: readonly SourcePart[], bytes: Buffer) {
  if (bytes.length < 20 || bytes.length > maxGlbBytes || bytes.readUInt32LE(12) > maxGlbMetadataBytes) return undefined;
  try {
    const asset = readGlbArtifact(bytes);
    const roots = asset.doc.scenes[asset.doc.scene ?? 0].nodes.length;
    if (asset.doc.nodes.length > maxNodes || roots > maxNodes ||
      asset.doc.nodes.reduce((links, node) => links + (node.children?.length ?? 0), roots) > maxNodes) return undefined;
    const knownIds = countsById(parts);
    const byId = new Map<string, GlbPart>();
    const ambiguous = new Set<string>();
    let unmatched = false;
    for (const mesh of glbParts(asset)) {
      if (!mesh.id || !knownIds.has(mesh.id)) { unmatched = true; continue; }
      if (ambiguous.has(mesh.id)) continue;
      if (byId.has(mesh.id)) {
        byId.delete(mesh.id);
        ambiguous.add(mesh.id);
      } else byId.set(mesh.id, mesh);
    }
    const colors = new Map(scene.materials.map(material => [
      material.id, safeColor.test(material.color) ? material.color.toLowerCase() : defaultFill,
    ]));
    const meshes: SourceMesh[] = [];
    let remaining = maxTriangles;
    for (const part of parts) {
      if (isRoom(part) || 'primitive' in part && part.primitive === 'lines' || knownIds.get(part.id) !== 1) continue;
      const mesh = byId.get(part.id);
      const count = mesh && triangleCount(asset, mesh, remaining);
      if (!mesh || !count) continue;
      remaining -= count;
      const triangles = readTriangles(asset, mesh);
      if (triangles?.length) meshes.push({ part, triangles, fill: colors.get(part.materialId) ?? defaultFill });
    }
    return { meshes, unmatched };
  } catch {
    return undefined;
  }
}

function confirmedFacades(scene: Scene, parts: readonly SourcePart[]): Set<string> {
  const frontMaterials = new Set(scene.materials.filter(material => material.kind === 'front').map(material => material.id));
  const known = countsById(parts);
  const panelIds = new Set(scene.panels.filter(panel => !structuralRoles.has(panel.role)).map(panel => panel.id));
  const hidden = new Set(parts.filter(part => known.get(part.id) === 1 && (facadeRoles.has(part.role ?? '') ||
    (panelIds.has(part.id) && frontMaterials.has(part.materialId)))).map(part => part.id));
  const estimated = new Set(scene.estimatedMotionIds ?? []);
  for (const motion of scene.motions ?? []) {
    if (motion.kind !== 'door' || estimated.has(motion.id) || motion.base !== 0 && motion.base !== 1) continue;
    for (const track of motion.tracks) {
      if (track.type !== 'hinge' || !track.partIds.length ||
        !track.partIds.every(id => known.get(id) === 1) || new Set(track.partIds).size !== track.partIds.length ||
        !track.axis.every(coordinateIsSafe) || Math.hypot(...track.axis) <= minProjectedArea ||
        !track.pivot.every(coordinateIsSafe) || !Number.isFinite(track.angleDegrees) ||
        !track.angleDegrees || Math.abs(track.angleDegrees) > 360) continue;
      for (const id of track.partIds) if (panelIds.has(id)) hidden.add(id);
    }
  }
  return hidden;
}

function extend(extents: Extents | undefined, point: SketchPoint): Extents {
  if (!extents) return { left: point, right: point, top: point, bottom: point };
  const [x, y] = point;
  if (x < extents.left[0] || x === extents.left[0] && y > extents.left[1]) extents.left = point;
  if (x > extents.right[0] || x === extents.right[0] && y > extents.right[1]) extents.right = point;
  if (y < extents.top[1] || y === extents.top[1] && x > extents.top[0]) extents.top = point;
  if (y > extents.bottom[1] || y === extents.bottom[1] && x > extents.bottom[0]) extents.bottom = point;
  return extents;
}

function meshExtents(meshes: readonly PlaneMesh[]): Extents | undefined {
  let extent: Extents | undefined;
  for (const mesh of meshes) for (const point of Object.values(mesh.extents)) extent = extend(extent, point);
  return extent;
}

function project(meshes: readonly SourceMesh[], view: 'front' | 'top', xDirection: number): PlaneMesh[] {
  const screen = view === 'front'
    ? ([x, y]: Vec3): SketchPoint => [xDirection * x, -y]
    : ([x, , z]: Vec3): SketchPoint => [xDirection * x, -z];
  const depth = view === 'front' ? ([, , z]: Vec3) => -z : ([, y]: Vec3) => y;
  const result: PlaneMesh[] = [];
  for (const { part, triangles, fill } of meshes) {
    let extents: Extents | undefined;
    const drawn: DrawnTriangle[] = [];
    for (const [first, second, third] of triangles) {
      const a = screen(first), b = screen(second), c = screen(third);
      extents = extend(extend(extend(extents, a), b), c);
      const area = (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]);
      if (Math.abs(area) <= minProjectedArea) continue;
      // Одинаковое направление подконтура сохраняет заливку сгруппированных треугольников.
      drawn.push({ points: area > 0 ? [a, b, c] : [a, c, b], depth: (depth(first) + depth(second) + depth(third)) / 3, fill });
    }
    if (extents) result.push({ part, extents, triangles: drawn });
  }
  return result;
}

const rounded = (value: number) => Number(value.toFixed(6));

function localFrame(extents: Extents): Frame | undefined {
  const left = extents.left[0], top = extents.top[1];
  const spanX = extents.right[0] - left, spanY = extents.bottom[1] - top;
  const margin = Math.min(120, Math.max(20, Math.max(spanX, spanY) * .08));
  const widthMm = rounded(spanX + 2 * margin), heightMm = rounded(spanY + 2 * margin);
  if (widthMm > maxViewSideMm || heightMm > maxViewSideMm) return undefined;
  return {
    widthMm, heightMm, margin,
    local: ([x, y]) => [rounded(x - left + margin), rounded(y - top + margin)],
  };
}

function dimensionsOf(extents: Extents, frame: Frame, id: string, offset: number): SketchDimension[] {
  const left = frame.local(extents.left), right = frame.local(extents.right);
  const top = frame.local(extents.top), bottom = frame.local(extents.bottom);
  const marks: SketchDimension[] = [];
  if (right[0] > left[0]) marks.push({ id: `${id}-width`, kind: 'dimension', axis: 'horizontal', from: left, to: right, offsetMm: offset });
  if (bottom[1] > top[1]) marks.push({ id: `${id}-height`, kind: 'dimension', axis: 'vertical', from: top, to: bottom, offsetMm: offset });
  return marks;
}

function automaticDimensions(
  scene: Scene, expected: readonly SourcePart[], meshes: readonly PlaneMesh[], extents: Extents,
  frame: Frame, partial: boolean,
): { dimensions: SketchDimension[]; limitedModules: boolean } {
  const dimensions = partial ? [] : dimensionsOf(extents, frame, 'overall', rounded(frame.margin * .65));
  const pictured = new Set(meshes.map(mesh => mesh.part.id));
  const incompleteModules = new Set(expected.filter(part => !pictured.has(part.id)).map(part => part.moduleId));
  const moduleCounts = countsById(scene.modules);
  const groupedMeshes = new Map<string, PlaneMesh[]>();
  for (const mesh of meshes) {
    const members = groupedMeshes.get(mesh.part.moduleId);
    if (members) members.push(mesh);
    else groupedMeshes.set(mesh.part.moduleId, [mesh]);
  }
  let added = 0;
  for (const [index, module] of scene.modules.entries()) {
    if (incompleteModules.has(module.id) || moduleCounts.get(module.id) !== 1) continue;
    const members = groupedMeshes.get(module.id);
    if (!members?.length || !partial && members.length === meshes.length) continue;
    const region = meshExtents(members);
    if (!region) continue;
    const marks = dimensionsOf(region, frame, `module-${index + 1}`, rounded(frame.margin * .26));
    if (marks.length) {
      if (added >= maxModuleViews) return { dimensions, limitedModules: true };
      added++;
      dimensions.push(...marks);
    }
  }
  return { dimensions, limitedModules: false };
}

function drawingPaths(triangles: DrawnTriangle[], frame: Frame) {
  const paths: SketchView['paths'] = [];
  const vertices = new Map<string, SketchPoint>();
  const keyOf = (point: SketchPoint) => point.join('/');
  let current: { d: string; fill: string } | undefined, batch = 0;
  for (const triangle of triangles.sort((a, b) => a.depth - b.depth)) {
    const [a, b, c] = triangle.points.map(frame.local);
    for (const point of [a, b, c]) vertices.set(keyOf(point), point);
    const path = `M${a.join(' ')}L${b.join(' ')}L${c.join(' ')}Z`;
    if (!current || current.fill !== triangle.fill || batch >= maxTrianglesPerPath) {
      current = { d: path, fill: triangle.fill };
      paths.push(current);
      batch = 1;
    } else {
      current.d += path;
      batch++;
    }
  }
  return { paths, vertices };
}

function snapAnchors(vertices: ReadonlyMap<string, SketchPoint>, dimensions: readonly SketchDimension[]): SketchPoint[] {
  if (vertices.size <= maxAnchors) return [...vertices.values()];
  const preferred = new Map<string, SketchPoint>();
  for (const dimension of dimensions) for (const point of [dimension.from, dimension.to]) {
    const key = point.join('/');
    if (vertices.has(key)) preferred.set(key, point);
  }
  const others = [...vertices].filter(([key]) => !preferred.has(key)).map(([, point]) => point)
    .sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  const remaining = maxAnchors - preferred.size;
  return [...preferred.values(), ...Array.from({ length: remaining }, (_, i) => others[Math.floor(i * others.length / remaining)])];
}

function makeView(
  id: ModelView, scene: Scene, expected: readonly SourcePart[], meshes: PlaneMesh[], frame: Frame,
  unmatched: boolean, note?: string,
): SketchView {
  const partial = unmatched || meshes.length !== expected.length;
  const extents = meshExtents(meshes);
  const triangles = meshes.flatMap(mesh => mesh.triangles);
  const coverageNotes = b3dBodyCoverageNotes(scene);
  const { dimensions: autoDimensions, limitedModules } = extents && !coverageNotes.length
    ? automaticDimensions(scene, expected, meshes, extents, frame, partial)
    : { dimensions: [], limitedModules: false };
  const { paths, vertices } = drawingPaths(triangles, frame);
  const notes: string[] = [];
  if (partial || coverageNotes.length) notes.push('На виде показана часть сохранённой геометрии. Общий габарит требует сверки.');
  if (limitedModules) notes.push(`На одном виде показаны размеры первых ${maxModuleViews} подтверждённых модулей.`);
  if (note) notes.push(note);
  if (extents && !paths.length) notes.push('В этой проекции детали расположены ребром к листу.');
  if (scene.unresolvedB3dFasteners) notes.push(unresolvedFastenersNote(scene.unresolvedB3dFasteners));
  if (scene.importWarnings?.length) notes.push('Часть записей обработки требует сверки с исходным B3D.');
  notes.push(...coverageNotes);
  return { id, title: viewTitles[id], widthMm: frame.widthMm, heightMm: frame.heightMm,
    paths, anchors: snapAnchors(vertices, autoDimensions), autoDimensions, ...(notes.length && { note: notes.join(' ') }) };
}

function materialsOf(scene: Scene, meshes: readonly SourceMesh[]): SketchMaterial[] {
  const counts = new Map<string, number>();
  for (const { part } of meshes) counts.set(part.materialId, (counts.get(part.materialId) ?? 0) + 1);
  return scene.materials.flatMap(({ id, name }) => {
    const count = counts.get(id);
    return count ? [{ id, name, count }] : [];
  });
}

export function createSketchProjection(scene: Scene, glb: Buffer): SketchProjection {
  const parts = [...scene.panels, ...(scene.solids ?? []), ...(scene.previewParts ?? [])];
  if (parts.length > maxParts) return unavailable('Число деталей модели превышает предел одного эскиза.');
  const expected = parts.filter(part => !isRoom(part) && !('primitive' in part && part.primitive === 'lines'));
  if (!expected.length) return unavailable('В модели нет деталей для построения эскиза.');
  const source = savedMeshes(scene, parts, glb);
  if (!source?.meshes.length) return unavailable('Сохранённая геометрия модели недоступна для эскиза.');
  // Направление X такое же, как при выборе фронта в просмотре с отражением Z.
  const xDirection = scene.referenceView ? (scene.referenceView.flipDepth === false ? -1 : 1) :
    scene.previewParts?.length && !scene.previewParts.some(part => part.source === 'b3d') &&
    !scene.panels.length && !scene.solids?.length ? -1 : 1;
  const front = project(source.meshes, 'front', xDirection), top = project(source.meshes, 'top', xDirection);
  const frontFrame = localFrame(meshExtents(front)!), topFrame = localFrame(meshExtents(top)!);
  const sizeLimitNote = 'Габариты этой проекции превышают предел листа эскиза.';
  if (!frontFrame && !topFrame) return unavailable(sizeLimitNote);
  const hidden = confirmedFacades(scene, expected);
  const interior = front.filter(mesh => !hidden.has(mesh.part.id));
  const removed = front.length - interior.length;
  const interiorNote = removed === 0
    ? 'Фасады в сохранённой геометрии не подтверждены. Показан фронт модели.'
    : interior.length ? `Скрыты подтверждённые фасады — ${removed} дет.` : 'В этом виде показаны детали за подтверждёнными фасадами. Состав наполнения пуст.';
  return { materials: materialsOf(scene, source.meshes), views: [
    frontFrame ? makeView('front', scene, expected, front, frontFrame, source.unmatched) : emptyView('front', sizeLimitNote),
    topFrame ? makeView('top', scene, expected, top, topFrame, source.unmatched) : emptyView('top', sizeLimitNote),
    frontFrame
      ? makeView('interior', scene, expected.filter(part => !hidden.has(part.id)), interior, frontFrame, source.unmatched, interiorNote)
      : emptyView('interior', sizeLimitNote),
  ] };
}
