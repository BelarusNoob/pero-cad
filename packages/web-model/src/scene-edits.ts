import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { axes, flatPoint, inLoop, rectangle, sample, transformPath } from './contours.js';
import { framePoint, framedPanelBounds, geometryBounds, identity, multiplyRotation, unitQuaternion } from './frames.js';
import { applyPanelEdit } from './scene-edits-panel.js';
import type { SceneEdit, SceneEditTarget } from './scene-edits-schema.js';
import { finishOptions, materialOptions, modelError, type Frame, type Group, type Hole, type Material, type Scene, type ScenePanel, type Segment, type Solid, type Vec2, type Vec3 } from './spec.js';
import { getTextureAsset } from './texture-library.js';

type Body = ScenePanel | Solid;
type Bounds = Scene['bounds'];
type Anchor = 'min' | 'center' | 'max';
type RigidTransform = { point: (p: Vec3) => Vec3; vector: (v: Vec3) => Vec3 };
type Rotation = RigidTransform & { rotation: Frame['rotation'] };
type Selection = { parts: Set<string>; groups: Set<string>; bounds: Bounds };
type SurfaceStyle = Extract<SceneEdit, { action: 'setAppearance' }>;
type AppearanceMaterial = Material & { baseMaterialId?: string; texture?: SurfaceStyle['texture'] };

const zero: Vec3 = [0, 0, 0];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const subtract = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const same = (a: Vec3, b: Vec3) => Math.hypot(...subtract(a, b)) < 1e-9;
const parts = (scene: Scene): Body[] => [...scene.panels, ...(scene.solids ?? [])];
const panelById = (scene: Scene, id: string) => scene.panels.find((p) => p.id === id);

function invalid(message: string): never {
  throw modelError('MODEL_INVALID', message);
}

export function sceneBounds(bodies: readonly Pick<Body, 'min' | 'max'>[]): Bounds {
  const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const body of bodies) for (let i = 0; i < 3; i++) {
    min[i] = Math.min(min[i], body.min[i]);
    max[i] = Math.max(max[i], body.max[i]);
  }
  return { min, max };
}

function select(scene: Scene, target: SceneEditTarget): Selection {
  const sourceGroups = scene.groups ?? [];
  const groups = new Set<string>();
  let bodies: Body[];
  if (target.kind === 'module') {
    if (!scene.modules.some((module) => module.id === target.id)) invalid('Изделие не найдено: ' + target.id);
    for (const group of sourceGroups) if (group.moduleId === target.id) groups.add(group.id);
    bodies = parts(scene).filter((body) => body.moduleId === target.id);
  } else if (target.kind === 'group') {
    if (!sourceGroups.some((group) => group.id === target.id)) invalid('Группа не найдена: ' + target.id);
    const children = new Map<string, string[]>();
    for (const group of sourceGroups) {
      if (!group.parentId) continue;
      const descendants = children.get(group.parentId) ?? [];
      descendants.push(group.id);
      children.set(group.parentId, descendants);
    }
    const pending = [target.id];
    while (pending.length) {
      const current = pending.pop()!;
      if (groups.has(current)) invalid('В дереве групп обнаружен цикл: ' + current);
      groups.add(current);
      pending.push(...(children.get(current) ?? []));
    }
    bodies = parts(scene).filter((body) => body.groupId && groups.has(body.groupId));
  } else {
    bodies = parts(scene).filter((body) => body.id === target.id);
    if (bodies.length !== 1) invalid('Укажите одну существующую деталь: ' + target.id);
  }
  if (!bodies.length) invalid('Выбранный объект не содержит деталей: ' + target.id);
  return { parts: new Set(bodies.map((body) => body.id)), groups, bounds: sceneBounds(bodies) };
}

function anchored(bounds: Bounds, anchor: Anchor): Vec3 {
  if (anchor === 'center') return [0, 1, 2].map((i) => (bounds.min[i] + bounds.max[i]) / 2) as Vec3;
  return bounds[anchor];
}

function translation(delta: Vec3): RigidTransform {
  return { point: (p) => add(p, delta), vector: (p) => p };
}

function rotation(axis: Vec3, angleDeg: number, pivot: Vec3): Rotation {
  const size = Math.hypot(...axis);
  if (!Number.isFinite(size) || size < 1e-8) invalid('Укажите ненулевую ось поворота.');
  const half = ((angleDeg % 360) * Math.PI / 180) / 2;
  const scale = Math.sin(half) / size;
  const value: Frame['rotation'] = [scale * axis[0], scale * axis[1], scale * axis[2], Math.cos(half)];
  const step: Frame = { origin: zero, rotation: value };
  const vector = (p: Vec3): Vec3 => framePoint(step, p);
  return { point: (p) => add(pivot, vector(subtract(p, pivot))), vector, rotation: value };
}

function groupOrigin(id: string | undefined, tree: ReadonlyMap<string, Group>): Vec3 {
  let origin: Vec3 = zero;
  const visited = new Set<string>();
  while (id) {
    const group = tree.get(id);
    if (!group || visited.has(id)) invalid('Некорректная родительская группа: ' + id);
    visited.add(id);
    origin = add(origin, group.translation ?? zero);
    id = group.parentId;
  }
  return origin;
}

function transformGroups(groups: Group[] | undefined, selected: Selection, t: RigidTransform) {
  if (!selected.groups.size) return groups;
  const tree = new Map(groups?.map((g) => [g.id, g]));
  return groups?.map((group) => {
    if (!selected.groups.has(group.id)) return group;
    const position = group.translation ?? zero;
    if (group.parentId && selected.groups.has(group.parentId)) {
      const translation = t.vector(position);
      return same(position, translation) ? group : { ...group, translation };
    }
    const parent = groupOrigin(group.parentId, tree);
    const translation = subtract(t.point(add(parent, position)), parent);
    return same(position, translation) ? group : { ...group, translation };
  });
}

function transformMotions(scene: Scene, selected: Selection, t: RigidTransform) {
  return scene.motions?.map((motion) => ({
    ...motion,
    tracks: motion.tracks.map((track) => {
      const addressed = track.partIds.filter((id) => selected.parts.has(id));
      if (!addressed.length) return track;
      if (addressed.length !== track.partIds.length)
        invalid('Для переноса или поворота выберите все детали связанной траектории: ' + motion.label + '.');
      return track.type === 'slide'
        ? { ...track, offset: t.vector(track.offset) }
        : { ...track, axis: t.vector(track.axis), pivot: t.point(track.pivot) };
    }),
  }));
}

function translatedPanel(panel: ScenePanel, t: RigidTransform): ScenePanel {
  const [dx, , dz] = t.point(zero);
  return { ...panel, min: t.point(panel.min), max: t.point(panel.max),
    ...(panel.frame ? { frame: { ...panel.frame, origin: t.point(panel.frame.origin) } } : {}),
    ...(panel.bend ? { bend: { ...panel.bend, center: [panel.bend.center[0] + dx, panel.bend.center[1] + dz] } } : {}),
  };
}

function panelFrame(panel: ScenePanel): NonNullable<ScenePanel['frame']> {
  if (panel.frame) return panel.frame;
  const [u, v, n] = axes[panel.plane];
  const [width, height, thickness] = [u, v, n].map((axis) => panel.max[axis] - panel.min[axis]);
  if (panel.plane === 'xz') {
    const q = Math.SQRT1_2;
    return { width, height, thickness, origin: [panel.min[0], panel.min[1], panel.max[2]], rotation: [-q, 0, 0, q] };
  }
  return { width, height, thickness, origin: panel.min, rotation: panel.plane === 'xy' ? identity : [0.5, 0.5, 0.5, 0.5] };
}

function rotateFrame<T extends Frame>(frame: T, t: Rotation, name: string): T {
  return { ...frame, origin: t.point(frame.origin), rotation: unitQuaternion(multiplyRotation(t.rotation, frame.rotation), name) };
}

function reflectedPath(path: Segment[], height: number): Segment[] {
  const reflect = ([u, v]: Vec2): Vec2 => [u, height - v];
  return path.flatMap((segment) => segment.type === 'circle'
    ? [{ ...segment, center: reflect(segment.center) }]
    : transformPath([segment], reflect, true));
}

function rotatedFlat(panel: ScenePanel, t: Rotation): ScenePanel {
  const frame = rotateFrame(panelFrame(panel), t, panel.name);
  let { contours, holes, milling } = panel;
  if (panel.plane === 'xz') {
    contours = (contours ?? [rectangle(frame.width, frame.height)]).map((loop) => reflectedPath(loop, frame.height));
    holes = holes.map((hole) => ({ ...hole, center: [hole.center[0], frame.height - hole.center[1]] }));
    milling = milling?.map((op) => ({ ...op, path: reflectedPath(op.path, frame.height),
      profile: op.path[0]?.type === 'circle' ? op.profile : op.profile.map(([x, depth]) => [-x, depth]),
    }));
  }
  const outline = contours ?? [rectangle(frame.width, frame.height)];
  return { ...panel, plane: 'xy', frame, ...framedPanelBounds(outline, frame.thickness, frame),
    holes, ...(contours ? { contours } : {}), ...(milling ? { milling } : {}) };
}

function rotatedBend(panel: ScenePanel, t: RigidTransform, yAngle: number): ScenePanel {
  const bend = panel.bend!;
  const [x, y, z] = t.point([bend.center[0], panel.min[1], bend.center[1]]);
  const startDegrees = ((bend.startDegrees - yAngle) % 360 + 360) % 360;
  const end = startDegrees + bend.arcDegrees;
  const angles = [startDegrees, end];
  for (let a = Math.ceil(startDegrees / 90) * 90; a < end; a += 90) angles.push(a);
  const points = angles.flatMap((degrees) => {
    const a = degrees * Math.PI / 180;
    return [bend.outerRadius, bend.outerRadius - bend.thickness].map((r): Vec2 => [x + r * Math.cos(a), z + r * Math.sin(a)]);
  });
  const min: Vec3 = [Math.min(...points.map(([u]) => u)), y, Math.min(...points.map(([, v]) => v))];
  const max: Vec3 = [Math.max(...points.map(([u]) => u)), y + (panel.max[1] - panel.min[1]), Math.max(...points.map(([, v]) => v))];
  return { ...panel, min, max, bend: { ...bend, center: [x, z], startDegrees } };
}

function transformBodies(scene: Scene, selected: Selection, t: RigidTransform | Rotation, yAngle: number, preserveMotions = false): Scene {
  const turn = 'rotation' in t ? t : undefined;
  const motions = preserveMotions ? scene.motions : transformMotions(scene, selected, t);
  return {
    ...scene,
    panels: scene.panels.map((p) => {
      if (!selected.parts.has(p.id)) return p;
      if (!turn) return translatedPanel(p, t);
      return p.bend ? rotatedBend(p, t, yAngle) : rotatedFlat(p, turn);
    }),
    solids: scene.solids?.map((solid) => {
      if (!selected.parts.has(solid.id)) return solid;
      const frame = turn ? rotateFrame(solid.frame, turn, solid.name) : { ...solid.frame, origin: t.point(solid.frame.origin) };
      const bounds = turn ? geometryBounds(solid.geometry, frame) : { min: t.point(solid.min), max: t.point(solid.max) };
      return { ...solid, frame, ...bounds };
    }),
    groups: transformGroups(scene.groups, selected, t),
    ...(motions ? { motions } : {}),
  };
}

function transformScene(scene: Scene, selected: Selection, edit: Extract<SceneEdit, { action: 'rotate' }> | Vec3): Scene {
  if (Array.isArray(edit)) return same(edit, zero) ? scene : transformBodies(scene, selected, translation(edit), 0);
  if (edit.angleDeg % 360 === 0) return scene;
  const bent = scene.panels.some((p) => p.bend && selected.parts.has(p.id));
  if (bent && Math.hypot(edit.axis[0], edit.axis[2]) > Math.abs(edit.axis[1]) * 1e-10)
    invalid('Гнутую панель можно повернуть вокруг вертикальной оси Y.');
  return transformBodies(scene, selected, rotation(bent ? [0, edit.axis[1], 0] : edit.axis, edit.angleDeg, edit.pivot),
    Math.sign(edit.axis[1]) * edit.angleDeg);
}

function boardPoint(panel: ScenePanel, [u, v]: Vec2, depth: number): Vec3 {
  if (panel.bend) {
    const { center, outerRadius, startDegrees } = panel.bend;
    const angle = startDegrees * Math.PI / 180 + u / outerRadius;
    const radius = outerRadius - depth;
    return [center[0] + radius * Math.cos(angle), panel.min[1] + v, center[1] + radius * Math.sin(angle)];
  }
  return panel.frame ? framePoint(panel.frame, [u, v, depth]) : flatPoint(panel.plane, panel.min, u, v, depth);
}

const contactTolerance = 1e-4;

function localPoint(frame: Frame, p: Vec3): Vec3 {
  const [x, y, z, w] = frame.rotation;
  return framePoint({ origin: zero, rotation: [-x, -y, -z, w] }, subtract(p, frame.origin));
}

function stockContains(body: Body, point: Vec3): boolean {
  if ('geometry' in body) {
    const [x, y, z] = localPoint(body.frame, point);
    const g = body.geometry;
    if (g.kind === 'turned') return inLoop([Math.hypot(x, y), z], sample(g.profile));
    if (z < -contactTolerance || z > g.height + contactTolerance) return false;
    if (g.kind === 'extrusion') return insideContours(g.contours, [x, y]);
    const radius = g.bottomRadius + (g.topRadius - g.bottomRadius) * Math.max(0, Math.min(1, z / g.height));
    return Math.hypot(x, y) < radius;
  }

  let u: number, v: number, t: number, width: number, height: number, thickness: number;
  if (body.bend) {
    const b = body.bend;
    const x = point[0] - b.center[0], z = point[2] - b.center[1];
    const angle = Math.atan2(z, x) - b.startDegrees * Math.PI / 180;
    const tau = 2 * Math.PI;
    u = b.outerRadius * ((angle % tau + tau) % tau);
    v = point[1] - body.min[1];
    t = b.outerRadius - Math.hypot(x, z);
    width = b.outerRadius * b.arcDegrees * Math.PI / 180;
    height = body.max[1] - body.min[1];
    thickness = b.thickness;
  } else if (body.frame) {
    [u, v, t] = localPoint(body.frame, point);
    ({ width, height, thickness } = body.frame);
  } else {
    const a = axes[body.plane];
    [u, v, t] = a.map((axis) => point[axis] - body.min[axis]);
    [width, height, thickness] = a.map((axis) => body.max[axis] - body.min[axis]);
  }
  if (t < -contactTolerance || t > thickness + contactTolerance) return false;
  return body.contours
    ? insideContours(body.contours, [u, v])
    : u > 0 && u < width && v > 0 && v < height;
}

function insideContours(contours: Segment[][], point: Vec2): boolean {
  return contours.every((loop, i) => inLoop(point, sample(loop)) === (i === 0));
}

// The bore must have a witness inside the nominal footprint of a mounted part.
// Its own matching pilot is allowed to be empty, as for a screw through a handle foot.
function engagesBore(body: Body, from: Vec3, to: Vec3): boolean {
  const span = subtract(to, from);
  let enter = 0, exit = 1;
  for (let i = 0; i < 3; i++) {
    const lo = body.min[i] - from[i] - contactTolerance, hi = body.max[i] - from[i] + contactTolerance;
    if (Math.abs(span[i]) < 1e-8) {
      if (lo > 0 || hi < 0) return false;
      continue;
    }
    enter = Math.max(enter, Math.min(lo / span[i], hi / span[i]));
    exit = Math.min(exit, Math.max(lo / span[i], hi / span[i]));
    if (enter > exit) return false;
  }
  return [enter, (enter + exit) / 2, exit].some((a) => stockContains(body, add(from, span.map((v) => v * a) as Vec3)));
}

function boreDepth(hole: Hole, thickness: number): [number, number] {
  return hole.face === 'min' ? [0, hole.depth] : [thickness - hole.depth, thickness];
}

function checkEngagement(scene: Scene, host: ScenePanel, holes: Hole[], mounts: Selection[]) {
  const stock = parts(scene);
  const thickness = host.bend?.thickness ?? panelFrame(host).thickness;
  const contacts = holes.map((hole) => {
    const [lo, hi] = boreDepth(hole, thickness);
    const from = boardPoint(host, hole.center, lo);
    const to = boardPoint(host, hole.center, hi);
    return mounts.map((m) => stock.some((body) => m.parts.has(body.id) && engagesBore(body, from, to)));
  });
  if (contacts.some((row) => !row.includes(true)) || mounts.some((_, i) => !contacts.some((row) => row[i])))
    invalid('Связь крепления с указанными отверстиями не подтверждается: ' + host.name + '.');
}

function checkBoreClearance(host: ScenePanel, holes: Hole[], moved: ReadonlySet<number>) {
  const thickness = host.bend?.thickness ?? panelFrame(host).thickness;
  for (const i of moved) {
    const hole = holes[i];
    const [lo, hi] = boreDepth(hole, thickness);
    if (holes.some((other, j) => {
      if (moved.has(j)) return false;
      const [otherLo, otherHi] = boreDepth(other, thickness);
      if (hi < otherLo - contactTolerance || otherHi < lo - contactTolerance) return false;
      const gap = Math.hypot(hole.center[0] - other.center[0], hole.center[1] - other.center[1]);
      return gap <= (hole.diameter + other.diameter) / 2 + contactTolerance;
    })) invalid('Перенос крепления пересекает другое отверстие основания: ' + host.name + '.');
  }
}

function relocateMount(scene: Scene, selected: Selection, edit: Extract<SceneEdit, { action: 'relocateMount' }>): Scene {
  const host = panelById(scene, edit.host);
  if (!host) invalid('Панель основания не найдена: ' + edit.host);
  const indices = new Set(edit.holeIndices);
  if (indices.size !== edit.holeIndices.length || edit.holeIndices.some((i) => !host.holes[i]))
    invalid('Укажите неповторяющиеся индексы существующих отверстий основания: ' + host.name + '.');
  const mounts = [selected, ...(edit.fasteners ?? []).map((target) => select(scene, target))];
  const assembly: Selection = { parts: new Set(), groups: new Set(), bounds: selected.bounds };
  for (const mount of mounts) {
    for (const id of mount.parts) {
      if (id === host.id || assembly.parts.has(id)) invalid('Основание и детали крепления должны быть выбраны отдельно.');
      assembly.parts.add(id);
    }
    for (const id of mount.groups) assembly.groups.add(id);
  }

  const tracks = (scene.motions ?? []).flatMap((m) => m.tracks);
  const hostTracks = tracks.filter((track) => track.partIds.includes(host.id));
  if (hostTracks.length > 1 || [...assembly.parts].some((id) => {
    const local = tracks.filter((track) => track.partIds.includes(id));
    return local.length !== hostTracks.length || local[0] !== hostTracks[0];
  })) invalid('Основание и крепление должны принадлежать одной траектории движения.');

  checkEngagement(scene, host, edit.holeIndices.map((i) => host.holes[i]), mounts);
  const [u, v] = edit.deltaUV;
  if (!u && !v) return scene;
  const holes = host.holes.map((hole, i) => indices.has(i) ? {
    ...hole, center: [hole.center[0] + u, hole.center[1] + v] as Vec2,
  } : hole);
  checkBoreClearance(host, holes, indices);
  const updatedHost = applyPanelEdit(scene, host, { action: 'replaceHoles', target: { kind: 'part', id: host.id }, holes });
  const angle = host.bend ? -u / host.bend.outerRadius * 180 / Math.PI : 0;
  let t: RigidTransform | Rotation;
  if (host.bend && angle) {
    const [x, z] = host.bend.center;
    const turn = rotation([0, 1, 0], angle, [x, host.min[1], z]);
    t = { ...turn, point: (p) => add(turn.point(p), [0, v, 0]) };
  } else {
    // Moving vertically on a bent panel needs no additional rotation.
    const delta = host.bend ? [0, v, 0] as Vec3 : subtract(boardPoint(host, [u, v], 0), boardPoint(host, [0, 0], 0));
    t = translation(delta);
  }
  const moved = transformBodies(scene, assembly, t, angle, true);
  checkEngagement(moved, updatedHost, edit.holeIndices.map((i) => updatedHost.holes[i]), mounts);
  return { ...moved, panels: moved.panels.map((panel) => panel.id === host.id ? updatedHost : panel) };
}

function includeMaterial(scene: Scene, id: string, edge = false): Scene {
  const existing = scene.materials.find((material) => material.id === id);
  const material = existing ?? materialOptions().find((option) => option.id === id) ?? finishOptions().find((option) => option.id === id);
  if (!material) invalid('Материал отсутствует в каталоге или текущей сцене: ' + id);
  if ((material.kind === 'edge') !== edge) invalid('Материал не подходит для выбранного типа детали: ' + id);
  return existing ? scene : { ...scene, materials: [...scene.materials, material] };
}

function styleVariant(material: AppearanceMaterial, edit: SurfaceStyle): AppearanceMaterial {
  const baseMaterialId = material.baseMaterialId ?? material.id;
  const color = edit.color?.toLowerCase() ?? material.color;
  const texture = edit.texture ?? material.texture;
  if (color.toLowerCase() === material.color.toLowerCase() && isDeepStrictEqual(texture, material.texture))
    return material;
  const id = 'appearance-' + createHash('sha256').update(JSON.stringify([baseMaterialId, color, texture])).digest('hex').slice(0, 24);
  return { ...material, id, baseMaterialId, color, ...(texture ? { texture } : {}) };
}

function assignMaterial(scene: Scene, selected: Selection, edit: Extract<SceneEdit, { action: 'setMaterial' | 'setAppearance' }>): Scene {
  const source = edit.action === 'setMaterial' ? includeMaterial(scene, edit.materialId) : scene;
  if (edit.action === 'setAppearance') {
    if (!edit.color && !edit.texture) invalid('Укажите цвет или текстуру.');
    if (edit.texture && edit.texture.image !== 'none' && !getTextureAsset(edit.texture.image))
      invalid('Текстура отсутствует в локальном каталоге: ' + edit.texture.image);
  }
  const materials = new Map(source.materials.map((m) => [m.id, m]));
  const variants = new Map<string, string>();
  function set<T extends Body>(body: T): T {
    if (!selected.parts.has(body.id)) return body;
    if (edit.action === 'setMaterial') return { ...body, materialId: edit.materialId };
    let materialId = variants.get(body.materialId);
    if (!materialId) {
      const base = materials.get(body.materialId);
      if (!base) invalid('Материал детали отсутствует: ' + body.id);
      const variant = styleVariant(base, edit);
      materialId = variant.id;
      variants.set(body.materialId, materialId);
      materials.set(variant.id, variant);
    }
    return { ...body, materialId };
  }
  const panels = source.panels.map(set), solids = source.solids?.map(set);
  return { ...source, panels, solids, materials: [...materials.values()] };
}

export function applySceneEdits(base: Scene, edits?: readonly SceneEdit[]): Scene {
  if (!edits?.length) return base;
  let scene = base;
  for (const edit of edits) {
    const selected = select(scene, edit.target);
    switch (edit.action) {
      case 'rotate':
        scene = transformScene(scene, selected, edit);
        break;
      case 'relocateMount':
        scene = relocateMount(scene, selected, edit);
        break;
      case 'translate':
        scene = transformScene(scene, selected, edit.delta);
        break;
      case 'moveTo':
        scene = transformScene(scene, selected, subtract(edit.point, anchored(selected.bounds, edit.anchor ?? 'min')));
        break;
      case 'align': {
        const axis = ['x', 'y', 'z'].indexOf(edit.axis);
        let target: number;
        if ('coordinate' in edit.to) target = edit.to.coordinate;
        else {
          const reference = select(scene, edit.to.target);
          if ([...reference.parts].some((id) => selected.parts.has(id))) invalid('Опорная деталь перемещается вместе с выбранным объектом.');
          target = anchored(reference.bounds, edit.to.anchor)[axis] + (edit.to.offset ?? 0);
        }
        const delta: Vec3 = [0, 0, 0];
        delta[axis] = target - anchored(selected.bounds, edit.anchor)[axis];
        scene = transformScene(scene, selected, delta);
        break;
      }
      case 'setMaterial':
      case 'setAppearance':
        scene = assignMaterial(scene, selected, edit);
        break;
      default: {
        const panel = panelById(scene, edit.target.id);
        if (!panel) invalid('Операция поддерживается для панели: ' + edit.target.id);
        if (edit.action === 'setEdge' && edit.edge) scene = includeMaterial(scene, edit.edge.materialId, true);
        const updated = applyPanelEdit(scene, panel, edit);
        scene = { ...scene, panels: scene.panels.map((p) => p === panel ? updated : p) };
      }
    }
  }
  const bounds = sceneBounds(parts(scene));
  return { ...scene, bounds, motionWarnings: undefined };
}
