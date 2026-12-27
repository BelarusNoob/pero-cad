import type { Decision } from './approval3d-engineering-api';

export class ReferenceFileError extends Error {}

export async function referenceHash(file: File) {
  if (!file.name.toLowerCase().endsWith('.b3d') || !file.size || file.size > 250 * 1024 ** 2) {
    throw new ReferenceFileError('Выберите непустой файл .b3d до 250 МиБ.');
  }
  if (!crypto.subtle) throw new ReferenceFileError('Для расчёта SHA-256 откройте сайт через HTTPS.');
  // Совпадение заголовка отсеивает переименованные файлы. Структуру модели проверит локальный агент.
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (String.fromCharCode(...bytes.subarray(0, 4)) === 'BZ80') {
    throw new ReferenceFileError('Для BZ80 сохраните копию в формате BZ85 средствами БАЗИСа. Не меняйте заголовок вручную.');
  }
  const header = [0x42, 0x5a, 0x38, 0x35, 1, 0, 0, 255, 0];
  if (bytes.length <= header.length || !header.every((n, i) => bytes[i] === n)) {
    throw new ReferenceFileError('Не найден заголовок BZ85. Выберите совместимый файл БАЗИСа.');
  }
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
}

function checkBinding(value: unknown, current: Decision): asserts value is Record<string, unknown> {
  if (!current.confirmed || current.mode !== 'reference' || !isHash(current.referenceSha256) ||
      !value || typeof value !== 'object' ||
      !('decisionId' in value) || value.decisionId !== current.id ||
      !('revisionId' in value) || value.revisionId !== current.revisionId ||
      !('referenceSha256' in value) || value.referenceSha256 !== current.referenceSha256) throw new Error();
}

export const axes = ['width', 'depth', 'height'] as const;
type Dimensions = Record<typeof axes[number], number>;
type PanelSizes = Dimensions & { measured: number; total: number };
type Status = 'matched' | 'different' | 'incomplete';
type SizeCheck = {
  expected: Dimensions; reference?: Dimensions; candidate?: Dimensions; status: Status; toleranceMm: number;
  referencePanels?: PanelSizes; candidatePanels?: PanelSizes;
};

function readDimensions(value: unknown): Dimensions {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== axes.length ||
      !('width' in value) || !('depth' in value) || !('height' in value)) throw new Error();
  const { width, depth, height } = value;
  if (!positive(width) || !positive(depth) || !positive(height)) throw new Error();
  return { width, depth, height };
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function readPanels(value: unknown, full: Dimensions | undefined): PanelSizes {
  if (full || !value || typeof value !== 'object' || Array.isArray(value) ||
      !('measured' in value) || !('total' in value)) throw new Error();
  const { measured, total, ...size } = value;
  if (!count(measured) || !count(total) || measured === 0 || measured > total) throw new Error();
  return { ...readDimensions(size), measured, total };
}

function checkedExpected(value: unknown, current: Decision) {
  const expected = readDimensions(value);
  if (axes.some(axis => current.measurements?.[axis] !== expected[axis])) throw new Error();
  return expected;
}

export function checkedJob(value: unknown, current: Decision) {
  checkBinding(value, current);
  const { material } = current;
  if (value.version !== 1 || value.confirmed !== true || Object.keys(value).length !== (material ? 7 : 6)) {
    throw new Error();
  }
  checkedExpected(value.dimensions, current);
  if (material) {
    const item = value.material;
    if (!item || typeof item !== 'object' || Object.keys(item).length !== 2 ||
      !('uid' in item) || item.uid !== material.uid ||
      !('expected' in item) || item.expected !== material.expected) throw new Error();
  }
  return value;
}

export class MissingDimensionsError extends Error {}

const toleranceMm = 0.001;

export function outsideTolerance(measured: number, expected: number) {
  // Вычитание близких чисел может дать ложное превышение прямо на границе допуска.
  return measured < expected - toleranceMm || measured > expected + toleranceMm;
}

function checkedSizes(value: unknown, current: Decision): SizeCheck {
  if (value === undefined) {
    throw new MissingDimensionsError('В отчёте нет сверки габаритов. Скачайте новое задание и повторите compare.');
  }
  if (!value || typeof value !== 'object' || !('expected' in value) || !('status' in value) ||
      !('toleranceMm' in value) || value.toleranceMm !== toleranceMm) throw new Error();
  const expected = checkedExpected(value.expected, current);
  const reference = 'reference' in value ? readDimensions(value.reference) : undefined;
  const candidate = 'candidate' in value ? readDimensions(value.candidate) : undefined;
  const different = [reference, candidate].some(size => size &&
    axes.some(axis => outsideTolerance(size[axis], expected[axis])));
  const status = different ? 'different' : reference && candidate ? 'matched' : 'incomplete';
  if (value.status !== status) throw new Error();
  const result: SizeCheck = { expected, reference, candidate, status, toleranceMm };
  if ('referencePanels' in value) result.referencePanels = readPanels(value.referencePanels, reference);
  if ('candidatePanels' in value) result.candidatePanels = readPanels(value.candidatePanels, candidate);
  return result;
}

const fields = ['objects', 'panels', 'butts', 'cuts', 'holes', 'holeOwners'] as const;
type Counts = Record<typeof fields[number], number>;
type Summary = Partial<Counts> & { issues?: number };
type Check = { before: Summary; after: Summary; differences: number; issues: number };
export type Report = {
  status: Status; candidateSha256: string; dimensions: SizeCheck; hasNative: boolean;
  panels?: number; holes?: number; differences: number; issues: number;
};

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function checkLayer(layer: unknown, matched: boolean): asserts layer is Check {
  if (!layer || typeof layer !== 'object' ||
      !('issues' in layer) || !count(layer.issues) || !('differences' in layer) || !count(layer.differences) ||
      !('before' in layer) || !('after' in layer)) throw new Error();
  if (matched && 'counts' in layer && (!layer.counts || typeof layer.counts !== 'object' ||
      Array.isArray(layer.counts) || Object.values(layer.counts).some(n => n !== 0))) throw new Error();
  if (matched && 'findings' in layer && (!Array.isArray(layer.findings) || layer.findings.length)) throw new Error();
  for (const summary of [layer.before, layer.after]) {
    if (!summary || typeof summary !== 'object' || Array.isArray(summary)) throw new Error();
    const counts = summary as Record<string, unknown>;
    // При неполной сверке CLI может пропустить недоступные счётчики.
    for (const key of fields) if ((matched || key in counts) && !count(counts[key])) throw new Error();
    if ('issues' in counts && (!count(counts.issues) || (matched && counts.issues !== 0))) throw new Error();
  }
}

function checkSizeConsistency(sizes: SizeCheck, file: Check, sameFile: boolean) {
  const { reference, candidate, referencePanels, candidatePanels } = sizes;
  // Из одних и тех же байтов получаются одинаковые замеры, включая доступность данных.
  if (sameFile && (axes.some(axis => reference?.[axis] !== candidate?.[axis] ||
      referencePanels?.[axis] !== candidatePanels?.[axis]) ||
      referencePanels?.measured !== candidatePanels?.measured ||
      referencePanels?.total !== candidatePanels?.total)) throw new Error();
  for (const [panels, summary] of [[referencePanels, file.before], [candidatePanels, file.after]] as const) {
    if (!panels) continue;
    // Панель без корректного UID остаётся в дереве, но может отсутствовать в сводке.
    if ((!file.issues || summary.issues === 0) && panels.total !== summary.panels) throw new Error();
    if (summary.panels !== undefined && (panels.measured > summary.panels || panels.total < summary.panels)) throw new Error();
  }
}

export function localReport(raw: string, current: Decision): Report {
  // При повторе поля JSON.parse оставит последнюю запись. Сверяем число ключей до и после разбора.
  let keyCount = 0;
  const report: unknown = JSON.parse(raw, (key, value: unknown) => {
    if ((key === 'releaseAllowed' || key === 'physicalDrillingVerified' || key === 'connectionsVerified') &&
        value !== false) throw new Error();
    if (value && typeof value === 'object' && !Array.isArray(value)) keyCount += Object.keys(value).length;
    return value;
  });
  checkBinding(report, current);
  const keys = raw.match(/"(?:\\.|[^"\\])*"\s*:?/gu)?.filter(token => token.endsWith(':'));
  const { status, candidateSha256 } = report;
  if (keys?.length !== keyCount || report.releaseAllowed !== false || !isHash(candidateSha256) ||
      (status !== 'matched' && status !== 'different' && status !== 'incomplete')) throw new Error();
  const { file, native } = report;
  if (report.physicalDrillingVerified !== false || report.connectionsVerified !== false) throw new Error();
  checkLayer(file, status === 'matched');
  if (native !== undefined) checkLayer(native, status === 'matched');
  const differences = file.differences + (native?.differences ?? 0);
  const issues = file.issues + (native?.issues ?? 0);
  const dimensions = checkedSizes(report.dimensions, current);
  checkSizeConsistency(dimensions, file, current.referenceSha256 === candidateSha256);
  if (!count(differences) || !count(issues) ||
      (status === 'different') !== (differences > 0 || dimensions.status === 'different')) throw new Error();
  if (status === 'matched') {
    // Без панелей и определений отверстий compare всегда сообщает о неполной сверке.
    const { objects, panels, holes, holeOwners } = file.after;
    if (dimensions.status !== 'matched' || !native || issues || !objects || !panels || !holes || !holeOwners ||
        panels > objects || holeOwners > holes || holeOwners > objects ||
        (current.material && current.referenceSha256 === candidateSha256) ||
        fields.some(key => file.before[key] !== file.after[key] || file.before[key] !== native.before[key] ||
          file.after[key] !== native.after[key])) throw new Error();
  }
  return { status, candidateSha256, panels: file.after.panels, holes: file.after.holes, differences, issues,
    dimensions, hasNative: !!native };
}
