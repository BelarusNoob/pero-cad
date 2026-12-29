import { Box3, Euler, Quaternion, Vector3 } from 'three';
import type { DimensionAnchor } from '../../../scripts/approval3d/geometry-controls.mjs';
import { ApiError } from './api';
import type { AssemblyContext, AssemblyEnvelope, AssemblyPair, AssemblyReport, AssemblySelection } from './approval3d-assembly-api';

type Joints = NonNullable<AssemblyReport['joints']>;
type Measurement = Extract<Joints['placements'][number], { status: 'matched' }>['measurement'];
type Bounds = NonNullable<AssemblyReport['bounds']>;
type Part = AssemblyContext['revision']['scene']['parts'][number];
type Vector = Part['center'];
type Joint = AssemblyReport['placements'][number]['sample'];

const positive = (n: number) => Number.isFinite(n) && n > 0;
const uid = (n: number) => Number.isInteger(n) && n > 0 && n <= 0x7fff_ffff;
const text = (s: unknown) => typeof s === 'string' && !!s.trim();
const digest = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/u.test(s);
const vector = (v: Vector) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
const close = (x: number, y: number) => Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) < 1e-6;
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const match = (a: Joint, b: Joint) => a.ownerUid === b.ownerUid && a.faceUid === b.faceUid && a.edgeUid === b.edgeUid;
const failure = (status: string) => status === 'incomplete' || status === 'different';
const box = (b: Bounds['body']) => vector(b.min) && vector(b.max) && b.min.every((x, i) => x <= b.max[i]);
export const envelopeNotice = 'В файле сохранены определения отверстий. Объёмная модель крепежа отсутствует. Учитывается габарит, введённый сотрудником.';

function requireValid(value: unknown): asserts value {
  if (!value) throw new Error();
}

function checkFields<T extends object>(value: T | undefined, keys: string[]): asserts value is T {
  requireValid(value && Reflect.ownKeys(value).length === keys.length && keys.every(key => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    return field?.enumerable && 'value' in field;
  }));
}

function checkOffsets(offsets: AssemblyReport['offsets']) {
  checkFields(offsets, offsets && 'endMm' in offsets ? ['startMm', 'endMm'] : ['startMm']);
  const valid = (mm: number) => positive(mm) && mm <= 1_000_000;
  requireValid(valid(offsets.startMm) && (!('endMm' in offsets) || valid(offsets.endMm!)));
  return offsets;
}

function checkEnvelope(value: AssemblyEnvelope | undefined): asserts value is AssemblyEnvelope {
  checkFields(value, ['diameterMm', 'projectionMm', 'insertionMm', 'confirmed']);
  const { diameterMm, projectionMm, insertionMm, confirmed } = value;
  requireValid(confirmed === true && [diameterMm, projectionMm, insertionMm].every(n =>
    Number.isFinite(n) && n >= 0 && n <= 1_000_000 && !Object.is(n, -0)) && diameterMm / 2 > 0 && insertionMm > 0);
}

function safety(r: AssemblyReport | Joints, ctx: AssemblyContext, hash: string) {
  requireValid(r.referenceSha256 === hash && r.revisionId === ctx.revision.id && r.decisionId === ctx.decision.id &&
    r.releaseAllowed === false && r.physicalDrillingVerified === false && r.connectionsVerified === false &&
    r.materialCompatibilityVerified === false);
}

export function checkAssemblySelection(ctx: AssemblyContext, hash: string, selection: AssemblySelection) {
  const { choices, sample, pairs } = selection;
  try {
    safety(choices, ctx, hash);
    requireValid(choices.samples.includes(sample) && pairs.length && pairs.every(p => choices.pairs.includes(p)) &&
      new Set(pairs).size === pairs.length && sample.faceMm === choices.carcassThicknessMm &&
      sample.edgeMm === choices.carcassThicknessMm);
    if (sample.hasMesh) requireValid(!('acceptsEnvelope' in sample) && !('envelope' in selection));
    else {
      requireValid(sample.hasMesh === false && sample.acceptsEnvelope === true && sample.secondaryStart === 'edge');
      checkEnvelope(selection.envelope);
      checkOffsets(selection.offsets);
    }
  } catch {
    throw new ApiError(422, 'Проверьте выбранное крепление и подтвердите размеры для этой редакции.');
  }
}

function sameAnchor(a: DimensionAnchor, b: DimensionAnchor) {
  return 'part' in a ? 'part' in b && a.part === b.part && a.edge === b.edge :
    'seam' in b && equal(a.seam, b.seam);
}

function checkDimensions(r: AssemblyReport, scene: AssemblyContext['revision']['scene']) {
  const expected = scene.controlDimensions ?? [];
  const measured = r.controlDimensions === undefined ? [] : r.controlDimensions;
  requireValid(Array.isArray(measured) && measured.length === expected.length);
  measured.forEach((value, i) => {
    const ref = expected[i], axis = 'xyz'.indexOf(ref.axis);
    requireValid(value.source === ref.source && value.axis === ref.axis && value.mm === ref.mm &&
      sameAnchor(ref.from, value.from) && sameAnchor(ref.to, value.to) && vector(value.start) && vector(value.end) &&
      positive(value.actualMm) && close(value.actualMm, value.end[axis] - value.start[axis]) &&
      close(value.deltaMm, value.actualMm - ref.mm) && Math.abs(value.deltaMm) <= .001 + 1e-8);
  });
}

const turn = (part: Part) => new Quaternion().setFromEuler(new Euler(...(part.rotation ?? [0, 0, 0]), 'XYZ'));

// У панелей внешнего контура проверяем общий идентификатор корпуса.
// Сторону и ярус определяет положение плит в его локальных осях.
function checkPair(pair: AssemblyPair, face: Part, edge: Part) {
  const { cabinetId, faceRole, edgeRole } = pair;
  for (const part of [face, edge]) {
    const split = part.id.lastIndexOf('.');
    requireValid(split > 0 && part.id.slice(0, split) === cabinetId && !part.role && (part.shape ?? 'box') === 'box');
  }
  const rotation = turn(face);
  requireValid(close(rotation.angleTo(turn(edge)), 0));
  const delta = new Vector3(...edge.center).sub(new Vector3(...face.center)).applyQuaternion(rotation.invert());
  const half = face.size[2] / 2;
  const rear = Math.max(-half, delta.z - edge.size[2] / 2);
  const front = Math.min(half, delta.z + edge.size[2] / 2);
  requireValid(close(delta.x * (faceRole === 'left' ? 1 : -1), (face.size[0] + edge.size[0]) / 2) &&
    close(delta.y * (edgeRole === 'base' ? -1 : 1), (face.size[1] - edge.size[1]) / 2) &&
    close(front - rear, pair.lengthMm));
}

function checkChoices(r: AssemblyReport, parts: Map<string, Part>) {
  requireValid(Array.isArray(r.samples) && r.samples.length <= 512 && Array.isArray(r.pairs) && r.pairs.length <= 2000);
  const owners = new Set<number>();
  for (const s of r.samples) {
    requireValid([s.ownerUid, s.faceUid, s.edgeUid, s.fastId].every(uid) &&
      (!('acceptsEnvelope' in s) || (s.acceptsEnvelope === true && !s.hasMesh && s.secondaryStart === 'edge')) &&
      new Set([s.ownerUid, s.faceUid, s.edgeUid]).size === 3 && !owners.has(s.ownerUid) &&
      vector(s.entry) && typeof s.hasMesh === 'boolean' && (s.secondaryStart === 'edge' || s.secondaryStart === 'face') &&
      [s.faceMm, s.edgeMm, s.throughDiameterMm, s.edgeDiameterMm, s.edgeDepthMm].every(positive) &&
      text(s.faceMaterial) && text(s.edgeMaterial));
    owners.add(s.ownerUid);
  }
  const pairs = new Set<string>();
  const panels = new Map<number, string>();
  for (const pair of r.pairs) {
    const { faceUid, edgeUid, faceId, edgeId, faceRole, edgeRole } = pair;
    const face = parts.get(faceId), edge = parts.get(edgeId);
    const key = faceUid + '/' + edgeUid;
    requireValid(face && edge && face !== edge && !face.motion && !edge.motion && !pairs.has(key) &&
      face.size[0] === r.carcassThicknessMm && edge.size[1] === r.carcassThicknessMm &&
      text(pair.cabinetId) && uid(faceUid) && uid(edgeUid) && faceUid !== edgeUid && positive(pair.lengthMm) &&
      (faceRole === 'left' || faceRole === 'right') && (edgeRole === 'base' || edgeRole === 'top') &&
      text(pair.faceMaterial) && text(pair.edgeMaterial));
    checkPair(pair, face, edge);
    for (const [id, partId] of [[faceUid, faceId], [edgeUid, edgeId]] as const) {
      requireValid(!panels.has(id) || panels.get(id) === partId);
      panels.set(id, partId);
    }
    pairs.add(key);
  }
  requireValid(new Set(panels.values()).size === panels.size);
}

function checkPosition(pair: AssemblyPair, face: Part, edge: Part, entry: Vector, offset: number, measured?: Measurement) {
  const local = turn(face).invert();
  const sign = pair.faceRole === 'left' ? 1 : -1;
  const fromRear = (part: Part) => new Vector3(...entry).sub(new Vector3(...part.center))
    .applyQuaternion(local).addScaledVector(new Vector3(...part.size), .5);
  const a = fromRear(face), b = fromRear(edge);
  const outside = sign === 1 ? 0 : face.size[0], seam = sign === 1 ? 0 : edge.size[0];
  requireValid(offset > 0 && offset < pair.lengthMm && close(Math.min(a.z, b.z), offset) &&
    close(a.x, outside) && close(b.x, seam - sign * face.size[0]) && close(b.y, edge.size[1] / 2));
  if (!measured) return;
  const { direction, face: first, edge: second } = measured;
  requireValid(vector(direction) && new Vector3(...direction).applyQuaternion(local)
    .distanceTo(new Vector3(sign, 0, 0)) < 1e-6 && second.depthMm < edge.size[0]);
  // Локальные оси B3D идут вдоль волокон, поперёк и по толщине.
  // Для боковины это Y, Z, X корпуса, для дна и крышки X, Z, −Y.
  const at = (point: Vector, x: number, y: number, z: number) =>
    vector(point) && close(point[0], x) && close(point[1], y) && close(point[2], z);
  requireValid(at(first.entry, a.y, a.z, outside) && at(first.exit, a.y, a.z, outside + sign * first.depthMm) &&
    at(second.entry, seam, b.z, b.y) && at(second.exit, seam + sign * second.depthMm, b.z, b.y));
}

function checkLocalEnvelope(bounds: Bounds, { sample, envelope }: AssemblySelection) {
  if (!envelope) return requireValid(!('localEnvelope' in bounds));
  const local = bounds.localEnvelope;
  requireValid(local && box(local.entered) && box(local.catalog) && box(local.combined));
  const { entered, catalog, combined } = local;
  const radius = envelope.diameterMm / 2, depth = sample.faceMm + sample.edgeDepthMm;
  const hole = Math.max(sample.throughDiameterMm, sample.edgeDiameterMm) / 2;
  requireValid(envelope.insertionMm > sample.faceMm && envelope.insertionMm <= depth + 1e-8 &&
    equal(entered.min, [-envelope.projectionMm, -radius, -radius]) && equal(entered.max, [envelope.insertionMm, radius, radius]));
  for (const i of [0, 1, 2]) {
    requireValid(catalog.min[i] <= (i ? -hole : 0) + 1e-8 && catalog.max[i] >= (i ? hole : depth) - 1e-8 &&
      combined.min[i] === Math.min(entered.min[i], catalog.min[i]) &&
      combined.max[i] === Math.max(entered.max[i], catalog.max[i]));
  }
}

function checkWorldEnvelope(local: Bounds['body'], mount: Bounds['mounts'][number], measured: Measurement) {
  const origin = new Vector3(...mount.frame.origin), turn = new Quaternion(...mount.frame.rotation);
  requireValid(origin.distanceTo(new Vector3(...measured.entry)) < 1e-6 &&
    new Vector3(1, 0, 0).applyQuaternion(turn).distanceTo(new Vector3(...measured.direction)) < 1e-6);
  const world = new Box3(), limits = [local.min, local.max];
  for (const x of limits) for (const y of limits) for (const z of limits)
    world.expandByPoint(new Vector3(x[0], y[1], z[2]).applyQuaternion(turn).add(origin));
  for (const i of [0, 1, 2])
    requireValid(close(mount.min[i], world.min.getComponent(i)) && close(mount.max[i], world.max.getComponent(i)));
}

function checkBounds(r: AssemblyReport, parts: Map<string, Part>, selection: AssemblySelection) {
  const b = r.bounds;
  requireValid(b && box(b.body) && box(b.assembly) && box(b.sketch) && (!b.handles || box(b.handles)) &&
    Array.isArray(b.parts) && b.parts.length === parts.size &&
    Array.isArray(b.mounts) && b.mounts.length === r.placements.length);
  checkLocalEnvelope(b, selection);
  const plates = new Map<number, string>();
  for (const item of b.parts) {
    const part = parts.get(item.partId);
    requireValid(part && uid(item.uid) && !plates.has(item.uid) && box(item) &&
      (part.role === 'handle') === item.handle && item.motionId === part.motion);
    plates.set(item.uid, item.partId);
  }
  requireValid(new Set(plates.values()).size === parts.size);
  for (const pair of r.pairs)
    requireValid(plates.get(pair.faceUid) === pair.faceId && plates.get(pair.edgeUid) === pair.edgeId);
  for (const contact of r.joints!.uncheckedContacts)
    requireValid(plates.has(contact.faceUid) && plates.has(contact.edgeUid));
  const mounts = new Map<number, Bounds['mounts'][number]>();
  for (const item of b.mounts) {
    const { rotation, origin } = item.frame;
    requireValid(!mounts.has(item.uid) && !plates.has(item.uid) && box(item) && item.fastId === selection.sample.fastId &&
      vector(origin) && Array.isArray(rotation) && rotation.length === 4 && rotation.every(Number.isFinite));
    requireValid(close(Math.hypot(...rotation), 1));
    mounts.set(item.uid, item);
  }
  for (const [index, p] of r.placements.entries()) {
    const mount = mounts.get(p.ownerUid), check = r.joints!.placements[index];
    requireValid(mount && check.status === 'matched');
    if (b.localEnvelope) checkWorldEnvelope(b.localEnvelope.combined, mount, check.measurement);
    const { entry, direction, face, edge } = check.measurement;
    for (const [i, start] of entry.entries()) {
      const end = start + direction[i] * (face.depthMm + edge.depthMm);
      requireValid(mount.min[i] <= Math.min(start, end) + 1e-6 && mount.max[i] >= Math.max(start, end) - 1e-6);
      if (r.status === 'review') requireValid(mount.min[i] >= b.assembly.min[i] - 1e-6 &&
        mount.max[i] <= b.assembly.max[i] + 1e-6 && mount.min[i] >= b.sketch.min[i] - .001 &&
        mount.max[i] <= b.sketch.max[i] + .001);
    }
  }
  if (r.status === 'review') for (const [i, length] of
    [r.dimensions.width, r.dimensions.height, r.dimensions.depth].entries()) {
    requireValid(Math.abs(b.assembly.min[i]) <= .001 && Math.abs(b.assembly.max[i] - length) <= .001 &&
      Math.abs(b.sketch.max[i] - b.sketch.min[i] - length) <= .001 &&
      Math.abs(b.assembly.max[i] - b.assembly.min[i] - length) <= .001);
  }
}

function contactKey({ faceUid, edgeUid }: Joints['uncheckedContacts'][number]) {
  return Math.min(faceUid, edgeUid) + '/' + Math.max(faceUid, edgeUid);
}

function checkPlacements(r: AssemblyReport, parts: Map<string, Part>, selection: AssemblySelection) {
  const { sample, offsets, pairs } = selection;
  const perPair = offsets.endMm === undefined ? 1 : 2;
  const joints = r.joints;
  requireValid(r.placements.length === pairs.length * perPair &&
    new Set(r.placements.map(p => p.ownerUid)).size === r.placements.length && joints &&
    digest(joints.candidateSha256) && text(joints.message) && (failure(joints.status) || joints.status === 'matched') &&
    joints.expected === r.placements.length && Array.isArray(joints.placements) &&
    Array.isArray(joints.uncheckedContacts) && joints.uncheckedContacts.length <= 4096);
  const noMeasurements = joints.placements.length === 0;
  if (noMeasurements) requireValid(r.status === 'incomplete' && joints.status === 'incomplete' &&
    !r.bounds && !joints.uncheckedContacts.length && r.issues.length === 1 && r.issues[0] === joints.message);
  else requireValid(joints.placements.length === joints.expected);
  // При отказе непроверенная установка может остаться в списке контактов.
  const contacts = new Set(joints.placements.filter(p => p.status === 'matched').map(contactKey));
  for (const p of joints.uncheckedContacts) {
    requireValid(uid(p.faceUid) && uid(p.edgeUid) && p.faceUid !== p.edgeUid && !contacts.has(contactKey(p)));
    contacts.add(contactKey(p));
  }
  if (r.status === 'review') requireValid(joints.status === 'matched' && joints.checked === joints.expected &&
    joints.candidateSha256 === r.candidateSha256);
  let checked = 0;
  r.placements.forEach((p, index) => {
    const pair = pairs[Math.floor(index / perPair)], check = joints.placements[index];
    requireValid(uid(p.ownerUid) && vector(p.entry) && p.faceUid === pair.faceUid && p.edgeUid === pair.edgeUid &&
      match(p.sample, sample));
    const offset = index % perPair ? pair.lengthMm - offsets.endMm! : offsets.startMm;
    checkPosition(pair, parts.get(pair.faceId)!, parts.get(pair.edgeId)!, p.entry, offset,
      check?.status === 'matched' ? check.measurement : undefined);
    if (noMeasurements) return;
    requireValid(match(p, check) && match(check.sample, sample));
    if (check.status !== 'incomplete') checked++;
    if (check.status !== 'matched') {
      requireValid(failure(check.status) && text(check.message) && joints.status !== 'matched');
      return;
    }
    const { face, edge, entry, secondaryStart } = check.measurement;
    requireValid(check.hasMesh === sample.hasMesh && [check.materialNames.face, check.materialNames.edge]
      .every(v => ['same', 'different', 'unknown'].includes(v)) && vector(entry) &&
      entry.every((n, i) => close(n, p.entry[i])) && secondaryStart === sample.secondaryStart &&
      close(face.thicknessMm, sample.faceMm) && close(edge.thicknessMm, sample.edgeMm) &&
      close(face.diameterMm, sample.throughDiameterMm) && close(edge.diameterMm, sample.edgeDiameterMm) &&
      close(face.depthMm, sample.faceMm) && close(edge.depthMm, sample.edgeDepthMm));
  });
  requireValid(joints.checked === checked);
  if (r.bounds || r.status === 'review') checkBounds(r, parts, selection);
}

export function checkedAssemblyReport(value: unknown, ctx: AssemblyContext, hash: string, selection?: AssemblySelection): AssemblyReport {
  const { scene, requirements } = ctx.revision;
  const parts = new Map(scene.parts.map(p => [p.id, p]));
  const r = value as AssemblyReport;
  try {
    requireValid(r.version === 1 && r.kind === 'approval-assembly' && !('bytes' in r) && digest(r.sketchSha256) &&
      (r.status === 'review' || failure(r.status)) && r.carcassThicknessMm === requirements?.carcassThicknessMm &&
      r.parts === scene.parts.length && r.motions === scene.motions.length &&
      Array.isArray(r.issues) && r.issues.every(text) && Array.isArray(r.limitations) &&
      r.limitations.length && r.limitations.every(text) && Array.isArray(r.placements) && r.placements.length <= 512);
    safety(r, ctx, hash);
    for (const key of ['width', 'height', 'depth'] as const)
      requireValid(positive(r.dimensions[key]) && Math.abs(r.dimensions[key] - requirements![key]!) <= .001);
    checkDimensions(r, scene);
    checkChoices(r, parts);
    if (!r.placements.length || !selection?.envelope)
      requireValid(!('envelope' in r) && !('offsets' in r) && !r.limitations.includes(envelopeNotice));
    if (selection) {
      checkAssemblySelection(ctx, hash, selection);
      requireValid(selection.choices.sketchSha256 === r.sketchSha256 &&
        r.carcassThicknessMm === selection.choices.carcassThicknessMm &&
        equal(selection.choices.samples, r.samples) && equal(selection.choices.pairs, r.pairs));
    }
    if (r.status === 'review') requireValid(!r.issues.length && digest(r.planSha256) && digest(r.candidateSha256) &&
      r.placements.length > 0);
    else requireValid(r.issues.length && !('planSha256' in r) && !('candidateSha256' in r));
    if (r.placements.length) {
      requireValid(selection && r.joints);
      if (!selection.sample.hasMesh) {
        const { envelope } = selection;
        requireValid(envelope);
        checkEnvelope(r.envelope);
        const offsets = checkOffsets(r.offsets);
        requireValid(offsets.startMm === selection.offsets.startMm && offsets.endMm === selection.offsets.endMm &&
          r.limitations.includes(envelopeNotice) &&
          envelope.diameterMm === r.envelope.diameterMm && envelope.projectionMm === r.envelope.projectionMm &&
          envelope.insertionMm === r.envelope.insertionMm);
      } else requireValid(!('envelope' in r) && !('envelope' in selection));
      safety(r.joints, ctx, hash);
      checkPlacements(r, parts, selection);
      // Без результатов сверки не показываем координаты из задания и число контактов.
      if (!r.joints.placements.length) {
        const { joints, ...summary } = r;
        return { ...summary, placements: [] };
      }
    } else requireValid(!r.joints && !r.bounds);
    return r;
  } catch {
    throw new ApiError(422, 'Отчёт не прошёл сверку с редакцией, образцом и выбранными стыками. Проверьте образец заново.');
  }
}
