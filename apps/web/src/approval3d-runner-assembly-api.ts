import { ApiError } from './api';
import type { PhotoModel } from './approval3d-api';
import { checkedProductionFile, postProduction, readProductionReport,
  type ProductionConsent, type ProductionPreview } from './approval3d-production-api';
import type { RunnerChoice } from './approval3d-runner-api';

export type RunnerPose = 'closed' | 'open';
export type RunnerAssembly = Awaited<ReturnType<typeof prepareRunnerAssembly>>;

function invalid() {
  return new ApiError(409, 'Данные проверки направляющих не совпадают. Повторите расчёт и подбор для этой редакции.');
}

function selection(project: PhotoModel, production: ProductionPreview, choice: RunnerChoice, consent: ProductionConsent) {
  const base = production.confirmation(project, consent);
  const option = choice.preview.selected(project, choice.article);
  const { maker, article, nominalMm, box, physicalDepthMm } = option;
  const { drawers, drawerDirection, unclassified, counts } = production.report;
  const slides = project.revision.scene.motions.filter(m => m.kind === 'slide');
  if (option.status !== 'fits' || drawerDirection !== 'front' || unclassified || drawers !== option.measured ||
      box.travelMm > box.depthMm || box.depthMm >= nominalMm || nominalMm >= physicalDepthMm ||
      new Set(slides.map(m => m.id)).size !== drawers ||
      slides.some(({ id, delta: [x, y, z] }) => !id || x !== 0 || y !== 0 || z !== box.travelMm)) throw invalid();
  const sample = { maker, article, nominalMm };
  const expected = {
    version: 1, kind: 'drawer-runner-check', projectId: project.id, revisionId: project.revision.id,
    number: project.revision.number, releaseAllowed: false, physicalDrillingVerified: false, singleClickMotion: false,
    ...sample, boxDepthMm: box.depthMm, travelMm: box.travelMm, drawers,
    // В проверяемом профиле на каждой стороне девять тел и три оси крепления.
    meshes: drawers * 2 * 9, runnerAxes: drawers * 2 * 3, carcassAxes: counts.holes,
    basePlanSha256: base.planSha256, baseSha256: base.candidateSha256,
  } as const;
  return { command: { version: 1, base, ...sample } as const, expected };
}

type Expected = ReturnType<typeof selection>['expected'];
type Report = Expected & {
  middleMm: number; clipOffsetZMm: number; planSha256: string; closedSha256: string; openSha256: string;
};

function matches(value: unknown, expected: Expected): value is Report {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const report = value as Report;
  const { middleMm, clipOffsetZMm, planSha256, closedSha256, openSha256, ...fixed } = report;
  if (Object.keys(fixed).length !== Object.keys(expected).length ||
      !Object.entries(expected).every(([key, v]) => fixed[key as keyof Expected] === v)) return false;
  const hashes = [expected.basePlanSha256, expected.baseSha256, planSha256, closedSha256, openSha256];
  return hashes.every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/u.test(hash)) &&
    new Set(hashes).size === hashes.length && Number.isFinite(middleMm) && middleMm >= 0.1 &&
    expected.travelMm - middleMm >= 0.1 && Number.isFinite(clipOffsetZMm) && clipOffsetZMm >= 0.1 && clipOffsetZMm <= 10;
}

export async function prepareRunnerAssembly(project: PhotoModel, production: ProductionPreview, choice: RunnerChoice,
  consent: ProductionConsent, signal: AbortSignal) {
  const current = () => selection(project, production, choice, consent);
  const { command, expected } = current();
  const { value, path, snapshot } = await readProductionReport(project, 'runners/preview', signal, command);
  if (!matches(value, expected) || !matches(value, current().expected)) throw invalid();
  const report = value;

  async function download(pose: RunnerPose, trialConfirmed: boolean, signal: AbortSignal) {
    function check() {
      signal.throwIfAborted();
      if (trialConfirmed !== true || (pose !== 'closed' && pose !== 'open') ||
          JSON.stringify(report) !== snapshot || !matches(report, current().expected)) throw invalid();
    }
    check();
    if (!crypto.subtle) throw new ApiError(400, 'Для проверки файла откройте сайт через HTTPS.');
    const { planSha256, clipOffsetZMm, revisionId, number } = report;
    const candidateSha256 = pose === 'closed' ? report.closedSha256 : report.openSha256;
    const request = { ...command, pose, planSha256, candidateSha256, clipOffsetZMm, trialConfirmed };
    const response = await postProduction(path + 'runners/copy.b3d', request, signal);
    const file = await checkedProductionFile(response, { planSha256, candidateSha256, revisionId, revisionNumber: number }, pose);
    check();
    return file;
  }

  return { report, download };
}
