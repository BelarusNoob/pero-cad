import {
  isProductionReport, productionOpening, productionOpeningIssue, type ProductionReport, type ProductionConfirmation,
} from '../../../scripts/approval3d/production';
import { ApiError, json } from './api';
import type { PhotoModel } from './approval3d-api';
import { referenceHash } from './approval3d-engineering-files';
import { boundedBody } from './approval3d-sketch';
import { supportWarning } from './approval3d-support';

type Context = { id: string; revision: Pick<PhotoModel['revision'], 'id' | 'number' | 'actual' | 'scene' | 'requirements' |
  'deskSupport' | 'deskSupportBlocked' | 'carcass' | 'cabinetCount' | 'freeMotionCount'> };
export type ProductionConsent = { dimensions: boolean; sample: boolean; material: boolean; opening: boolean };
export type ProductionPreview = Awaited<ReturnType<typeof prepareProduction>>;

export function canDownloadProduction(report: ProductionReport, consent: ProductionConsent) {
  return report.status === 'review' && consent.dimensions === true && consent.sample === true && consent.material === true &&
    (!report.doors && !report.drawers && !report.unclassified || consent.opening === true);
}

function stale() {
  return new ApiError(409, 'Данные проверки не совпадают с редакцией. Выполните расчёт заново.');
}

function matches({ id, revision }: Context, report: ProductionReport) {
  const { actual, scene, requirements, carcass, cabinetCount } = revision;
  const { dimensions, drawers, doors, drawerDirection, carcassThicknessMm, unclassified } = report;
  const free = carcassThicknessMm === undefined ? scene.motions.length : revision.freeMotionCount ?? 0;
  if (!Number.isSafeInteger(free) || free < 0 || free > scene.motions.length) return false;
  const expected = productionOpening(scene.motions, free);
  const slides = drawers + (unclassified?.slides ?? 0), hinges = doors + (unclassified?.hinges ?? 0);
  const axes = ['width', 'height', 'depth'] as const;
  if (report.projectId !== id || report.revisionId !== revision.id || report.revisionNumber !== revision.number ||
      !actual || report.parts !== scene.parts.length || hinges !== actual.doors || slides !== actual.drawers ||
      unclassified?.slides !== expected.unclassified?.slides || unclassified?.hinges !== expected.unclassified?.hinges ||
      drawers !== expected.drawers || doors !== expected.doors || drawerDirection !== expected.drawerDirection ||
      (!unclassified?.slides && drawerDirection !== actual.drawerDirection) ||
      scene.motions.filter(m => m.kind === 'hinge').length !== hinges ||
      scene.motions.filter(m => m.kind === 'slide').length !== slides || slides + hinges !== scene.motions.length ||
      !axes.every(key => Math.abs(actual[key] - dimensions[key]) <= 1e-8) ||
      (carcassThicknessMm !== undefined && carcassThicknessMm !== carcass?.thicknessMm)) return false;
  if (report.status === 'blocked') return true;
  return !!carcass && cabinetCount !== undefined && Number.isSafeInteger(cabinetCount) &&
    report.counts.pairs === 4 * cabinetCount && report.counts.pairs <= carcass.panelCount && !supportWarning(revision) &&
    report.dimensionsProposed === (!requirements?.carcassThicknessMm || axes.some(key => !requirements[key])) &&
    (!requirements?.carcassThicknessMm || requirements.carcassThicknessMm === carcassThicknessMm) &&
    axes.every(key => requirements?.[key] === undefined || Math.abs(requirements[key] - actual[key]) <= 1e-8) &&
    !productionOpeningIssue(report, requirements);
}

export class ProductionTemporaryError extends ApiError {}

export function invalidatesProduction(reason: unknown) {
  return reason instanceof ApiError && !(reason instanceof ProductionTemporaryError) &&
    [403, 404, 409, 410, 422].includes(reason.status);
}

export async function postProduction(path: string, command: { version: 1 }, signal: AbortSignal) {
  signal.throwIfAborted();
  const response = await fetch(path, { ...json(command), mode: 'same-origin', cache: 'no-store', redirect: 'error', signal });
  signal.throwIfAborted();
  const { headers, status } = response;
  if (path.endsWith('/runners') && (status === 403 || status === 422))
    throw new ApiError(status, status === 403 ? 'Нет доступа к подбору направляющих.' :
      'Для этой редакции подбор недоступен. Проверьте параметры ящиков и доступность образцов.');
  if (status === 409 && headers.get('X-Pero-Production-Busy') === '1')
    throw new ProductionTemporaryError(status, 'Уже идёт сборка B3D. Повторите попытку чуть позже.');
  if (status === 429 || status >= 500)
    throw new ProductionTemporaryError(status, 'Сервис сборки временно недоступен. Повторите попытку.');
  if ([401, 403, 404, 410].includes(status)) throw new ApiError(status, 'Нет доступа к этой редакции.');
  if (status === 422 && path.includes('/runners/'))
    throw new ApiError(status, 'Не удалось собрать все ящики с этим образцом. Проверьте замеры и повторите подбор.');
  if (status === 422) throw new ApiError(status, 'Проверьте параметры и решение в разделе «БАЗИС».');
  if (status !== 200 || response.redirected || headers.has('X-Pero-Production-Busy') ||
      !headers.get('Cache-Control')?.split(',').some(v => v.trim().toLowerCase() === 'no-store')) throw stale();
  return response;
}

export async function checkedProductionFile(response: Response, report: {
  revisionNumber: number; revisionId: string; planSha256: string; candidateSha256: string;
}, pose?: 'closed' | 'open') {
  const { revisionNumber, revisionId, planSha256, candidateSha256 } = report;
  const { headers } = response;
  const name = pose ? `ПРОВЕРКА-с-направляющими-ящики-${pose === 'closed' ? 'закрыты' : 'выдвинуты'}-редакция-${revisionNumber}.b3d`
    : `ПРОВЕРКА-с-крепежом-редакция-${revisionNumber}.b3d`;
  const prefix = pose ? 'RUNNER-CHECK-' + pose : 'PRODUCTION-CHECK';
  const disposition = `attachment; filename="${prefix}-rev-${revisionNumber}.b3d"; filename*=UTF-8''${encodeURIComponent(name)}`;
  if (pose && (!headers.has('Content-Length') || (headers.get('Content-Encoding') ?? 'identity') !== 'identity')) throw stale();
  if (headers.get('Content-Type') !== 'application/octet-stream' || headers.get('Content-Disposition') !== disposition ||
      headers.get('X-Pero-Production-Kind') !== (pose ? 'drawer-runner-check' : 'production-check') ||
      headers.get('X-Pero-Runner-Pose') !== (pose ?? null) || headers.get('X-Pero-Production-Revision') !== revisionId ||
      headers.get('X-Pero-Production-Sha256') !== candidateSha256 || headers.get('X-Pero-Production-Plan') !== planSha256 ||
      headers.get('X-Pero-Production-Release') !== 'blocked') throw stale();
  const chunks = await boundedBody(response, 32 * 1024 ** 2, stale(), new ApiError(413, 'Сборка превышает 32 МиБ.'));
  const file = new File(chunks, name, { type: 'application/octet-stream' });
  if (await referenceHash(file).catch(() => null) !== candidateSha256)
    throw new ApiError(422, 'Формат или SHA-256 сборки не прошёл проверку. Выполните расчёт заново.');
  return file;
}

export async function readProductionReport(project: Context, action: 'prepare' | 'runners' | 'runners/preview',
  signal: AbortSignal, command: { version: 1 } = { version: 1 }) {
  const { id, revision } = project;
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
  if (!uuid.test(id) || !uuid.test(revision.id) || !Number.isSafeInteger(revision.number) || revision.number < 1)
    throw new ApiError(400, 'Выберите сохранённую редакцию.');
  const path = `/api/web/approval3d/projects/${id}/revisions/${revision.id}/production/`;
  const response = await postProduction(path + action, command, signal);
  const invalid = new ApiError(422, 'Не удалось проверить отчёт. Выполните расчёт заново.');
  if (!/^application\/json(?:;\s*charset=utf-8)?$/iu.test(response.headers.get('Content-Type') ?? '')) throw invalid;
  const chunks = await boundedBody(response, action === 'prepare' ? 64 * 1024 : 256 * 1024, invalid, invalid);
  let snapshot: string, value: unknown;
  try {
    snapshot = new TextDecoder('utf-8', { fatal: true }).decode(await new Blob(chunks).arrayBuffer());
    value = JSON.parse(snapshot);
    if (JSON.stringify(value) !== snapshot) throw invalid;
  } catch { throw invalid; }
  signal.throwIfAborted();
  return { path, snapshot, value };
}

export async function prepareProduction(project: Context, signal: AbortSignal) {
  const { path, snapshot, value } = await readProductionReport(project, 'prepare', signal);
  if (!isProductionReport(value)) throw new ApiError(422, 'Не удалось проверить отчёт. Выполните расчёт заново.');
  if (!matches(project, value)) throw stale();
  const report = value;

  function confirmation(current: Context, consent: ProductionConsent): ProductionConfirmation {
    if (report.status !== 'review' || JSON.stringify(report) !== snapshot || !matches(current, report) ||
        !canDownloadProduction(report, consent)) throw stale();
    return { version: 1, planSha256: report.planSha256, candidateSha256: report.candidateSha256,
      kitId: report.kit.id, confirmed: true, materialConfirmed: true };
  }

  async function download(consent: ProductionConsent, signal: AbortSignal) {
    signal.throwIfAborted();
    const command = confirmation(project, consent);
    if (!crypto.subtle) throw new ApiError(400, 'Для проверки файла откройте сайт через HTTPS.');
    const response = await postProduction(path + 'copy.b3d', command, signal);
    const file = await checkedProductionFile(response, { ...command, revisionId: report.revisionId, revisionNumber: report.revisionNumber });
    signal.throwIfAborted();
    confirmation(project, consent);
    return file;
  }
  return { report, download, confirmation };
}
