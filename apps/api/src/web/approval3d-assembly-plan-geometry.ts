import { Matrix4, Quaternion, Vector3 } from 'three';
import { roundoff, type Panel } from '../../../../packages/web-model/src/approval-b3d-axes-clip.js';
import { uncheckedJointContacts } from '../../../../packages/web-model/src/approval-b3d-joint-geometry.js';
import { projectJointGeometry } from '../../../../packages/web-model/src/approval-b3d-joint-projection.js';
import { readApproval } from '../../../../packages/web-model/src/approval-b3d-model.js';
import { nativeProperties, nativeValue } from '../../../../packages/web-model/src/native-artifact.js';
import type { Frame, Vec3 } from '../../../../packages/web-model/src/spec.js';
import { assemblyId } from './approval3d-assembly-input.js';
import type { AssemblyPair, AssemblySketch } from './approval3d-assembly-plan.js';
import { WebError } from './types.js';

const vector = (point: Vec3) => new Vector3(...point);
const normal = (frame: Frame) => new Vector3(0, 0, 1).applyQuaternion(new Quaternion(...frame.rotation));
const center = (panel: Panel) => vector(panel.min).lerp(vector(panel.max), .5)
  .applyQuaternion(new Quaternion(...panel.rotation)).add(vector(panel.origin));

function requirePose(ok: unknown): asserts ok {
  if (!ok) throw new WebError(422, 'Сверьте ведомость, толщины, положения и контакт неподвижных плит корпуса.');
}

// Локальная Z плиты торца фиксирует крен. Третья ось получается векторным
// произведением, поэтому на противоположной стенке не возникает отражения.
function basis(axis: Vector3, edge: Panel) {
  const transverse = normal(edge);
  requirePose(Math.abs(axis.dot(transverse)) <= roundoff);
  const third = new Vector3().crossVectors(axis, transverse).normalize();
  transverse.crossVectors(third, axis);
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(axis, transverse, third)).normalize();
}

export function mountFrame(source: Frame, sourceEdge: Panel, start: Vec3, axis: Vec3,
    targetEdge: Panel, entry: Vec3, direction: Vector3): Frame {
  const turn = basis(direction, targetEdge).multiply(basis(vector(axis), sourceEdge).invert());
  // Переносим всю позу вокруг фактической точки входа THole. Начало
  // объекта в образце может отличаться от начала любого отверстия.
  const origin = vector(source.origin).sub(vector(start)).applyQuaternion(turn).add(vector(entry));
  const rotation = turn.multiply(new Quaternion(...source.rotation)).normalize();
  return { origin: origin.toArray(), rotation: rotation.toArray() };
}

type Plate = NonNullable<AssemblySketch['report']['carcass']>['members'][number];
type Board = { plate: Plate; panel: Panel; middle: Vector3; material: string };
export type Contact = { pair: AssemblyPair; direction: Vector3; rear: Vector3; depth: Vector3; edge: Panel };

// Точка отсчёта берётся на общей длине двух плит в собственной системе
// корпуса. Мировая Z после поворота тумбы уже не определяет её перед.
function range(board: Board, depth: Vector3) {
  const { panel, middle } = board;
  const local = depth.clone().applyQuaternion(new Quaternion(...panel.rotation).invert());
  const i = Math.abs(local.x) > Math.abs(local.y) ? 0 : 1;
  requirePose(Math.abs(local.getComponent(1 - i)) <= roundoff && Math.abs(local.z) <= roundoff);
  const half = (panel.max[i] - panel.min[i]) / 2;
  const mid = middle.dot(depth);
  return { start: mid - half, end: mid + half };
}

function oriented(a: Board, b: Board) {
  const axis = normal(a.panel);
  const distance = axis.dot(b.middle.clone().sub(a.middle));
  requirePose(Math.abs(distance) > a.plate.thicknessMm && axis.clone().cross(normal(b.panel)).length() <= roundoff);
  return axis.multiplyScalar(Math.sign(distance));
}

const roles = ['left', 'right', 'base', 'top'] as const;
type Shell = Partial<Record<typeof roles[number], Board>>;

export function sketchContacts(sketch: AssemblySketch) {
  const { carcass } = sketch.report;
  requirePose(carcass && carcass.members.length === carcass.panelCount && carcass.panelCount > 0);
  const model = readApproval(sketch.bytes, 'projection');
  const projection = projectJointGeometry(model);
  requirePose(!projection.axes.length && !model.catalog.size);
  const panels = new Map(projection.panels.map(p => [p.uid, p]));
  const contacts = new Set(uncheckedJointContacts(projection, []).map(p => p.faceUid + '/' + p.edgeUid));
  const cabinets = new Map<string, Shell>();
  const ids = new Set<string>();
  let previousUid = 0;
  for (const plate of carcass.members) {
    const { cabinetId, partId, role, uid, world, thicknessMm } = plate;
    const panel = panels.get(uid), member = model.members.get(uid);
    const parent = member?.parent && model.members.get(member.parent);
    requirePose(member && parent && nativeProperties(parent.node).get('PERO_GROUP_ID') === 'fixed');
    const properties = nativeProperties(member.node);
    requirePose(panel && properties.get('PERO_PANEL_ID') === partId && !ids.has(partId) &&
      uid > previousUid && thicknessMm === carcass.thicknessMm && thicknessMm === panel.max[2] - panel.min[2] &&
      panel.origin.every((v, i) => v === world.origin[i]) && panel.rotation.every((v, i) => v === world.rotation[i]));
    previousUid = uid;
    ids.add(assemblyId(partId));
    if (role !== 'left' && role !== 'right' && role !== 'base' && role !== 'top') continue;
    const shell = cabinets.get(cabinetId) ?? {};
    requirePose(!shell[role] && plate.axis === (role === 'left' || role === 'right' ? 0 : 1));
    const id = assemblyId(properties.get('PERO_MATERIAL_ID'));
    const color = properties.get('PERO_MATERIAL_COLOR');
    const material = nativeValue(member.node, 'Mat');
    requirePose(color && /^#[\da-f]{6}$/iu.test(color) && typeof material === 'string' &&
      material === 'Эскиз ' + id + ' ' + color);
    shell[role] = { plate, panel, middle: center(panel), material };
    cabinets.set(assemblyId(cabinetId), shell);
  }

  const choices: Contact[] = [];
  for (const [cabinetId, { left, right, base, top }] of cabinets) {
    requirePose(left && right && base && top);
    const across = oriented(left, right), up = oriented(base, top);
    requirePose(Math.abs(across.dot(up)) <= roundoff);
    const depth = new Vector3().crossVectors(across, up).normalize();
    for (const face of [left, right]) for (const end of [base, top]) {
      const faceUid = face.panel.uid, edgeUid = end.panel.uid;
      requirePose(contacts.has(faceUid + '/' + edgeUid));
      const a = range(face, depth), b = range(end, depth);
      const start = Math.max(a.start, b.start), lengthMm = Math.min(a.end, b.end) - start;
      const direction = across.clone().multiplyScalar(face === left ? 1 : -1);
      const delta = end.middle.clone().sub(face.middle);
      requirePose(lengthMm > roundoff && delta.dot(direction) > 0 && choices.length < 2000);
      const rear = face.middle.clone().addScaledVector(direction, -face.plate.thicknessMm / 2)
        .addScaledVector(up, delta.dot(up)).addScaledVector(depth, start - face.middle.dot(depth));
      const pair: AssemblyPair = { cabinetId, faceId: face.plate.partId, edgeId: end.plate.partId,
        faceUid, edgeUid, faceRole: face === left ? 'left' : 'right', edgeRole: end === base ? 'base' : 'top',
        lengthMm, faceMaterial: face.material, edgeMaterial: end.material };
      choices.push({ pair, direction, rear, depth, edge: end.panel });
    }
  }
  let maxUid = 0;
  for (const uid of model.members.keys()) maxUid = Math.max(maxUid, uid);
  requirePose(maxUid <= 0x7fff_ffff - 512);
  return { choices, maxUid, thicknessMm: carcass.thicknessMm };
}
