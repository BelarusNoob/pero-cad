import { types } from 'node:util';
import { requireAssembly as ensure } from './approval-b3d-assembly-codec.js';
import { checkCatalogEdgeWord, checkEnvelopeEntry, checkEnvelopeOwner } from './approval-b3d-assembly-layout.js';
import { coordinate } from './approval-b3d-bounds.js';
import { checkJointGeometry } from './approval-b3d-joint-geometry.js';
import type { JointSample } from './approval-b3d-joint-job.js';
import type { JointModel } from './approval-b3d-joint-model.js';
import { nativeValue } from './native-artifact.js';

export type JointEnvelope = { diameterMm: number; projectionMm: number; insertionMm: number; confirmed: true };
export type EnvelopeSelection = { sample: JointSample; envelope: JointEnvelope };

// Прямые вызовы записи проходят те же ограничения формы, что и JSON задания.
function data(input: unknown, keys: string[]) {
  ensure(input !== null && typeof input === 'object' && !types.isProxy(input) &&
    (Object.getPrototypeOf(input) === null || Object.getPrototypeOf(input) === Object.prototype) &&
    Reflect.ownKeys(input).length === keys.length);
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const property = Object.getOwnPropertyDescriptor(input, key);
    ensure(property?.enumerable && 'value' in property);
    result[key] = property.value;
  }
  return result;
}

export function parseJointEnvelope(value: unknown): JointEnvelope {
  const { diameterMm, projectionMm, insertionMm, confirmed } = data(value,
    ['diameterMm', 'projectionMm', 'insertionMm', 'confirmed']);
  ensure(confirmed === true && coordinate(diameterMm) && diameterMm / 2 > 0 &&
    coordinate(projectionMm) && projectionMm >= 0 && !Object.is(projectionMm, -0) &&
    coordinate(insertionMm) && insertionMm > 0);
  return { diameterMm, projectionMm, insertionMm, confirmed };
}

function uid(value: unknown): number {
  ensure(typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0x7fff_ffff);
  return value;
}

function parseSample(value: unknown): JointSample {
  const { ownerUid, faceUid, edgeUid } = data(value, ['ownerUid', 'faceUid', 'edgeUid']);
  ensure(new Set([ownerUid, faceUid, edgeUid]).size === 3);
  return { ownerUid: uid(ownerUid), faceUid: uid(faceUid), edgeUid: uid(edgeUid) };
}

export function parseEnvelopeSelection(value: unknown): EnvelopeSelection {
  const { sample, envelope } = data(value, ['sample', 'envelope']);
  return { sample: parseSample(sample), envelope: parseJointEnvelope(envelope) };
}

function array(value: unknown, min: number, max: number): asserts value is unknown[] {
  ensure(!types.isProxy(value) && Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype &&
    value.length >= min && value.length <= max && Reflect.ownKeys(value).length === value.length + 1);
  for (let i = 0; i < value.length; i++) {
    const item = Object.getOwnPropertyDescriptor(value, i);
    ensure(item?.enumerable && 'value' in item);
  }
}

// FastID и поза читаются при выборе записи и при создании каждого Obj.
// Исключаем вычисляемые значения до первого обращения к ним.
export function checkEnvelopeMounts(mounts: unknown) {
  array(mounts, 1, 512);
  for (const mount of mounts) {
    const { frame } = data(mount, ['ownerUid', 'fastId', 'frame']);
    const { origin, rotation } = data(frame, ['origin', 'rotation']);
    array(origin, 3, 3);
    array(rotation, 4, 4);
  }
}

// Признак разрешает запросить размеры для конкретной установки. Проверка
// свободного места с этими размерами выполняется после их подтверждения.
export function supportsManualEnvelope(model: JointModel, sample: JointSample): boolean {
  try {
    const checked = parseSample(sample);
    const owner = model.members.get(checked.ownerUid), id = model.links.get(checked.ownerUid);
    ensure(owner && owner.parent === undefined && id !== undefined && !model.meshes.has(id) &&
      nativeValue(owner.node, 'ID') === checked.ownerUid && nativeValue(owner.node, 'FastID') === id);
    // Геометрия каталога проверяется при проекции установок. Запись
    // без владельца осталась бы вне проверки сетки, рёбер и осей.
    const used = new Set(model.links.values());
    ensure(used.size === model.catalog.size);
    for (const key of model.catalog.keys()) ensure(used.has(key));
    for (const key of model.meshes) checkCatalogEdgeWord(model.catalog.get(key)!, model.types);
    const entry = model.catalog.get(id);
    ensure(entry && entry.name === 'F' + id && nativeValue(entry, 'FastID') === id);
    checkEnvelopeOwner(owner.node, model.types);
    checkEnvelopeEntry(entry, model.types);
    const result = checkJointGeometry(model.projection, checked);
    return result.status === 'matched' && result.measurement.secondaryStart === 'edge';
  } catch {
    return false;
  }
}
