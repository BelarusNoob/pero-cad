import { types } from 'node:util';
import type { Vec3 } from './spec.js';

export type JointSample = { ownerUid: number; faceUid: number; edgeUid: number };
export type JointPlacement = JointSample & { sample: JointSample; entry: Vec3 };
export type JointJob = {
  version: 1;
  confirmed: true;
  referenceSha256: string;
  candidateSha256: string;
  revisionId?: string;
  decisionId?: string;
  placements: JointPlacement[];
};

const limit = 256 * 1024;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
const digest = /^[a-f0-9]{64}$/u;
const ids = ['ownerUid', 'faceUid', 'edgeUid'];
const fields = ['version', 'confirmed', 'referenceSha256', 'candidateSha256', 'revisionId', 'decisionId', 'placements'];

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error('Некорректное задание проверки стыков.');
}

// Из прямого вызова берём только собственные поля данных, без вычисляемых свойств и наследования.
function record(value: unknown, keys: string[]): Record<string, unknown> {
  requireValid(value !== null && typeof value === 'object' && !types.isProxy(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null));
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    requireValid(typeof key === 'string' && keys.includes(key) && field?.enumerable && 'value' in field);
    result[key] = field.value;
  }
  return result;
}

function array(value: unknown, min: number, max: number): unknown[] {
  requireValid(!types.isProxy(value) && Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype &&
    value.length >= min && value.length <= max && Reflect.ownKeys(value).length === value.length + 1);
  return Array.from({ length: value.length }, (_, i) => {
    const item = Object.getOwnPropertyDescriptor(value, i);
    requireValid(item?.enumerable && 'value' in item);
    return item.value;
  });
}

function uid(number: unknown): number {
  requireValid(typeof number === 'number' && Number.isInteger(number) && number > 0 && number <= 0x7fffffff);
  return number;
}

function triple(row: Record<string, unknown>): JointSample {
  const ownerUid = uid(row.ownerUid), faceUid = uid(row.faceUid), edgeUid = uid(row.edgeUid);
  requireValid(new Set([ownerUid, faceUid, edgeUid]).size === 3);
  return { ownerUid, faceUid, edgeUid };
}

// До чтения длины массива для бюджета исключаем вычисляемые свойства
// самой заявки и перехват доступа к массиву через Proxy.
export function checkPlacementFields(input: unknown, keys: string[]) {
  const row = record(input, keys);
  requireValid(keys.every(key => Object.hasOwn(row, key)) &&
    !types.isProxy(row.placements) && Array.isArray(row.placements));
}

export function checkJointPlacements(input: unknown): JointPlacement[] {
  const owners = new Set<number>(), samples = new Map<number, JointSample>();
  return array(input, 1, 512).map(item => {
    const row = record(item, [...ids, 'sample', 'entry']);
    const target = triple(row), sample = triple(record(row.sample, ids));
    const previous = samples.get(sample.ownerUid);
    requireValid(!owners.has(target.ownerUid) && (!previous ||
      (previous.faceUid === sample.faceUid && previous.edgeUid === sample.edgeUid)));
    owners.add(target.ownerUid);
    samples.set(sample.ownerUid, sample);
    const entry = array(row.entry, 3, 3);
    requireValid(entry.every(n => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 1_000_000));
    return { ...target, sample, entry: entry as Vec3 };
  });
}

function checked(input: unknown): JointJob {
  const job = record(input, fields);
  const { referenceSha256, candidateSha256, revisionId, decisionId } = job;
  requireValid(job.version === 1 && job.confirmed === true && typeof referenceSha256 === 'string' &&
    digest.test(referenceSha256) && typeof candidateSha256 === 'string' && digest.test(candidateSha256));
  requireValid(!('revisionId' in job) || (typeof revisionId === 'string' && uuid.test(revisionId)));
  requireValid(!('decisionId' in job) || (revisionId && typeof decisionId === 'string' && uuid.test(decisionId)));
  const placements = checkJointPlacements(job.placements);
  return { version: 1, confirmed: true, referenceSha256, candidateSha256, placements,
    ...(typeof revisionId === 'string' && { revisionId }), ...(typeof decisionId === 'string' && { decisionId }) };
}

export function checkJointJob(input: unknown): JointJob {
  try {
    return checked(input);
  } catch {
    throw new Error('Некорректное задание проверки стыков.');
  }
}

export function parseJointJob(text: string): JointJob {
  try {
    requireValid(typeof text === 'string' && Buffer.byteLength(text) <= limit);
    const parsed = JSON.parse(text, (key, value, context?: { source?: string }) => {
      if (ids.includes(key) || key === 'version') requireValid(/^[1-9]\d*$/u.test(context?.source ?? ''));
      return value;
    });
    const job = checked(parsed);
    // В допустимых ключах и строковых значениях нет двоеточий. Каждый повтор
    // добавляет разделитель, даже если JSON.parse склеил экранированные ключи.
    requireValid(text.split(':').length === JSON.stringify(job).split(':').length);
    return job;
  } catch {
    throw new Error('Некорректное задание проверки стыков.');
  }
}
