import type { ApprovalScene } from './geometry.mjs';

// Общий договор сервера и просмотрщика. Права на выпуск не входят в эту операцию.
export type ProductionConfirmation = {
  version: 1;
  planSha256: string;
  candidateSha256: string;
  kitId: string;
  confirmed: true;
  materialConfirmed: true;
};

export type ProductionSample = {
  id: string;
  label: string;
  thicknessMm: number;
  referenceSha256: string;
  offsets: { startMm: number; endMm: number };
  envelope?: { diameterMm: number; projectionMm: number; insertionMm: number; confirmed: true };
  hasMesh: boolean;
  throughDiameterMm: number;
  edgeDiameterMm: number;
  edgeDepthMm: number;
  secondaryStart?: 'face' | 'edge';
  faceMaterial: string;
  edgeMaterial: string;
};

type Summary = {
  version: 1;
  kind: 'production-check';
  projectId: string;
  revisionId: string;
  revisionNumber: number;
  decisionId: string | null;
  releaseAllowed: false;
  physicalDrillingVerified: false;
  connectionsVerified: false;
  dimensions: { width: number; height: number; depth: number };
  dimensionsProposed: boolean;
  materials?: { face: string[]; edge: string[] };
  carcassThicknessMm?: number;
  drawers: number;
  drawerDirection?: 'front' | 'left' | 'right' | 'mixed';
  doors: number;
  unclassified?: { slides: number; hinges: number };
  parts: number;
  counts: { pairs: number; mounts: number; holes: number; otherContacts?: number };
  blocking: string[];
  outstanding: string[];
};

// Компилятор сохраняет движения импорта в начале списка. Только оставшиеся
// движения принадлежат ящикам и створкам проверенного корпуса.
export function productionOpening(motions: ApprovalScene['motions'], freeCount: number) {
  const free = motions.slice(0, freeCount);
  const slides = free.filter(m => m.kind === 'slide').length;
  const known = motions.slice(freeCount);
  const drawers = known.filter(m => m.kind === 'slide');
  const directions = new Set(drawers.map(({ delta: [x, y, z] }) => {
    if (y === 0 && x === 0 && z > 0) return 'front';
    if (y === 0 && z === 0 && x !== 0) return x < 0 ? 'left' : 'right';
    return 'mixed';
  }));
  const drawerDirection: Summary['drawerDirection'] = directions.size === 1 ? [...directions][0] : 'mixed';
  return {
    drawers: drawers.length, doors: known.length - drawers.length,
    ...(drawers.length > 0 && { drawerDirection }),
    ...(freeCount > 0 && { unclassified: { slides, hinges: freeCount - slides } }),
  };
}

type OpeningRequirements = Partial<Pick<Summary, 'drawers' | 'doors' | 'drawerDirection'>> & {
  drawerRows?: number[]; doorRows?: number[];
};

export function productionOpeningIssue(report: ProductionReport, requirements?: OpeningRequirements) {
  if (!requirements) return;
  for (const [key, rows, label] of [
    ['drawers', 'drawerRows', 'ящиков'], ['doors', 'doorRows', 'створок'],
  ] as const) {
    const total = requirements[rows]?.reduce((sum, n) => sum + n, 0);
    for (const count of [requirements[key], total]) {
      if (count !== undefined && count !== report[key])
        return `Задано ${label} ${count}, по проверенной конструкции ${report[key]}. Уточните состав в «Параметрах».`;
    }
  }
  const way = requirements.drawerDirection;
  if (way && way !== report.drawerDirection) {
    const names = { front: 'вперёд', left: 'влево', right: 'вправо', mixed: 'в разные стороны' };
    const actual = report.drawerDirection ? names[report.drawerDirection] : 'нет ящиков';
    return `Задано выдвижение ${names[way]}, по проверенной конструкции ${actual}. Уточните открывание в «Параметрах».`;
  }
}

export type ProductionReport = Summary & (
  | { status: 'blocked'; kit?: ProductionSample; planSha256?: never; candidateSha256?: never }
  | { status: 'review'; carcassThicknessMm: number; kit: ProductionSample; planSha256: string; candidateSha256: string }
);

type Row = Record<string, unknown>;
function fields(value: unknown, required: string[], optional: string[] = []): value is Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null) && required.every(key => Object.hasOwn(value, key)) &&
    Reflect.ownKeys(value).every(key => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      return typeof key === 'string' && (required.includes(key) || optional.includes(key)) &&
        field?.enumerable && 'value' in field && field.value !== undefined;
    });
}
const digest = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
const id = (v: unknown) => typeof v === 'string' && /^[a-z][a-z0-9-]{0,31}$/u.test(v) &&
  v !== 'constructor' && v !== 'prototype';
const uuid = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(v);
const mm = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const lines = (v: unknown) => Array.isArray(v) && v.length <= 64 && Object.keys(v).length === v.length &&
  v.every(line => typeof line === 'string' && line.trim() && line.length <= 512 && !/[\p{C}<>]/u.test(line));

export function isProductionConfirmation(input: unknown): input is ProductionConfirmation {
  return fields(input, ['version', 'planSha256', 'candidateSha256', 'kitId', 'confirmed', 'materialConfirmed']) &&
    input.version === 1 && digest(input.planSha256) && digest(input.candidateSha256) && id(input.kitId) &&
    input.confirmed === true && input.materialConfirmed === true;
}

function sample(value: unknown, thickness: unknown) {
  if (!fields(value, ['id', 'label', 'thicknessMm', 'referenceSha256', 'offsets', 'hasMesh', 'throughDiameterMm',
    'edgeDiameterMm', 'edgeDepthMm', 'faceMaterial', 'edgeMaterial'], ['envelope', 'secondaryStart'])) return false;
  const { offsets, envelope, label } = value;
  const material = (v: unknown) => typeof v === 'string' && /^[а-яёa-z0-9 ,.]{1,48}$/iu.test(v);
  return id(value.id) && typeof label === 'string' && label.length >= 3 && label.length <= 64 &&
    /^[а-яё][а-яё0-9]*(?:[ -][а-яё0-9]+)*$/iu.test(label) && label.replace(/\D/gu, '').length <= 6 && digest(value.referenceSha256) &&
    mm(value.thicknessMm) && value.thicknessMm === thickness && mm(value.throughDiameterMm) &&
    (value.secondaryStart === undefined || value.secondaryStart === 'edge' || value.secondaryStart === 'face') &&
    mm(value.edgeDiameterMm) && mm(value.edgeDepthMm) && material(value.faceMaterial) && material(value.edgeMaterial) &&
    fields(offsets, ['startMm', 'endMm']) && mm(offsets.startMm) && mm(offsets.endMm) &&
    (value.hasMesh === true ? envelope === undefined :
      value.hasMesh === false && fields(envelope, ['diameterMm', 'projectionMm', 'insertionMm', 'confirmed']) &&
      mm(envelope.diameterMm) && mm(envelope.insertionMm) && envelope.confirmed === true &&
      (mm(envelope.projectionMm) || Object.is(envelope.projectionMm, 0)));
}

function colors(v: unknown) {
  return Array.isArray(v) && v.length > 0 && v.length <= 256 && new Set(v).size === v.length &&
    v.every(color => typeof color === 'string' && /^#[a-f0-9]{6}$/iu.test(color));
}

export function isProductionReport(input: unknown): input is ProductionReport {
  if (!fields(input, ['version', 'kind', 'projectId', 'revisionId', 'revisionNumber', 'decisionId', 'releaseAllowed',
    'physicalDrillingVerified', 'connectionsVerified', 'dimensions', 'dimensionsProposed', 'drawers', 'doors', 'parts',
    'counts', 'blocking', 'outstanding', 'status'], ['carcassThicknessMm', 'drawerDirection', 'unclassified',
    'materials', 'kit', 'planSha256', 'candidateSha256'])) return false;
  const { dimensions, carcassThicknessMm, counts, drawers, doors, drawerDirection, kit, blocking, outstanding } = input;
  const { materials, unclassified } = input;
  let free = 0;
  if (unclassified !== undefined) {
    if (!fields(unclassified, ['slides', 'hinges']) || !count(unclassified.slides) || !count(unclassified.hinges)) return false;
    free = unclassified.slides + unclassified.hinges;
    if (!free) return false;
  }
  if (materials !== undefined && (!fields(materials, ['face', 'edge']) || !colors(materials.face) || !colors(materials.edge)))
    return false;
  if (input.version !== 1 || input.kind !== 'production-check' || !uuid(input.projectId) || !uuid(input.revisionId) ||
      !count(input.revisionNumber) || !input.revisionNumber || (input.decisionId !== null && !uuid(input.decisionId)) ||
      input.releaseAllowed !== false || input.physicalDrillingVerified !== false || input.connectionsVerified !== false ||
      !fields(dimensions, ['width', 'height', 'depth']) || !mm(dimensions.width) || !mm(dimensions.height) || !mm(dimensions.depth) ||
      typeof input.dimensionsProposed !== 'boolean' || (carcassThicknessMm !== undefined && !mm(carcassThicknessMm)) ||
      !count(drawers) || !count(doors) || drawers + doors + free > 32 || !count(input.parts) || !input.parts || input.parts > 512 ||
      (drawers ? typeof drawerDirection !== 'string' || !['front', 'left', 'right', 'mixed'].includes(drawerDirection)
        : drawerDirection !== undefined) || (kit !== undefined && !sample(kit, carcassThicknessMm)) ||
      !fields(counts, ['pairs', 'mounts', 'holes'], ['otherContacts']) ||
      !count(counts.pairs) || !count(counts.mounts) || !count(counts.holes) ||
      (counts.otherContacts !== undefined && !count(counts.otherContacts)) ||
      !Array.isArray(blocking) || !lines(blocking) || !Array.isArray(outstanding) || !outstanding.length || !lines(outstanding) ||
      new TextEncoder().encode(JSON.stringify(input)).length > 64 * 1024) return false;
  if (input.status === 'blocked') return blocking.length > 0 && !counts.pairs && !counts.mounts && !counts.holes &&
    input.planSha256 === undefined && input.candidateSha256 === undefined;
  return input.status === 'review' && !blocking.length && kit !== undefined && digest(input.planSha256) &&
    digest(input.candidateSha256) && counts.pairs > 0 && counts.pairs % 4 === 0 && counts.pairs * 2 === counts.mounts &&
    counts.mounts <= 512 && counts.mounts * 2 === counts.holes;
}
