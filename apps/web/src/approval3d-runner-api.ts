import type { RunnerOption } from '../../api/src/web/approval3d-runner-types.js';
import { drawerBoxSchema } from '../../../scripts/approval3d/drawer-box.mjs';
import { ApiError } from './api';
import { makeTurn, type PhotoModel } from './approval3d-api';
import { changedBox } from './approval3d-drawer-box';
import { readProductionReport } from './approval3d-production-api';

export type RunnerReport = {
  version: 1; kind: 'drawer-runner-options'; projectId: string; revisionId: string; number: number;
  installed: false; releaseAllowed: false; count: number; items: RunnerOption[];
};
export type RunnerPreview = Awaited<ReturnType<typeof previewRunners>>;
export type RunnerChoice = { preview: RunnerPreview; article: string };

export function canPickRunners({ revision }: PhotoModel) {
  return revision.canEditDrawerBox === true && revision.scene.motions.some(motion => motion.kind === 'slide');
}

function only(value: unknown, fields: string[]) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => fields.includes(key));
}

function mm(value: number) {
  return Number.isFinite(value) && value > 0 && value <= 1_000_000;
}

function label(value: string) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value && !/\p{Cc}/u.test(value);
}

function matches(project: PhotoModel, value: unknown): value is RunnerReport {
  const { revision } = project;
  const report = value as RunnerReport;
  if (!only(report, ['version', 'kind', 'projectId', 'revisionId', 'number', 'installed', 'releaseAllowed', 'count', 'items']) ||
    report.version !== 1 || report.kind !== 'drawer-runner-options' || report.installed !== false || report.releaseAllowed !== false ||
    report.projectId !== project.id || report.revisionId !== revision.id || report.number !== revision.number ||
    !canPickRunners(project) || report.count !== revision.actual?.drawers ||
    report.count !== revision.scene.motions.filter(motion => motion.kind === 'slide').length ||
    !Array.isArray(report.items) || !report.items.length) return false;

  const saved = revision.requirements?.drawerBox;
  const articles = new Set<string>();
  const lengths = new Set<number>();
  return report.items.every(item => {
    if (!only(item, ['maker', 'article', 'nominalMm', 'physicalDepthMm', 'box', 'status', 'issues', 'measured', 'minimumGap'])) return false;
    const { maker, article, nominalMm, physicalDepthMm, box, status, issues, measured, minimumGap: gap } = item;
    if (!label(maker) || !label(article) || articles.has(article) || lengths.has(nominalMm) ||
      !mm(nominalMm) || !mm(physicalDepthMm) || box?.bottom !== 'insetRear' || box.heightMm !== saved?.heightMm ||
      !Number.isSafeInteger(measured) || measured < 0 || measured > report.count ||
      !Array.isArray(issues) || !issues.every(label)) return false;
    articles.add(article);
    lengths.add(nominalMm);
    if (gap !== undefined && (!only(gap, ['depthMm', 'widthMm', 'wallHeightMm']) ||
        !mm(gap.depthMm) || !mm(gap.widthMm) || !mm(gap.wallHeightMm))) return false;
    // У отказа сохранённая высота может быть меньше суммарной толщины и подъёма нового дна.
    if (status === 'blocked') return issues.length > 0 && drawerBoxSchema.safeParse({ ...box, heightMm: undefined }).success;
    if (issues.length || measured !== report.count || !drawerBoxSchema.safeParse(box).success) return false;
    return status === (changedBox(box, saved) ? 'change' : 'fits');
  });
}

export async function previewRunners(project: PhotoModel, signal: AbortSignal) {
  const invalid = new ApiError(422, 'Не удалось проверить подбор. Сверьте редакцию и повторите проверку.');
  if (!canPickRunners(project)) throw invalid;
  const { value, snapshot } = await readProductionReport(project, 'runners', signal);
  if (!matches(project, value)) throw invalid;
  const report = value;

  function selected(current: PhotoModel, article: string | undefined) {
    signal.throwIfAborted();
    if (!article || JSON.stringify(report) !== snapshot || !matches(current, report)) throw invalid;
    const option = report.items.find(item => item.article === article);
    if (!option) throw invalid;
    return option;
  }

  async function turn(current: PhotoModel, confirmedArticle: string | undefined, hasChanges: boolean) {
    const option = selected(current, confirmedArticle);
    if (hasChanges || option.status !== 'change') throw invalid;
    // Отправляем только локальную правку. Профиль ИИ наследуется от выбранной редакции на сервере.
    return makeTurn(current, '', [], undefined, current.revision.quick, { drawerBox: option.box });
  }
  return { report, turn, selected };
}
