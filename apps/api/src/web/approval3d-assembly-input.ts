import { types } from 'node:util';
import { parseJointEnvelope, type JointEnvelope } from '../../../../packages/web-model/src/approval-b3d-assembly-envelope.js';
import type { JointSample } from '../../../../packages/web-model/src/approval-b3d-joint-job.js';
import { WebError } from './types.js';

export type AssemblyTarget = { cabinetId: string; faceId: string; edgeId: string };
export type AssemblyQuery = {
  version: 1;
  referenceSha256: string;
  sketchSha256?: string;
  revisionId?: string;
  decisionId?: string;
  sample?: JointSample;
  envelope?: JointEnvelope;
  offsets?: { startMm: number; endMm?: number };
  targets?: AssemblyTarget[];
};
export type AssemblyConfirmation = AssemblyQuery &
  Required<Pick<AssemblyQuery, 'sample' | 'offsets' | 'targets' | 'sketchSha256'>> &
  { confirmed: true; materialConfirmed: true; planSha256: string };

type Mode = 'preview' | 'build';
const limit = 256 * 1024;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
const fields = ['version', 'referenceSha256', 'sketchSha256', 'revisionId', 'decisionId', 'sample', 'offsets', 'targets', 'envelope'];
const sampleKeys = ['ownerUid', 'faceUid', 'edgeUid'];
const distances = ['startMm', 'endMm', 'diameterMm', 'projectionMm', 'insertionMm'];

function valid(ok: unknown): asserts ok {
  if (!ok) throw new WebError(422, 'Проверьте поля и значения задания проверочной сборки.');
}

// Снимаем копию только с собственных перечислимых полей данных, без вызова кода из задания.
function record(input: unknown, keys: string[]) {
  valid(input !== null && typeof input === 'object' && !types.isProxy(input) &&
    (Object.getPrototypeOf(input) === null || Object.getPrototypeOf(input) === Object.prototype));
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    const field = Object.getOwnPropertyDescriptor(input, key);
    valid(typeof key === 'string' && keys.includes(key) && field?.enumerable && 'value' in field);
    result[key] = field.value;
  }
  return result;
}

export function assemblyId(v: unknown): string {
  valid(typeof v === 'string' && /^[\p{L}\p{N}_~-][\p{L}\p{N}_.~-]{0,119}$/u.test(v) &&
    !['__proto__', 'prototype', 'constructor'].includes(v));
  return v;
}

function digest(v: unknown) {
  valid(typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v));
  return v;
}

function uid(v: unknown) {
  valid(typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 0x7fff_ffff);
  return v;
}

function offset(v: unknown) {
  valid(typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1_000_000);
  return v;
}

function targets(input: unknown, perPair: number) {
  valid(!types.isProxy(input) && Array.isArray(input) && Object.getPrototypeOf(input) === Array.prototype &&
    input.length > 0 && input.length * perPair <= 512 && Reflect.ownKeys(input).length === input.length + 1);
  const seen = new Set<string>();
  return Array.from({ length: input.length }, (_, i) => {
    const item = Object.getOwnPropertyDescriptor(input, i);
    valid(item?.enumerable && 'value' in item);
    const row = record(item.value, ['cabinetId', 'faceId', 'edgeId']);
    const cabinetId = assemblyId(row.cabinetId), faceId = assemblyId(row.faceId), edgeId = assemblyId(row.edgeId);
    const key = cabinetId + '/' + faceId + '/' + edgeId;
    valid(faceId !== edgeId && !seen.has(key));
    seen.add(key);
    return { cabinetId, faceId, edgeId };
  });
}

export function checkAssemblyInput(input: unknown, mode: 'build'): AssemblyConfirmation;
export function checkAssemblyInput(input: unknown, mode: 'preview'): AssemblyQuery;
export function checkAssemblyInput(input: unknown, mode: Mode): AssemblyQuery | AssemblyConfirmation;
export function checkAssemblyInput(input: unknown, mode: Mode): AssemblyQuery | AssemblyConfirmation {
  valid(mode === 'preview' || mode === 'build');
  const job = record(input, mode === 'preview' ? fields : [...fields, 'confirmed', 'materialConfirmed', 'planSha256']);
  valid(job.version === 1);
  const result: AssemblyQuery = { version: 1, referenceSha256: digest(job.referenceSha256) };
  if ('sketchSha256' in job) result.sketchSha256 = digest(job.sketchSha256);
  if ('revisionId' in job || 'decisionId' in job) {
    valid(typeof job.revisionId === 'string' && uuid.test(job.revisionId) &&
      typeof job.decisionId === 'string' && uuid.test(job.decisionId));
    result.revisionId = job.revisionId;
    result.decisionId = job.decisionId;
  }
  if ('sample' in job) {
    const row = record(job.sample, sampleKeys);
    const ownerUid = uid(row.ownerUid), faceUid = uid(row.faceUid), edgeUid = uid(row.edgeUid);
    valid(new Set([ownerUid, faceUid, edgeUid]).size === 3);
    result.sample = { ownerUid, faceUid, edgeUid };
  }
  if ('offsets' in job) {
    const row = record(job.offsets, ['startMm', 'endMm']);
    result.offsets = { startMm: offset(row.startMm) };
    if ('endMm' in row) result.offsets.endMm = offset(row.endMm);
  }
  if ('targets' in job) result.targets = targets(job.targets, result.offsets?.endMm === undefined ? 1 : 2);
  const { sample, offsets, targets: selected, sketchSha256 } = result;
  if ((sample || offsets || selected || sketchSha256 || 'envelope' in job) &&
      !(sample && offsets && selected && sketchSha256))
    throw new WebError(422, 'Укажите в задании установку образца, стыки, отступы и SHA-256 эскиза вместе.');
  if ('envelope' in job) {
    try { result.envelope = parseJointEnvelope(job.envelope); }
    catch { throw new WebError(422, 'Проверьте и подтвердите наружный диаметр, выступ и глубину крепежа в миллиметрах.'); }
  }
  if (mode === 'build') {
    valid(job.confirmed === true && job.materialConfirmed === true && sample && offsets && selected && sketchSha256);
    const confirmed = { ...result, sample, offsets, targets: selected, sketchSha256,
      confirmed: true as const, materialConfirmed: true as const, planSha256: digest(job.planSha256) };
    valid(Buffer.byteLength(JSON.stringify(confirmed)) <= limit);
    return confirmed;
  }
  valid(Buffer.byteLength(JSON.stringify(result)) <= limit);
  return result;
}

// Сравнение десятичной записи до и после чтения не позволяет незаметно
// округлить размер. Концевые нули и эквивалентная экспонента допустимы.
function decimal(text: string) {
  const [mantissa, exponent = '0'] = text.toLowerCase().split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const digits = (whole + fraction).replace(/^0+/u, '');
  return digits ? digits.replace(/0+$/u, '') + 'e' + (digits.length - fraction.length + Number(exponent)) : '0';
}

export function parseAssemblyInput(text: string, mode: 'build'): AssemblyConfirmation;
export function parseAssemblyInput(text: string, mode: 'preview'): AssemblyQuery;
export function parseAssemblyInput(text: string, mode: Mode): AssemblyQuery | AssemblyConfirmation;
export function parseAssemblyInput(text: string, mode: Mode): AssemblyQuery | AssemblyConfirmation {
  try {
    valid(typeof text === 'string' && Buffer.byteLength(text) <= limit);
    const parsed = JSON.parse(text, (key, value, context?: { source?: string }) => {
      const source = context?.source ?? '';
      if (sampleKeys.includes(key) || key === 'version') valid(/^[1-9]\d*$/u.test(source));
      if (distances.includes(key))
        valid(typeof value === 'number' && Number.isFinite(value) && source.length <= 64 &&
          decimal(source) === decimal(String(value)));
      return value;
    });
    const job = checkAssemblyInput(parsed, mode);
    // В допустимых ключах и значениях нет двоеточий. Каждый повтор ключа
    // добавляет разделитель, включая экранированные дубли одного имени.
    valid(text.split(':').length === JSON.stringify(job).split(':').length);
    return job;
  } catch (error) {
    if (error instanceof WebError) throw error;
    throw new WebError(422, 'Проверьте формат JSON задания сборки.');
  }
}
