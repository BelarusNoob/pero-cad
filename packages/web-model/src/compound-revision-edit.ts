import { isDeepStrictEqual } from 'node:util';
import { rotateY, yawMatrix } from '@bazis/geometry';
import { z } from 'zod';
import type { CompoundPhotoPlan } from './compound-design.js';
import { lowerCompoundAssembly, verifyCompoundAssemblyGeometry, type CompoundAssembly } from './compound-geometry.js';
import { axes } from './contours.js';
import { framePoint, identity, unitQuaternion } from './frames.js';
import { id } from './geometry-schema.js';
import { makeGlb } from './glb.js';
import type { WebTurnResult } from './planner.js';
import { compileScene } from './scene.js';
import { sceneBounds } from './scene-edits.js';
import { modelError, type Frame, type Scene, type Segment, type Vec2, type Vec3, type WebSpec } from './spec.js';
import { verifyDeskUnderframe } from './verify-desk-underframe.js';

const axis = z.enum(['x', 'y', 'z']);
const side = z.enum(['min', 'max']);
const fitFace = { axis, side, targetId: id };
const constraint = z.discriminatedUnion('kind', [
  z.object({ ...fitFace, kind: z.literal('align'), targetSide: side }).strict(),
  z.object({ ...fitFace, kind: z.literal('contact'), targetSide: z.enum(['min', 'max', 'nearest']) }).strict(),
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
    replaceContacts: z.array(z.object({ axis, nodeId: id }).strict()).max(6).optional()
      .describe('Существующие стыки этой детали, заменяемые подтверждёнными новыми стыками на той же оси.'),
  }).strict().describe('Пригонка крайних граней прямоугольного тела или профиля. Остальные грани фиксированы.'),
]);

export type CompoundRevisionOperation = z.infer<typeof compoundRevisionOperationSchema>;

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
function reviseRows<T extends { id: string }>(before: T[] | undefined, after: T[] | undefined, current: T[] | undefined) {
  if (isDeepStrictEqual(before, after)) return current;
  const oldRows = new Map(before?.map(row => [row.id, row]));
  const currentRows = new Map(current?.map(row => [row.id, row]));
  const replacements = new Map<string, T>();
  if (oldRows.size !== after?.length) fail('Операция изменила состав узла вместо его положения или формы.');
  for (const next of after ?? []) {
    const old = oldRows.get(next.id);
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
  return current?.map(row => replacements.get(row.id) ?? row);
}

function effectiveSpec(before: WebSpec, after: WebSpec, current: WebSpec): WebSpec {
  if (!isDeepStrictEqual(before.objectEdits, after.objectEdits))
    fail('Пригонка не должна менять сохранённую отделку или историю правок.');
  return { ...current,
    modules: reviseRows(before.modules, after.modules, current.modules)!,
    panels: reviseRows(before.panels, after.panels, current.panels)!,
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

function externalWalls(scene: Scene, node: Node, axis: Index, face: Side) {
  const shell = scene.panels.filter(part => part.moduleId === node.id &&
    ['side-l', 'side-r', 'back', 'top', 'bottom'].includes(part.role));
  const datum = sceneBounds(shell)[face][axis];
  const walls = shell.filter(part => {
    if (!['side-l', 'side-r', 'back'].includes(part.role) || Math.abs(part[face][axis] - datum) > pad) return false;
    if (!part.frame) return axes[part.plane][2] === axis;
    const normal = framePoint({ ...part.frame, origin: [0, 0, 0] }, [0, 0, 1]);
    return normal.every((value, i) => close(Math.abs(value), i === axis ? 1 : 0));
  });
  if (!walls.length) fail('На указанной стороне «' + node.name + '» нет наружной стенки для стыка.');
  return { datum, ids: walls.map(part => part.id) };
}

function fitMember(assembly: CompoundAssembly, scene: Scene, node: Member, operation: Fit, find: (nodeId: string) => Node) {
  const before = sceneBounds(ownerParts(scene, node)), after = structuredClone(before);
  const touched = new Set<string>(), contacts: Contact[] = [];
  for (const fit of operation.constraints) {
    const key = fit.axis + ':' + fit.side, target = find(fit.targetId), i = indices[fit.axis];
    if (target.id === node.id || touched.has(key)) fail('Стыки «' + node.name + '» задают грань несколько раз.');
    touched.add(key);
    const targetBounds = sceneBounds(ownerParts(scene, target));
    const targetSide = fit.targetSide === 'nearest' ? opposite(fit.side) : fit.targetSide;
    if (fit.kind === 'align') {
      after[fit.side][i] = targetBounds[targetSide][i];
      continue;
    }
    if (targetSide === fit.side) fail('Для стыка «' + node.name + '» нужны встречные грани.');
    const wall = target.kind === 'casework' && i !== 1 ? externalWalls(scene, target, i, targetSide) : undefined;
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
export function applyCompoundRevision(plan: CompoundPhotoPlan, requested: readonly CompoundRevisionOperation[], current?: WebSpec | null): WebTurnResult {
  const operations = z.array(compoundRevisionOperationSchema).min(1).max(12).parse(requested);
  const assembly = structuredClone(plan.input);
  const baseline = lowerCompoundAssembly(plan.input), saved = current ?? baseline;
  const original = compileScene(saved);
  const sourceScene = saved === baseline ? original : compileScene(baseline);
  const targets = new Set(operations.map(operation => operation.nodeId));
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
    return effectiveSpec(baseline, lowerCompoundAssembly(assembly), saved);
  }
  let spec = effective(), scene = compileScene(spec);
  const pending = new Map(operations.filter((operation): operation is Fit => operation.action === 'fitMemberToFaces')
    .map(operation => [operation.nodeId, operation]));
  while (pending.size) {
    const fit = [...pending.values()].find(operation => operation.constraints.every(item => !pending.has(item.targetId)));
    if (!fit) fail('Грани деталей зависят друг от друга. Укажите неподвижную грань для пригонки.');
    const node = find(fit.nodeId);
    if (node.kind === 'casework') fail('Для пригонки выберите отдельную панель или профиль.');
    const fitted = fitMember(assembly, scene, node, fit, find);
    spec = effective();
    scene = compileScene(spec);
    verifyFit(scene, node, fitted);
    pending.delete(node.id);
  }
  const revised = { ...plan, input: assembly, evidence: updateUnderframe(plan, assembly) };
  const glb = makeGlb(scene);
  const verified = verifyCompoundAssemblyGeometry(assembly, scene, glb);
  if (revised.evidence.underframe) verifyDeskUnderframe(scene, glb, revised.evidence.underframe);
  for (const { node, turn } of turns) verifyTurn(original, scene, node, turn);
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
        const back = joined?.partIds?.some(id => nextParts.get(id)?.role === 'back');
        return [(back ? 'задней' : 'боковой') + ' наружной стенкой узла «' + target.name + '»'];
      }
      return ['гранью узла «' + target.name + '»'];
    });
    return 'Пригнал «' + name + '»' + (surfaces.length ? '. Проверил контакт с ' + surfaces.join(' и с ') : ' по указанным граням') + '.';
  });
  return { kind: 'propose', spec, compoundPlan: revised, text: changes.join('\n') };
}
