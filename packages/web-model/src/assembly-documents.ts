import type { AssemblyDocumentPlan, AssemblyDocumentScope, AssemblyDocumentView } from './assembly-document-types.js';
import { unresolvedFastenersNote } from './b3d-fastener-coverage.js';
import { b3dBodyCoverageNotes } from './b3d-preview-coverage.js';
import { glbParts, glbTriangles, readGlbArtifact, type GlbArtifact, type GlbPart, type WorldTriangle } from './glb-artifact.js';
import type { PreviewPart, Scene, ScenePanel, Solid, Vec2, Vec3 } from './spec.js';

type SourcePart = ScenePanel | Solid | PreviewPart;
type DocumentNode = Omit<AssemblyDocumentScope, 'views'> & { parent?: string };
type MeshTriangle = { points: WorldTriangle; normal: Vec3 };
type PartMesh = { part: SourcePart; triangles: MeshTriangle[]; tint: Vec3 };
type GeometryIndex = { asset: GlbArtifact; meshById: ReadonlyMap<string, { mesh: GlbPart }> };
type DocumentRevision = { id: string; number: number };
type Direction = readonly [number, number];
type ProjectedTriangle = { id: string; points: [Vec2, Vec2, Vec2]; depth: number; area: number; color: string };

const productKey = 'product';
const orderNote = 'Порядок монтажа не подтверждён.';
const maxParts = 5000;
const maxGroups = 6000;
const maxGroupDepth = 64;
const maxGlbMetadataBytes = 8 * 1024 * 1024;
const maxNodes = 24_000;
const maxTriangles = 32_000;
const maxSvgBytes = 6 * 1024 * 1024;
const svgHeaderReserve = 32 * 1024;
const maxCoordinateMm = 2_000_000;
const maxNumberMarks = 18;
const directions = [[1, 1], [1, -1], [-1, 1], [-1, -1]] as const;
const palette: Vec3[] = [
  [180, 203, 219], [223, 195, 164], [177, 201, 188], [203, 188, 219], [224, 185, 176], [191, 204, 172],
];
const page = { width: 960, height: 720, left: 44, top: 122, diagramWidth: 872, diagramHeight: 470 };
const symbols: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

function sourceParts(scene: Scene): SourcePart[] {
  return [...scene.panels, ...(scene.solids ?? []), ...(scene.previewParts ?? [])];
}

function uniqueById<T extends { id: string }>(items: readonly T[]): Map<string, T> {
  const known = new Map<string, T>();
  const ambiguous = new Set<string>();
  for (const item of items) {
    if (known.has(item.id)) {
      known.delete(item.id);
      ambiguous.add(item.id);
    } else if (!ambiguous.has(item.id)) known.set(item.id, item);
  }
  return known;
}

function isRoom(part: SourcePart): boolean {
  return part.moduleId === 'room-context' || part.role === 'room-wall' || part.role === 'room-floor';
}

function confirmedParents(groups: ReadonlyMap<string, NonNullable<Scene['groups']>[number]>) {
  const parents = new Map<string, string>();
  for (const group of groups.values()) {
    const parent = group.parentId ? groups.get(group.parentId) : undefined;
    if (parent?.moduleId === group.moduleId) parents.set(group.id, parent.id);
  }
  const unconfirmed = new Set<string>();
  for (const id of groups.keys()) {
    const path: string[] = [];
    const positions = new Map<string, number>();
    let current: string | undefined = id;
    while (current !== undefined && path.length <= maxGroupDepth) {
      const previous = positions.get(current);
      if (previous !== undefined) {
        for (const member of path.slice(previous)) unconfirmed.add(member);
        break;
      }
      positions.set(current, path.length);
      path.push(current);
      current = parents.get(current);
    }
    if (path.length > maxGroupDepth) unconfirmed.add(id);
  }
  for (const id of unconfirmed) parents.delete(id);
  return parents;
}

function childViews(node: DocumentNode, childNodes: ReadonlyMap<string, DocumentNode[]>): AssemblyDocumentView[] {
  const views: AssemblyDocumentView[] = [{ key: 'overview', title: 'Общий вид', partIds: node.partIds }];
  const compositions = new Set<string>();
  const pending = [...(childNodes.get(node.key) ?? [])].reverse();
  while (pending.length) {
    const child = pending.pop()!;
    if (child.partIds.length === node.partIds.length) {
      // Пропускаем уровни с тем же составом и оставляем первый меньший узел.
      pending.push(...[...(childNodes.get(child.key) ?? [])].reverse());
      continue;
    }
    const composition = JSON.stringify(child.partIds);
    if (compositions.has(composition)) continue;
    compositions.add(composition);
    views.push({ key: child.key, title: child.title, partIds: child.partIds });
  }
  return views;
}

export function createAssemblyDocumentPlan(scene: Scene): AssemblyDocumentPlan {
  const { unresolvedB3dFasteners } = scene;
  const geometryNotes = b3dBodyCoverageNotes(scene);
  const notes = { orderNote, ...(unresolvedB3dFasteners && { unresolvedB3dFasteners }),
    ...(geometryNotes.length && { geometryNotes }) };
  const allParts = sourceParts(scene);
  const sourceGroups = scene.groups ?? [];
  if (allParts.length > maxParts || sourceGroups.length > maxGroups || scene.modules.length > maxParts)
    return { scopes: [], ...notes };
  const parts = [...uniqueById(allParts).values()].filter(part => !isRoom(part) &&
    !('primitive' in part && part.primitive === 'lines'));
  if (!parts.length) return { scopes: [], ...notes };
  const modules = uniqueById(scene.modules);
  modules.delete('room-context');
  const groups = uniqueById(sourceGroups);
  for (const group of groups.values()) if (!modules.has(group.moduleId)) groups.delete(group.id);
  const parents = confirmedParents(groups);
  const product: DocumentNode = { key: productKey, kind: 'product', title: scene.name, partIds: parts.map(part => part.id) };
  const moduleNodes = new Map([...modules.values()].map((module): [string, DocumentNode] => [module.id, {
    key: `module:${module.id}`, kind: 'module', title: module.name, partIds: [], parent: productKey,
  }]));
  const groupNodes = new Map([...groups.values()].map((group): [string, DocumentNode] => {
    const parent = parents.get(group.id);
    return [group.id, {
      key: `group:${group.id}`, kind: 'group', title: group.name, partIds: [],
      parent: parent === undefined ? `module:${group.moduleId}` : `group:${parent}`,
    }];
  }));
  for (const part of parts) {
    moduleNodes.get(part.moduleId)?.partIds.push(part.id);
    const direct = part.groupId ? groups.get(part.groupId) : undefined;
    if (direct?.moduleId !== part.moduleId) continue;
    for (let id: string | undefined = direct.id; id !== undefined; id = parents.get(id)) {
      groupNodes.get(id)!.partIds.push(part.id);
    }
  }
  const nodes = [product, ...moduleNodes.values(), ...groupNodes.values()].filter(node => node.partIds.length);
  const childNodes = new Map<string, DocumentNode[]>();
  for (const node of nodes) {
    if (node.parent === undefined) continue;
    const children = childNodes.get(node.parent);
    if (children) children.push(node);
    else childNodes.set(node.parent, [node]);
  }
  return { ...notes, scopes: nodes.map(node => ({
    key: node.key, kind: node.kind, title: node.title, partIds: node.partIds, views: childViews(node, childNodes),
  })) };
}

function triangleCount(asset: GlbArtifact, part: GlbPart, remaining: number): number | undefined {
  let triangles = 0;
  for (const primitive of part.primitives) {
    const count = asset.doc.accessors[primitive.indices ?? primitive.attributes.POSITION]?.count;
    if (!Number.isSafeInteger(count) || count < 3 || count % 3 !== 0) return undefined;
    triangles += count / 3;
    if (triangles > remaining) return undefined;
  }
  return triangles;
}

function triangleNormal([a, b, c]: WorldTriangle): Vec3 {
  const [u, v, w] = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const [x, y, z] = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  return [v * z - w * y, w * x - u * z, u * y - v * x];
}

function trianglesOf(asset: GlbArtifact, mesh: GlbPart): MeshTriangle[] {
  const triangles: MeshTriangle[] = [];
  try {
    for (const points of glbTriangles(asset, mesh)) {
      if (points.some(point => point.some(value => !Number.isFinite(value) || Math.abs(value) > maxCoordinateMm))) return [];
      const normal = triangleNormal(points);
      if (Math.hypot(...normal) > 1e-8) triangles.push({ points, normal });
    }
  } catch {
    return [];
  }
  return triangles;
}

function indexGeometry(bytes: Buffer, partsById: ReadonlyMap<string, SourcePart>): GeometryIndex | undefined {
  if (bytes.length < 20 || bytes.readUInt32LE(12) > maxGlbMetadataBytes) return undefined;
  try {
    const asset = readGlbArtifact(bytes);
    const roots = asset.doc.scenes[asset.doc.scene ?? 0].nodes.length;
    if (asset.doc.nodes.length > maxNodes || roots > maxNodes ||
      asset.doc.nodes.reduce((links, node) => links + (node.children?.length ?? 0), roots) > maxNodes) return undefined;
    const meshById = uniqueById([...glbParts(asset)].flatMap(mesh =>
      mesh.id && partsById.has(mesh.id) ? [{ id: mesh.id, mesh }] : []));
    return { asset, meshById };
  } catch {
    return undefined;
  }
}

function viewMeshes({ asset, meshById }: GeometryIndex, selected: readonly SourcePart[]): PartMesh[] | undefined {
  try {
    let remaining = maxTriangles, remainingSvgBytes = maxSvgBytes - svgHeaderReserve;
    const tints = new Map<string, Vec3>();
    const result: PartMesh[] = [];
    for (const part of selected) {
      const mesh = meshById.get(part.id)?.mesh;
      const count = mesh && triangleCount(asset, mesh, remaining);
      if (!mesh || !count) continue;
      const svgBytes = count * (120 + Buffer.byteLength(xml(part.id)));
      if (svgBytes > remainingSvgBytes) continue;
      remaining -= count;
      remainingSvgBytes -= svgBytes;
      const triangles = trianglesOf(asset, mesh);
      if (!triangles.length) continue;
      const key = part.groupId ?? part.moduleId;
      let tint = tints.get(key);
      if (!tint) {
        tint = palette[tints.size % palette.length];
        tints.set(key, tint);
      }
      result.push({ part, triangles, tint });
    }
    return result;
  } catch {
    return undefined;
  }
}

function facing([nx, ny, nz]: Vec3, [sx, sz]: Direction): number {
  return Math.abs(sx * nx + ny + sz * nz);
}

function chooseDirection(meshes: PartMesh[]): Direction {
  let best: Direction = directions[0], count = 0;
  for (const direction of directions) {
    const visible = meshes.filter(mesh => mesh.triangles.some(triangle => facing(triangle.normal, direction) > 1e-8)).length;
    if (visible === meshes.length) return direction;
    if (visible > count) { best = direction; count = visible; }
  }
  return best;
}

function projectMeshes(meshes: PartMesh[], direction: Direction): ProjectedTriangle[] {
  const [sx, sz] = direction;
  const screen = ([x, y, z]: Vec3): Vec2 => [(sx * x - sz * z) / Math.SQRT2, (sx * x + sz * z - 2 * y) / Math.sqrt(6)];
  const depth = ([x, y, z]: Vec3) => sx * x + y + sz * z;
  const projected: ProjectedTriangle[] = [];
  for (const { part, tint, triangles } of meshes) for (const { points, normal } of triangles) {
    const area = facing(normal, direction);
    if (area <= 1e-8) continue;
    const lighting = .72 + .28 * Math.abs(normal[0] * .38 + normal[1] * .84 - normal[2] * .38) / Math.hypot(...normal);
    const color = '#' + tint.map(channel => Math.round(channel * lighting).toString(16).padStart(2, '0')).join('');
    projected.push({ id: part.id, points: [screen(points[0]), screen(points[1]), screen(points[2])],
      depth: points.reduce((sum, point) => sum + depth(point), 0) / 3, area, color });
  }
  return projected.sort((a, b) => a.depth - b.depth);
}

function pageProjection(triangles: ProjectedTriangle[]) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const triangle of triangles) for (const [x, y] of triangle.points) {
    minX = Math.min(minX, x); minY = Math.min(minY, y);
    maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
  }
  const width = maxX - minX, height = maxY - minY;
  const scale = Math.min(page.diagramWidth / width, page.diagramHeight / height);
  const left = page.left + (page.diagramWidth - width * scale) / 2;
  const top = page.top + (page.diagramHeight - height * scale) / 2;
  return ([x, y]: Vec2): Vec2 => [left + (x - minX) * scale, top + (y - minY) * scale];
}

function xml(value: string) {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/gu, '�').replace(/[&<>"']/gu, symbol => symbols[symbol]);
}

const trunc = (value: string, limit: number) => value.length <= limit ? value : value.slice(0, limit - 1) + '…';
const coordinate = (value: number) => Number(value.toFixed(3));
const text = (value: string, x: number, y: number, size: number, fill = '#172d40') =>
  `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}">${xml(value)}</text>`;

function containsPoint([x, y]: Vec2, [a, b, c]: [Vec2, Vec2, Vec2]): boolean {
  const side = ([u, v]: Vec2, [s, t]: Vec2) => (s - u) * (y - v) - (t - v) * (x - u);
  const ab = side(a, b), bc = side(b, c), ca = side(c, a);
  return (ab >= 0 && bc >= 0 && ca >= 0) || (ab <= 0 && bc <= 0 && ca <= 0);
}

function picturedPartAt(point: Vec2, triangles: readonly ProjectedTriangle[]): string | undefined {
  for (let index = triangles.length - 1; index >= 0; index--) {
    if (containsPoint(point, triangles[index].points)) return triangles[index].id;
  }
}

function numberMarks(parts: readonly SourcePart[], triangles: ProjectedTriangle[], project: (point: Vec2) => Vec2): string[] {
  const anchors = new Map<string, ProjectedTriangle>();
  for (const triangle of triangles) {
    const previous = anchors.get(triangle.id);
    if (!previous || previous.area <= triangle.area) anchors.set(triangle.id, triangle);
  }
  const rectangles: { x: number; y: number; halfWidth: number }[] = [];
  const marks: string[] = [];
  let attempts = 0;
  for (const [index, part] of parts.entries()) {
    const anchor = anchors.get(part.id);
    if (!anchor) continue;
    if (++attempts > maxNumberMarks * 3) break;
    const center = anchor.points.reduce(([x, y], [u, v]): Vec2 => [x + u / 3, y + v / 3], [0, 0]);
    // Учитываем тот же порядок перекрытия, в котором треугольники будут нарисованы.
    if (picturedPartAt(center, triangles) !== part.id) continue;
    const number = ('sourcePartNumber' in part ? part.sourcePartNumber?.trim() : undefined) || String(index + 1);
    const label = trunc(number, 16);
    const halfWidth = Math.max(12, label.length * 4 + 5);
    const [x, y] = project(center).map(coordinate);
    if (rectangles.some(other => Math.abs(x - other.x) < halfWidth + other.halfWidth + 4 && Math.abs(y - other.y) < 24)) continue;
    rectangles.push({ x, y, halfWidth });
    marks.push(`<g><title>${xml(part.name + ' · ' + number)}</title><rect x="${x - halfWidth}" y="${y - 10}" width="${halfWidth * 2}" height="20" rx="4" fill="white" stroke="#30495d"/><text x="${x}" y="${y + 4}" fill="#172d40" font-size="12" text-anchor="middle">${xml(label)}</text></g>`);
    if (marks.length === maxNumberMarks) break;
  }
  return marks;
}

function sameIds(first: readonly string[], second: readonly string[]): boolean {
  return first.length === second.length && first.every((id, index) => id === second[index]);
}

export function createAssemblyDocumentRenderer(scene: Scene, glb: Buffer) {
  const plan = createAssemblyDocumentPlan(scene);
  const parts = sourceParts(scene);
  const partsById = uniqueById(parts);
  const scopesByKey = new Map(plan.scopes.map(scope => [scope.key, scope]));
  let geometry: GeometryIndex | null | undefined;

  function render(scope: AssemblyDocumentScope, view: AssemblyDocumentView, revision: DocumentRevision): string | undefined {
    const canonical = scopesByKey.get(scope.key);
    const chosen = canonical?.views.find(item => item.key === view.key);
    if (!canonical || canonical.kind !== scope.kind || !chosen ||
      !sameIds(scope.partIds, canonical.partIds) || !sameIds(view.partIds, chosen.partIds)) return undefined;
    // У повторного запроса используется уже проверенный индекс, включая случай повреждённого GLB.
    if (geometry === undefined) geometry = indexGeometry(glb, partsById) ?? null;
    if (!geometry) return undefined;
    const selected = chosen.partIds.map(id => partsById.get(id)!);
    const meshes = viewMeshes(geometry, selected);
    if (!meshes?.length) return undefined;
    const triangles = projectMeshes(meshes, chooseDirection(meshes));
    if (!triangles.length) return undefined;
    const project = pageProjection(triangles);
    const polygons = triangles.map(triangle => {
      const points = triangle.points.map(point => project(point).map(coordinate).join(',')).join(' ');
      return `<polygon points="${points}" fill="${triangle.color}" stroke="${triangle.color}" data-part-id="${xml(triangle.id)}"/>`;
    });
    const pictured = new Set(triangles.map(triangle => triangle.id));
    const marks = numberMarks(parts, triangles, project);
    const status = pictured.size < selected.length
      ? `Показано ${pictured.size} из ${selected.length} деталей. Для остальных геометрия листа недоступна.`
      : `Деталей на виде ${pictured.size}`;
    const caption = canonical.kind === 'product' ? chosen.title : `${canonical.title} · ${chosen.title}`;
    const additional: string[] = [];
    if (selected.some(part => 'appearanceEditable' in part && part.source !== 'b3d')) additional.push('Геометрия 3D-просмотра SketchUp');
    if (scene.importWarnings?.some(warning => pictured.has(warning.partId))) additional.push('Часть обработок требует сверки с B3D');
    if (marks.length < pictured.size) additional.push(`Номера на листе ${marks.length} из ${pictured.size}`);
    const footer = [additional.join(' · '),
      plan.unresolvedB3dFasteners ? unresolvedFastenersNote(plan.unresolvedB3dFasteners) : '',
      ...plan.geometryNotes ?? [], plan.orderNote].filter(Boolean);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${page.width}" height="${page.height}" viewBox="0 0 ${page.width} ${page.height}" role="img" aria-labelledby="assembly-title" data-revision-id="${xml(revision.id)}" data-scope="${xml(canonical.key)}" data-view="${xml(chosen.key)}">
  <title id="assembly-title">${xml(scene.name + ' · ' + caption)}</title>
  <rect width="100%" height="100%" fill="white"/>
  <g font-family="DejaVu Sans,sans-serif">
    ${text(trunc(scene.name, 60), 38, 48, 28)}
    ${text(trunc(caption, 88), 39, 82, 19)}
    ${text(`Редакция ${String(revision.number).padStart(2, '0')}`, 39, 105, 13, '#435569')}
    <g stroke-width=".35" stroke-linejoin="round">${polygons.join('')}</g>
    ${marks.join('')}
    <path d="M 38 620 H 922" stroke="#b6c1cc"/>
    ${text(status, 38, 638, 14)}
    ${footer.map((note, index) => text(note, 38, 655 + 11 * index, 11, '#435569')).join('')}
  </g>
</svg>`;
    return Buffer.byteLength(svg) <= maxSvgBytes ? svg : undefined;
  }

  // План используется для канонической сверки каждого запроса к рендереру.
  for (const scope of plan.scopes) {
    Object.freeze(scope.partIds);
    for (const view of scope.views) {
      Object.freeze(view.partIds);
      Object.freeze(view);
    }
    Object.freeze(scope.views);
    Object.freeze(scope);
  }
  Object.freeze(plan.scopes);
  if (plan.geometryNotes) Object.freeze(plan.geometryNotes);
  return { plan: Object.freeze(plan), render };
}

export function renderAssemblyViewSvg(
  scene: Scene, glb: Buffer, scope: AssemblyDocumentScope, view: AssemblyDocumentView, revision: DocumentRevision,
): string | undefined {
  return createAssemblyDocumentRenderer(scene, glb).render(scope, view, revision);
}
