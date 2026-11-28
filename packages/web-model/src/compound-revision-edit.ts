import { isDeepStrictEqual } from 'node:util';
import { rotateY, yawMatrix } from '@bazis/geometry';
import { z } from 'zod';
import { integrateCaseworkStile } from './compound-casework-stile.js';
import type { CompoundPhotoPlan } from './compound-design.js';
import { lowerCompoundAssembly, verifyCompoundAssemblyGeometry, type CompoundAssembly } from './compound-geometry.js';
import { axes, transformPath } from './contours.js';
import { framePoint, identity, unitQuaternion } from './frames.js';
import { id } from './geometry-schema.js';
import { makeGlb } from './glb.js';
import type { WebTurnResult } from './planner.js';
import { compileScene } from './scene.js';
import { sceneBounds } from './scene-edits.js';
import { modelError, type Frame, type Scene, type Segment, type Vec2, type Vec3, type WebSpec } from './spec.js';
import { storageFrontStileId } from './storage-composition.js';
import { verifyDeskUnderframe } from './verify-desk-underframe.js';

const axis = z.enum(['x', 'y', 'z']);
const side = z.enum(['min', 'max']);
const fitFace = { axis, side, targetId: id };
const constraint = z.discriminatedUnion('kind', [
  z.object({ ...fitFace, kind: z.literal('align'), targetSide: side }).strict(),
  z.object({ ...fitFace, kind: z.literal('contact'), targetSide: z.enum(['min', 'max', 'nearest']),
    whenMissingFixedWall: z.literal('integrateStile').optional()
      .describe('Разрешение создать неподвижную стенку у существующего делителя вместо загораживания подвижного фасада.'),
  }).strict(),
]);

export const compoundRevisionOperationSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('rotateCasework'), nodeId: id,
    angleDegrees: z.number().int().min(-270).max(270).multipleOf(90).refine(value => value !== 0)
      .describe('Относительный поворот корпуса вокруг вертикали через центр его пятна. Кратен 90°.'),
  }).strict(),
  z.object({
    action: z.literal('fitMemberToFaces'), nodeId: id,
    constraints: z.array(constraint).min(1).max(6),
    scope: z.enum(['selectedNode', 'continuousMember']).optional()
      .describe('Используйте selectedNode, когда пользователь выбрал конкретную физическую деталь. continuousMember допускает другое звено того же проверенного профиля.'),
    replaceContacts: z.array(z.object({ axis, nodeId: id }).strict()).max(6).optional()
      .describe('Существующие стыки этой детали, заменяемые подтверждёнными новыми стыками на той же оси.'),
  }).strict().describe('Пригонка крайних граней прямоугольного тела или профиля. Остальные грани фиксированы.'),
]);

export type CompoundRevisionOperation = z.infer<typeof compoundRevisionOperationSchema>;
export type CompoundFixedWallDiagnostic = {
  kind: 'fixed-wall'; nodeId: string; targetId: string; axis: 'x' | 'z';
  reason: 'missing' | 'stile-unavailable'; movingFacadePartIds: string[];
};

type Fit = Extract<CompoundRevisionOperation, { action: 'fitMemberToFaces' }>;
type Contact = Extract<CompoundAssembly['relations'][number], { kind: 'contact' }>;
type Node = CompoundAssembly['nodes'][number];
type Member = Exclude<Node, { kind: 'casework' }>;
type Side = z.infer<typeof side>;
type Index = 0 | 1 | 2;
type Yaw = 0 | 90 | 180 | 270;
type Bounds = { min: Vec3; max: Vec3 };
type Direction = { axis: Index; sign: 1 | -1 };
type Turn = { point: (value: Vec3) => Vec3; vector: (value: Vec3) => Vec3 };
const indices = { x: 0, y: 1, z: 2 } as const;
const xyz = ['x', 'y', 'z'] as const;
const epsilon = 1e-6;
const pad = .1;

function fail(message: string): never {
  throw modelError('MODEL_INVALID', message);
}

const opposite = (face: Side): Side => face === 'min' ? 'max' : 'min';
const close = (a: number, b: number) => Math.abs(a - b) <= epsilon;
const near = (a: Vec3, b: Vec3) => a.every((value, i) => Math.abs(value - b[i]) <= pad);
const yaw = (degrees: number) => ((degrees % 360 + 360) % 360) as Yaw;
const parts = (scene: Scene) => [...scene.panels, ...scene.solids ?? []];
// JSON storage normalizes signed zero in transformed motion vectors.
function sameStoredValue(a: unknown, b: unknown) {
  return isDeepStrictEqual(a, b) || a !== undefined && b !== undefined &&
    isDeepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));
}

const isModelError = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'MODEL_INVALID';
const sameDatum = (a: number, b: number) => Math.abs(a - b) <= pad;

function ownerParts(scene: Scene, node: Node) {
  const owned = parts(scene).filter(part => part.moduleId === node.id);
  if (!owned.length) fail('В текущей редакции отсутствует узел «' + node.name + '».');
  return owned;
}

function footprintTurn(scene: Scene, node: Node, angle: number): Turn {
  const bounds = sceneBounds(ownerParts(scene, node)), rotation = yawMatrix(yaw(angle));
  const center = bounds.min.map((value, i) => (value + bounds.max[i]) / 2) as Vec3;
  const vector = (value: Vec3) => rotateY(value, rotation) as Vec3;
  return { vector, point: value => vector(
    value.map((coordinate, i) => coordinate - center[i]) as Vec3,
  ).map((coordinate, i) => coordinate + center[i]) as Vec3 };
}

function verifyTurn(before: Scene, after: Scene, node: Node, turn: Turn) {
  function conflict(): never {
    return fail('Сохранённые изменения «' + node.name + '» мешают повернуть корпус и механизмы вместе.');
  }
  const owned = ownerParts(before, node), updated = new Map(ownerParts(after, node).map(part => [part.id, part]));
  if (owned.length !== updated.size) conflict();
  for (const part of owned) {
    const next = updated.get(part.id);
    const a = turn.point(part.min), b = turn.point(part.max);
    if (!next || part.materialId !== next.materialId ||
        !near(next.min, a.map((value, i) => Math.min(value, b[i])) as Vec3) ||
        !near(next.max, a.map((value, i) => Math.max(value, b[i])) as Vec3)) conflict();
  }
  const motions = new Map(after.motions?.map(motion => [motion.id, motion]));
  for (const motion of before.motions ?? []) {
    if (!motion.tracks.some(track => track.partIds.some(id => updated.has(id)))) continue;
    const next = motions.get(motion.id);
    if (!next || next.kind !== motion.kind || next.base !== motion.base || next.tracks.length !== motion.tracks.length) conflict();
    for (const [i, track] of motion.tracks.entries()) {
      const replacement = next!.tracks[i];
      if (!isDeepStrictEqual(replacement.partIds, track.partIds)) conflict();
      if (track.type === 'slide') {
        if (replacement.type !== 'slide' || !near(replacement.offset, turn.vector(track.offset))) conflict();
      } else if (replacement.type !== 'hinge' || replacement.angleDegrees !== track.angleDegrees ||
        !near(replacement.axis, turn.vector(track.axis)) || !near(replacement.pivot, turn.point(track.pivot))) conflict();
    }
  }
}

/** Apply only fields changed by re-lowering the blueprint, preserving existing independent edits. */
function reviseRows<T extends { id: string }>(before: T[] | undefined, after: T[] | undefined, current: T[] | undefined,
  allowedAdditions?: Set<string>) {
  if (isDeepStrictEqual(before, after)) return current;
  const oldRows = new Map(before?.map(row => [row.id, row]));
  const currentRows = new Map(current?.map(row => [row.id, row]));
  const replacements = new Map<string, T>();
  const added: T[] = [];
  const nextIds = new Set(after?.map(row => row.id));
  if ([...oldRows.keys()].some(id => !nextIds.has(id))) fail('Операция требует сохранить состав узла.');
  for (const next of after ?? []) {
    const old = oldRows.get(next.id);
    if (!old && !currentRows.has(next.id) && allowedAdditions?.has(next.id)) {
      added.push(next);
      continue;
    }
    if (isDeepStrictEqual(old, next)) continue;
    const present = currentRows.get(next.id);
    if (!old || !present) fail('Состав текущей редакции отличается у детали «' + next.id + '».');
    const row = { ...present };
    const fields = new Set<keyof T>([...Object.keys(old), ...Object.keys(next)] as (keyof T)[]);
    for (const key of fields) {
      if (isDeepStrictEqual(old[key], next[key])) continue;
      if (!sameStoredValue(present[key], old[key]))
        fail('Параметры «' + next.id + '» уже менялись. Уточните, как совместить их с этой правкой.');
      if (key in next) row[key] = next[key];
      else delete row[key];
    }
    replacements.set(next.id, row);
  }
  return [...(current ?? []).map(row => replacements.get(row.id) ?? row), ...added];
}

function effectiveSpec(before: WebSpec, after: WebSpec, current: WebSpec, allowedAdditions: Set<string>): WebSpec {
  if (!isDeepStrictEqual(before.objectEdits, after.objectEdits))
    fail('Пригонка не должна менять сохранённую отделку или историю правок.');
  return { ...current,
    modules: reviseRows(before.modules, after.modules, current.modules)!,
    panels: reviseRows(before.panels, after.panels, current.panels, allowedAdditions)!,
    solids: reviseRows(before.solids, after.solids, current.solids),
    groups: reviseRows(before.groups, after.groups, current.groups),
    motions: reviseRows(before.motions, after.motions, current.motions),
  };
}

function cardinal(rotation: Frame['rotation'], name: string): Direction[] {
  const frame = { origin: [0, 0, 0] as Vec3, rotation: unitQuaternion(rotation, name) };
  const basis: Vec3[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  return basis.map(unit => {
    const direction = framePoint(frame, unit);
    const axis = direction.findIndex(component => close(Math.abs(component), 1)) as Index;
    if (axis < 0 || !direction.every((value, i) => i === axis || close(value, 0)))
      fail('Для пригонки детали «' + name + '» нужна грань, параллельная мировой оси.');
    return { axis, sign: direction[axis] > 0 ? 1 : -1 };
  });
}

function rectangularLoop(loop: Segment[], name: string): [Vec2, Vec2] {
  if (loop.length !== 4 || !loop.every(segment => segment.type === 'line'))
    fail('Для пригонки профиля «' + name + '» нужен прямоугольный контур.');
  const vertices = loop.map(segment => segment.start);
  const xs = vertices.map(([x]) => x), ys = vertices.map(([, y]) => y);
  const min: Vec2 = [Math.min(...xs), Math.min(...ys)], max: Vec2 = [Math.max(...xs), Math.max(...ys)];
  const valid = max.every((value, i) => value - min[i] > epsilon) && loop.every(({ start, end }, i) =>
    start.every((value, j) => close(value, min[j]) || close(value, max[j])) &&
    end.every((value, j) => close(value, vertices[(i + 1) % 4][j])) &&
    Number(close(start[0], end[0])) + Number(close(start[1], end[1])) === 1);
  if (!valid) fail('Для пригонки профиля «' + name + '» нужен прямоугольный контур.');
  return [min, max];
}

function reshapeMember(node: Member, before: Bounds, after: Bounds) {
  if (xyz.every((_, i) => close(before.min[i], after.min[i]) && close(before.max[i], after.max[i]))) return;
  const member = node.kind === 'panel' ? node.panel : node.solid;
  const directions: Direction[] = node.kind === 'panel' && !node.panel.rotation
    ? axes[node.panel.plane].map(axis => ({ axis: axis as Index, sign: 1 }))
    : cardinal(member.rotation ?? identity, node.name);
  const differences = directions.map(({ axis, sign }) => {
    const first = sign === 1 ? 'min' : 'max', last = opposite(first);
    const translate = after[first][axis] - before[first][axis];
    const extend = (after[last][axis] - before[last][axis] - translate) * sign;
    return { axis, translate, extend };
  });
  const [u, v, depth] = differences;
  if (node.kind === 'panel') {
    if (node.panel.bend || node.panel.outline !== 'rectangle')
      fail('Для автоматической пригонки «' + node.name + '» нужна плоская прямоугольная панель.');
    node.panel.uSize += u.extend;
    node.panel.vSize += v.extend;
    node.panel.thickness += depth.extend;
  } else {
    const geometry = node.solid.geometry;
    if (geometry.kind !== 'extrusion' || geometry.contours.length > 2)
      fail('Для пригонки «' + node.name + '» нужен прямоугольный сплошной или коробчатый профиль.');
    geometry.height += depth.extend;
    if (!close(u.extend, 0) || !close(v.extend, 0)) {
      geometry.contours = geometry.contours.map(loop => {
        const [min, max] = rectangularLoop(loop, node.name);
        if (max[0] + u.extend - min[0] <= epsilon || max[1] + v.extend - min[1] <= epsilon)
          fail('Новые грани «' + node.name + '» не вмещают сечение с прежней толщиной стенок.');
        const fit = ([x, y]: Vec2): Vec2 => [x + (close(x, max[0]) ? u.extend : 0), y + (close(y, max[1]) ? v.extend : 0)];
        return loop.map(segment => {
          if (segment.type !== 'line') fail('В сечении профиля «' + node.name + '» есть криволинейный участок.');
          return { ...segment, start: fit(segment.start), end: fit(segment.end) };
        });
      });
    }
  }
  for (const { axis, translate } of differences) member[xyz[axis]] += translate;
}

function externalWalls(scene: Scene, node: Extract<Node, { kind: 'casework' }>, axis: Index, face: Side) {
  const stile = node.block.frontStile && storageFrontStileId(node.id, node.block.frontStile.bayId);
  const isWall = (part: Scene['panels'][number]) => ['side-l', 'side-r', 'back'].includes(part.role) || stile === part.id;
  const shell = scene.panels.filter(part => part.moduleId === node.id &&
    (isWall(part) || part.role === 'top' || part.role === 'bottom'));
  const datum = sceneBounds(shell)[face][axis];
  const walls = shell.filter(part => {
    if (!isWall(part) || Math.abs(part[face][axis] - datum) > pad) return false;
    if (!part.frame) return axes[part.plane][2] === axis;
    const normal = framePoint({ ...part.frame, origin: [0, 0, 0] }, [0, 0, 1]);
    return normal.every((value, i) => close(Math.abs(value), i === axis ? 1 : 0));
  });
  return walls.length ? { datum, ids: walls.map(part => part.id) } : undefined;
}

function missingWall(scene: Scene, node: Member, target: Node, axis: 'x' | 'z', face: Side, bounds: Bounds,
  datum: number, reason: CompoundFixedWallDiagnostic['reason']): never {
  const moving = new Set((scene.motions ?? []).flatMap(motion => motion.tracks.flatMap(track => track.partIds)));
  const normal = indices[axis];
  const movingFacadePartIds = scene.panels.filter(part => part.moduleId === target.id && moving.has(part.id) &&
    ['front', 'drawer-front'].includes(part.role) && sameDatum(part[face][normal], datum) &&
    part.min.every((min, i) => i === normal || Math.min(part.max[i], bounds.max[i]) - Math.max(min, bounds.min[i]) > pad))
    .map(part => part.id);
  const compoundConstraint: CompoundFixedWallDiagnostic = { kind: 'fixed-wall', nodeId: node.id, targetId: target.id,
    axis, reason, movingFacadePartIds };
  const message = reason === 'stile-unavailable'
    ? 'Для неподвижного стыка «' + target.name + '» нужна свободная площадка рядом с делителем и рабочий ход фасада.'
    : 'На указанной стороне «' + target.name + '» нет наружной стенки для стыка.';
  throw Object.assign(modelError('MODEL_INVALID', message), { compoundConstraint });
}

function fitMember(assembly: CompoundAssembly, scene: Scene, node: Member, operation: Fit, find: (nodeId: string) => Node,
  edited: Set<string>, allowedAdditions: Set<string>) {
  const before = sceneBounds(ownerParts(scene, node)), after = structuredClone(before);
  const touched = new Set<string>(), contacts: Contact[] = [];
  // Reserve cabinet-wall seats after the fit's other faces define the projected contact.
  const fits = operation.constraints.map(fit => {
    const target = find(fit.targetId);
    return { fit, target, cabinetWall: Number(fit.kind === 'contact' && fit.axis !== 'y' && target.kind === 'casework') };
  }).sort((a, b) => a.cabinetWall - b.cabinetWall);
  for (const { fit, target } of fits) {
    const key = fit.axis + ':' + fit.side, i = indices[fit.axis];
    if (target.id === node.id || touched.has(key)) fail('Стыки «' + node.name + '» задают грань несколько раз.');
    touched.add(key);
    const targetBounds = sceneBounds(ownerParts(scene, target));
    const targetSide = fit.targetSide === 'nearest' ? opposite(fit.side) : fit.targetSide;
    if (fit.kind === 'align') {
      after[fit.side][i] = targetBounds[targetSide][i];
      continue;
    }
    if (targetSide === fit.side) fail('Для стыка «' + node.name + '» нужны встречные грани.');
    let wall: { datum: number; ids: string[] } | undefined;
    if (target.kind === 'casework' && fit.axis !== 'y') {
      wall = externalWalls(scene, target, i, targetSide);
      const front = rotateY([0, 0, -1], yawMatrix(target.block.yaw))[i];
      if (!wall && fit.whenMissingFixedWall && front === (targetSide === 'min' ? -1 : 1)) {
        const frontOverlap = structuredClone(after);
        frontOverlap.min[i] = frontOverlap.max[i] = target.block[fit.axis];
        frontOverlap.min[1] = Math.max(frontOverlap.min[1], target.block.y + target.block.plinth);
        frontOverlap.max[1] = Math.min(frontOverlap.max[1], target.block.y + target.block.height);
        const integrated = integrateCaseworkStile(target, { frontOverlap });
        if (integrated) {
          target.block = integrated.block;
          const { partId, worldBounds } = integrated.stile;
          allowedAdditions.add(partId.slice(0, -'/panel'.length));
          edited.add(target.id);
          wall = { datum: worldBounds[targetSide][i], ids: [partId] };
        } else missingWall(scene, node, target, fit.axis, targetSide, after, targetBounds[targetSide][i], 'stile-unavailable');
      }
      if (!wall) missingWall(scene, node, target, fit.axis, targetSide, after, targetBounds[targetSide][i], 'missing');
    } else if (fit.whenMissingFixedWall) fail('Неподвижную стенку можно добавить у корпуса при боковой пригонке.');
    after[fit.side][i] = wall?.datum ?? targetBounds[targetSide][i];
    const targetAbove = fit.side === 'max';
    contacts.push({ kind: 'contact', axis: fit.axis, minAreaMm2: .05,
      lowerId: targetAbove ? node.id : target.id, upperId: targetAbove ? target.id : node.id,
      ...(wall && (targetAbove ? { upperPartIds: wall.ids } : { lowerPartIds: wall.ids })),
    });
  }
  if (after.min.some((value, i) => after.max[i] - value <= pad)) fail('Грани «' + node.name + '» не оставляют места для детали.');
  for (const { nodeId, axis } of operation.replaceContacts ?? []) {
    const index = assembly.relations.findIndex(link => link.kind === 'contact' && link.axis === axis &&
      (link.lowerId === node.id && link.upperId === nodeId || link.upperId === node.id && link.lowerId === nodeId));
    if (index < 0) fail('У «' + node.name + '» нет указанного стыка для замены.');
    const previous = assembly.relations[index] as Contact;
    const memberSide = previous.lowerId === node.id ? 'lowerId' : 'upperId';
    const replacement = contacts.find(contact => contact.axis === axis && contact[memberSide] === node.id);
    if (!replacement) fail('Для замены стыка нужна новая опора на той же грани детали.');
    replacement.minAreaMm2 = Math.max(replacement.minAreaMm2, previous.minAreaMm2);
    assembly.relations.splice(index, 1);
  }
  for (const contact of contacts) {
    const index = assembly.relations.findIndex(link => link.kind === 'contact' && link.axis === contact.axis &&
      link.lowerId === contact.lowerId && link.upperId === contact.upperId);
    if (index === -1) assembly.relations.push(contact);
    else {
      const previous = assembly.relations[index] as Contact;
      assembly.relations[index] = { ...previous, ...contact, minAreaMm2: Math.max(previous.minAreaMm2, contact.minAreaMm2) };
    }
  }
  reshapeMember(node, before, after);
  return after;
}

function verifyFit(scene: Scene, node: Member, fitted: Bounds) {
  const actual = sceneBounds(ownerParts(scene, node));
  if (!near(actual.min, fitted.min) || !near(actual.max, fitted.max))
    fail('Сохранённые изменения детали «' + node.name + '» мешают пригонке её граней.');
}

const contactKey = (link: Contact) => [link.axis, link.lowerId, link.upperId].join(':');

function contactDatum(scene: Scene, link: Contact, side: Side) {
  const lower = side === 'max', owner = lower ? link.lowerId : link.upperId;
  const selected = lower ? link.lowerPartIds : link.upperPartIds;
  const matching = parts(scene).filter(part => part.moduleId === owner && (!selected || selected.includes(part.id)));
  return sceneBounds(matching)[side][indices[link.axis]];
}

/** Keep both end seats of an existing prismatic support when one supporting face moves. */
function refitSupport(node: Member, axis: Index, before: Bounds, after: Bounds) {
  if (node.kind === 'panel') {
    if (node.panel.rotation || node.panel.bend || node.panel.outline !== 'rectangle' ||
        node.panel.holes.length || node.panel.milling?.length) return false;
    reshapeMember(node, before, after);
    return true;
  }
  const body = node.solid, geometry = body.geometry;
  if (geometry.kind !== 'extrusion' || geometry.contours.length !== 1 ||
      geometry.contours[0].some(segment => segment.type !== 'line')) return false;
  const frame = { origin: [0, 0, 0] as Vec3, rotation: unitQuaternion(body.rotation ?? identity, node.name) };
  const basis: Vec3[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const directions = basis.map(unit => framePoint(frame, unit));
  const local = directions.findIndex(vector => vector.every((value, i) => close(Math.abs(value), i === axis ? 1 : 0)));
  if (local < 0) return false;
  const face: Side = directions[local][axis] > 0 ? 'min' : 'max';
  const oldSpan = before.max[axis] - before.min[axis], span = after.max[axis] - after.min[axis];
  if (local === 2) geometry.height = span;
  else {
    const contour = geometry.contours[0];
    const start = Math.min(...contour.flatMap(segment => segment.type === 'line' ? [segment.start[local], segment.end[local]] : []));
    geometry.contours = [transformPath(contour, point => {
      const next: Vec2 = [...point];
      next[local] = start + (point[local] - start) * span / oldSpan;
      return next;
    })];
  }
  body[xyz[axis]] += after[face][axis] - before[face][axis];
  return true;
}

function reattachSupports(plan: CompoundPhotoPlan, assembly: CompoundAssembly, original: Scene, scene: Scene,
  operations: CompoundRevisionOperation[], edited: Set<string>) {
  const fixed = new Set(operations.flatMap(operation => operation.action === 'fitMemberToFaces'
    ? operation.constraints.map(fit => fit.targetId) : []));
  const measured = [...plan.evidence.supportDimensions ?? [], ...plan.evidence.panelDimensions ?? []];
  for (const value of measured) fixed.add(value.nodeId);
  if (assembly.anchor) fixed.add(assembly.anchor.nodeId);
  const saved = new Set(plan.input.relations.filter((link): link is Contact => link.kind === 'contact').map(contactKey));
  const contacts = assembly.relations.filter((link): link is Contact => link.kind === 'contact' && saved.has(contactKey(link)));
  const supports: Member[] = [];
  for (const node of assembly.nodes) {
    if (node.kind === 'casework' || edited.has(node.id) || fixed.has(node.id)) continue;
    const joined = contacts.filter(link => link.lowerId === node.id || link.upperId === node.id);
    if (!joined.length || joined.some(link => link.axis !== joined[0].axis)) continue;
    const ground = assembly.relations.find(link => link.kind === 'ground' && link.nodeId === node.id);
    const axis = indices[joined[0].axis];
    if (ground && axis !== 1) continue;
    const before = sceneBounds(ownerParts(scene, node));
    const seats: Record<Side, number[]> = { min: [], max: [] };
    if (ground?.kind === 'ground') seats.min.push(ground.y);
    let moved = false;
    for (const link of joined) {
      const face: Side = link.lowerId === node.id ? 'max' : 'min';
      const peer = face === 'max' ? link.upperId : link.lowerId;
      const old = contactDatum(original, link, opposite(face));
      const datum = contactDatum(scene, link, opposite(face));
      if (edited.has(peer) && sameDatum(old, before[face][axis]) && !sameDatum(datum, old)) moved = true;
      seats[face].push(datum);
    }
    if (!moved || !seats.min.length || !seats.max.length ||
        [seats.min, seats.max].some(values => values.some(value => !sameDatum(value, values[0])))) continue;
    const after = structuredClone(before);
    after.min[axis] = seats.min[0];
    after.max[axis] = seats.max[0];
    if (after.max[axis] - after.min[axis] <= pad || !refitSupport(node, axis, before, after)) continue;
    supports.push(node);
  }
  return supports;
}

type CompoundProof = ReturnType<typeof verifyCompoundAssemblyGeometry>;
type Section = { id: string; axis: Index; materialId: string; walls: number[]; bounds: Bounds };
type FitConstraint = Fit['constraints'][number];

function rectangularSection(scene: Scene, node: Node, bounds: Bounds): Section | undefined {
  if (node.kind !== 'solid') return;
  const part = scene.solids?.find(solid => solid.moduleId === node.id && solid.id === node.id + '/solid');
  if (!part || part.geometry.kind !== 'extrusion' || part.geometry.contours.length > 2) return;
  try {
    const normal = cardinal(part.frame.rotation, node.name)[2];
    const [outer, inner] = part.geometry.contours.map(loop => rectangularLoop(loop, node.name));
    const walls = inner ? [...inner[0].map((value, i) => value - outer[0][i]),
      ...inner[1].map((value, i) => outer[1][i] - value)].sort((a, b) => a - b) : [];
    return { id: node.id, axis: normal.axis, materialId: node.solid.materialId, walls, bounds };
  } catch (error) {
    if (!isModelError(error)) throw error;
  }
}

/** Only sections of the same prismatic stock with an existing, measured end seam are interchangeable. */
function continuations(assembly: CompoundAssembly, scene: Scene, proof: CompoundProof) {
  const sections = new Map(assembly.nodes.flatMap(node => {
    const section = rectangularSection(scene, node, proof.nodes[node.id].bounds);
    return section ? [[node.id, section] as const] : [];
  }));
  const graph = new Map<string, string[]>();
  for (const link of proof.relations) {
    if (link.kind !== 'contact' || !link.partIds?.length) continue;
    const a = sections.get(link.lowerId), b = sections.get(link.upperId), axis = indices[link.axis];
    if (!a || !b || a.axis !== axis || b.axis !== axis || a.materialId !== b.materialId ||
        a.walls.length !== b.walls.length || a.walls.some((value, i) => !sameDatum(value, b.walls[i]))) continue;
    const faces = xyz.flatMap((_, i) => i === axis ? [] : [{
      min: sameDatum(a.bounds.min[i], b.bounds.min[i]),
      max: sameDatum(a.bounds.max[i], b.bounds.max[i]),
    }]);
    if (faces.some(face => !face.min && !face.max) || !faces.some(face => face.min && face.max)) continue;
    graph.set(a.id, [...graph.get(a.id) ?? [], b.id]);
    graph.set(b.id, [...graph.get(b.id) ?? [], a.id]);
  }
  return { sections, graph };
}

function sameRun(start: string, graph: Map<string, string[]>) {
  const found = new Set([start]);
  for (const member of found) for (const neighbor of graph.get(member) ?? []) found.add(neighbor);
  return found;
}

function inferOverlap(fit: Fit, nodeId: string, adjacent: string[], proof: CompoundProof): FitConstraint[] {
  const current = proof.nodes[nodeId].bounds;
  const faces = new Map(fit.constraints.map(item => [item.axis + ':' + item.side, item]));
  const fitted = structuredClone(current);
  for (const item of fit.constraints) {
    const axis = indices[item.axis], targetSide = item.targetSide === 'nearest' ? opposite(item.side) : item.targetSide;
    fitted[item.side][axis] = proof.nodes[item.targetId].bounds[targetSide][axis];
  }
  const extra: FitConstraint[] = [];
  for (const contact of fit.constraints) {
    if (contact.kind !== 'contact') continue;
    const target = proof.nodes[contact.targetId].bounds;
    for (const [i, axis] of xyz.entries()) {
      if (axis === contact.axis) continue;
      const face: Side | undefined = fitted.min[i] >= target.max[i] - pad ? 'min' :
        fitted.max[i] <= target.min[i] + pad ? 'max' : undefined;
      if (!face || faces.has(axis + ':' + face)) continue;
      const options = adjacent.filter(id => {
        const limit = proof.nodes[id].bounds[face][i];
        return face === 'min' ? limit < target.max[i] - pad : limit > target.min[i] + pad;
      });
      if (!options.length || options.some(id => !sameDatum(proof.nodes[id].bounds[face][i], proof.nodes[options[0]].bounds[face][i]))) continue;
      const align = { kind: 'align', axis, side: face, targetId: options[0], targetSide: face } as const;
      extra.push(align);
      faces.set(axis + ':' + face, align);
      fitted[face][i] = proof.nodes[align.targetId].bounds[face][i];
    }
  }
  return extra;
}

function terminalFit(assembly: CompoundAssembly, selected: Fit[], receiver: Section, run: Set<string>, proof: CompoundProof): Fit | undefined {
  const constraints = new Map<string, FitConstraint>();
  for (const item of selected.flatMap(fit => fit.constraints)) {
    const key = item.axis + ':' + item.side, prior = constraints.get(key);
    if (item.targetId === receiver.id || prior && !isDeepStrictEqual(prior, item)) return;
    constraints.set(key, item);
  }
  const priorContacts = assembly.relations.filter((link): link is Contact => link.kind === 'contact');
  const replacements = new Map<string, { nodeId: string; axis: Contact['axis'] }>();
  for (const fit of selected) for (const replace of fit.replaceContacts ?? []) {
    const owner = run.has(replace.nodeId) ? fit.nodeId : receiver.id;
    if (!priorContacts.some(link => link.axis === replace.axis &&
      (link.lowerId === owner && link.upperId === replace.nodeId || link.upperId === owner && link.lowerId === replace.nodeId))) return;
    if (!run.has(replace.nodeId)) replacements.set(replace.axis + ':' + replace.nodeId, replace);
  }
  for (const item of constraints.values()) {
    if (item.kind !== 'contact' || indices[item.axis] !== receiver.axis || run.has(item.targetId)) continue;
    const peer = item.side === 'max' ? 'upperId' : 'lowerId', own = item.side === 'max' ? 'lowerId' : 'upperId';
    const following = priorContacts.filter(link => link.axis === item.axis && link[own] === receiver.id && link[peer] !== item.targetId);
    if (following.some(link => run.has(link[peer])) || following.length > 1) return;
    const target = proof.nodes[item.targetId]?.bounds;
    const face = item.targetSide === 'nearest' ? opposite(item.side) : item.targetSide;
    if (following.length && target && !sameDatum(target[face][receiver.axis], receiver.bounds[item.side][receiver.axis]))
      replacements.set(item.axis + ':' + following[0][peer], { axis: item.axis, nodeId: following[0][peer] });
  }
  return { action: 'fitMemberToFaces', nodeId: receiver.id, scope: 'continuousMember',
    constraints: [...constraints.values()], replaceContacts: [...replacements.values()] };
}

function* continuousFits(plan: CompoundPhotoPlan, operations: CompoundRevisionOperation[], scene: Scene, proof: CompoundProof) {
  const { sections, graph } = continuations(plan.input, scene, proof);
  const movable = operations.filter((operation): operation is Fit =>
    operation.action === 'fitMemberToFaces' && operation.scope === 'continuousMember');
  const seen = new Set<string>();
  for (const first of movable) {
    if (seen.has(first.nodeId)) continue;
    const run = sameRun(first.nodeId, graph);
    if (run.size < 2) continue;
    for (const member of run) seen.add(member);
    const selected = movable.filter(fit => run.has(fit.nodeId));
    const kept = operations.filter(operation => !selected.includes(operation as Fit));
    const occupied = new Set(kept.map(operation => operation.nodeId));
    for (const receiver of run) {
      if (occupied.has(receiver)) continue;
      const fit = terminalFit(plan.input, selected, sections.get(receiver)!, run, proof);
      if (!fit || fit.constraints.some(item => !proof.nodes[item.targetId])) continue;
      const extra = inferOverlap(fit, receiver, graph.get(receiver) ?? [], proof);
      yield [...kept, { ...fit, constraints: [...fit.constraints, ...extra] }];
    }
  }
}

function exposedUnderside(plan: CompoundPhotoPlan, operations: CompoundRevisionOperation[], proof: CompoundProof) {
  const deck = plan.evidence.underframe;
  if (!deck?.worktopCoreId || !proof.relations.some(link => link.kind === 'contact' && link.axis === 'y' &&
    link.lowerId === deck.worktopCoreId && link.upperId === deck.worktopId && link.partIds?.length)) return operations;
  return operations.map(operation => operation.action === 'fitMemberToFaces' && operation.scope === 'continuousMember' ?
    { ...operation, constraints: operation.constraints.map(fit =>
      fit.kind === 'contact' && fit.axis === 'y' && fit.side === 'max' && fit.targetSide !== 'max' && fit.targetId === deck.worktopId
        ? { ...fit, targetId: deck.worktopCoreId! } : fit) } : operation);
}

function updateUnderframe(plan: CompoundPhotoPlan, assembly: CompoundAssembly) {
  const proof = plan.evidence.underframe;
  if (!proof) return plan.evidence;
  const member = proof.ribExtensionId ?? proof.ribId, body = proof.worktopCoreId ?? proof.worktopId;
  const along = xyz[proof.along];
  const relates = (link: Contact, a: string, b: string) =>
    link.lowerId === a && link.upperId === b || link.upperId === a && link.lowerId === b;
  const contacts = assembly.relations.filter((link): link is Contact => link.kind === 'contact');
  if (contacts.some(link => link.axis === along && relates(link, member, proof.rightBearingId))) {
    if (!proof.ribWallPartIds) return plan.evidence;
    const { ribWallPartIds: _previousWall, ...originalProof } = proof;
    return { ...plan.evidence, underframe: originalProof };
  }
  const wall = contacts.find(link => link.axis === along && relates(link, member, proof.caseworkId));
  const wallPartIds = wall?.lowerId === proof.caseworkId ? wall.lowerPartIds : wall?.upperPartIds;
  if (!wallPartIds?.length || !contacts.some(link => link.axis === 'y' && link.lowerId === member && link.upperId === body))
    return plan.evidence;
  return { ...plan.evidence, underframe: { ...proof, ribWallPartIds: wallPartIds } };
}

/** Apply typed changes as a single revision, proving all retained and newly requested physical joints. */
function buildCompoundRevision(plan: CompoundPhotoPlan, operations: CompoundRevisionOperation[], current?: WebSpec | null): WebTurnResult {
  const assembly = structuredClone(plan.input);
  const baseline = lowerCompoundAssembly(plan.input), saved = current ?? baseline;
  const original = compileScene(saved);
  const sourceScene = saved === baseline ? original : compileScene(baseline);
  const targets = new Set(operations.map(operation => operation.nodeId));
  const addedPanels = new Set<string>();
  const turns: { node: Node; turn: Turn }[] = [];
  if (targets.size !== operations.length) fail('Каждый узел составной сборки можно изменить один раз за редакцию.');
  function find(nodeId: string) {
    return assembly.nodes.find(node => node.id === nodeId) ?? fail('В составе редакции нет узла «' + nodeId + '».');
  }
  for (const operation of operations) {
    if (operation.action !== 'rotateCasework') continue;
    const node = find(operation.nodeId);
    if (node.kind !== 'casework') fail('Узел «' + node.name + '» не является корпусным модулем.');
    const block = node.block;
    turns.push({ node, turn: footprintTurn(original, node, operation.angleDegrees) });
    const [x, , z] = footprintTurn(sourceScene, node, operation.angleDegrees).point([block.x, block.y, block.z]);
    block.x = x;
    block.z = z;
    block.yaw = yaw(block.yaw + operation.angleDegrees);
  }
  function effective() {
    return effectiveSpec(baseline, lowerCompoundAssembly(assembly), saved, addedPanels);
  }
  let spec = effective(), scene = compileScene(spec);
  for (const { node, turn } of turns) verifyTurn(original, scene, node, turn);
  const pending = new Map(operations.filter((operation): operation is Fit => operation.action === 'fitMemberToFaces')
    .map(operation => [operation.nodeId, operation]));
  while (pending.size) {
    const fit = [...pending.values()].find(operation => operation.constraints.every(item => !pending.has(item.targetId)));
    if (!fit) fail('Грани деталей зависят друг от друга. Укажите неподвижную грань для пригонки.');
    const node = find(fit.nodeId);
    if (node.kind === 'casework') fail('Для пригонки выберите отдельную панель или профиль.');
    const fitted = fitMember(assembly, scene, node, fit, find, targets, addedPanels);
    spec = effective();
    scene = compileScene(spec);
    verifyFit(scene, node, fitted);
    pending.delete(node.id);
  }
  const supports = reattachSupports(plan, assembly, original, scene, operations, targets);
  if (supports.length) {
    for (const support of supports) targets.add(support.id);
    spec = effective();
    scene = compileScene(spec);
  }
  const revised = { ...plan, input: assembly, evidence: updateUnderframe(plan, assembly) };
  const glb = makeGlb(scene);
  const verified = verifyCompoundAssemblyGeometry(assembly, scene, glb);
  if (revised.evidence.underframe) verifyDeskUnderframe(scene, glb, revised.evidence.underframe);
  const nextParts = new Map(parts(scene).map(part => [part.id, part]));
  if (parts(original).some(part => !targets.has(part.moduleId) && !isDeepStrictEqual(part, nextParts.get(part.id))))
    fail('Пригонка затрагивает детали вне запрошенных узлов.');
  if (isDeepStrictEqual(plan.input, assembly) && sameStoredValue(saved, spec))
    return { kind: 'answer', text: 'Проверил текущие стыки. Грани уже совмещены.' };
  const changes = operations.map(operation => {
    const name = find(operation.nodeId).name;
    if (operation.action === 'rotateCasework')
      return 'Повернул «' + name + '» на ' + operation.angleDegrees + '° вокруг центра корпуса.';
    const surfaces = operation.constraints.flatMap(fit => {
      if (fit.kind !== 'contact') return [];
      const target = find(fit.targetId);
      if (fit.axis === 'y') return [(fit.side === 'max' ? 'нижней' : 'верхней') + ' гранью узла «' + target.name + '»'];
      if (target.kind === 'casework') {
        const joined = verified.relations.find(link => link.kind === 'contact' && link.axis === fit.axis &&
          link.lowerId === (fit.side === 'max' ? operation.nodeId : target.id) &&
          link.upperId === (fit.side === 'max' ? target.id : operation.nodeId));
        const roles = joined?.partIds?.map(id => nextParts.get(id)?.role) ?? [];
        const side = roles.includes('partition') ? 'неподвижной стойкой корпуса' :
          (roles.includes('back') ? 'задней' : 'боковой') + ' наружной стенкой';
        return [side + ' узла «' + target.name + '»'];
      }
      return ['гранью узла «' + target.name + '»'];
    });
    return 'Пригнал «' + name + '»' + (surfaces.length ? '. Проверил контакт с ' + surfaces.join(' и с ') : ' по указанным граням') + '.';
  });
  if (supports.length)
    changes.push('Совместил прежние опорные грани деталей ' + supports.map(support => '«' + support.name + '»').join(', ') + '.');
  for (const node of assembly.nodes) {
    if (node.kind !== 'casework' || !node.block.frontStile) continue;
    const { bayId, width } = node.block.frontStile;
    if (!addedPanels.has(storageFrontStileId(node.id, bayId).slice(0, -'/panel'.length))) continue;
    const mm = width.toLocaleString('ru-RU', { maximumFractionDigits: 1 });
    changes.push('В корпусе «' + node.name + '» добавил стойку шириной ' + mm + ' мм и сузил соседнюю створку с сохранением открывания на 90°.');
  }
  return { kind: 'propose', spec, compoundPlan: revised, text: changes.join('\n') };
}

export function applyCompoundRevision(plan: CompoundPhotoPlan, requested: readonly CompoundRevisionOperation[], current?: WebSpec | null): WebTurnResult {
  const operations = z.array(compoundRevisionOperationSchema).min(1).max(12).parse(requested);
  try {
    return buildCompoundRevision(plan, operations, current);
  } catch (error) {
    if (!isModelError(error) && !(error instanceof z.ZodError)) throw error;
    if (!operations.some(operation => operation.action === 'fitMemberToFaces' && operation.scope === 'continuousMember')) throw error;
    const scene = compileScene(current ?? lowerCompoundAssembly(plan.input));
    let proof: CompoundProof;
    try {
      proof = verifyCompoundAssemblyGeometry(plan.input, scene);
    } catch (baselineError) {
      if (isModelError(baselineError)) throw error;
      throw baselineError;
    }
    const physical = exposedUnderside(plan, operations, proof);
    if (!isDeepStrictEqual(physical, operations)) {
      try {
        return buildCompoundRevision(plan, physical, current);
      } catch (candidateError) {
        if (!isModelError(candidateError) && !(candidateError instanceof z.ZodError)) throw candidateError;
      }
    }
    let resolved: Extract<WebTurnResult, { kind: 'propose' }> | undefined;
    let receiverError: Error | undefined;
    for (const candidate of continuousFits(plan, physical, scene, proof)) {
      let result: WebTurnResult;
      try {
        result = buildCompoundRevision(plan, candidate, current);
      } catch (candidateError) {
        if (!isModelError(candidateError) && !(candidateError instanceof z.ZodError)) throw candidateError;
        if (!receiverError && candidateError instanceof Error && 'compoundConstraint' in candidateError &&
            (candidateError.compoundConstraint as CompoundFixedWallDiagnostic)?.kind === 'fixed-wall') receiverError = candidateError;
        continue;
      }
      if (result.kind !== 'propose') continue;
      if (resolved && (!isDeepStrictEqual(resolved.spec, result.spec) ||
          !isDeepStrictEqual(resolved.compoundPlan?.input, result.compoundPlan?.input)))
        fail('У непрерывного профиля есть несколько допустимых площадок стыка. Укажите, какая часть должна примыкать к опоре.');
      resolved = result;
    }
    if (!resolved) throw receiverError ?? error;
    return resolved;
  }
}
