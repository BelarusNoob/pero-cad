import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { canonicalHash } from '@bazis/contracts';
import { inspect, overallSize, type ApprovalScene } from '../../../../scripts/approval3d/geometry.mjs';
import {
  isProductionConfirmation, isProductionReport, productionOpening, productionOpeningIssue,
  type ProductionConfirmation, type ProductionReport,
} from '../../../../scripts/approval3d/production.js';
import { exportApprovalAssembly, previewApprovalAssembly, type AssemblyRevision } from './approval3d-assembly.js';
import { sketchContacts } from './approval3d-assembly-plan-geometry.js';
import { assembleCarcass } from './approval3d-carcass.js';
import { parseEngineering, prepareDecision, type EngineeringDecision } from './approval3d-engineering-input.js';
import type { ProductionKitProvider } from './approval3d-production-catalog.js';
import { assemblyIssue, describeSample, outstanding } from './approval3d-production-report.js';
import { assertRequirements, parseRequirements } from './approval3d-requirements.js';
import { prepareApprovalSketch } from './approval3d-sketch.js';
import { checkDeskSupport } from './approval3d-support-model.js';
import { WebError, type WebRuntime } from './types.js';

export { isProductionConfirmation, isProductionReport, type ProductionConfirmation, type ProductionReport };

export type ProductionContext = {
  owner: string;
  projectId: string;
  revisionId: string;
  number: number;
  revision: Omit<AssemblyRevision, 'localRevisionSha256'> & { scene: ApprovalScene; number?: number };
  decision: (EngineeringDecision & { id: string; number: number; revisionId: string; createdAt?: Date }) | null;
};

type Result = { report: ProductionReport; bytes?: Buffer };
const stale = 'Изменились условия проверки. Заново подготовьте редакцию и сверьте параметры и образец.';
const decisionIssue = 'Сверьте последнее решение в БАЗИСе и подтвердите его для этой редакции.';
const axes = ['width', 'height', 'depth'] as const;

// Хеш и порядок записей проверяет хранилище. Здесь повторно сверяем состав и измерения решения.
function decisionError({ decision, revision, revisionId, number }: ProductionContext) {
  if ((revision.number !== undefined && revision.number !== number) ||
      (revision.revisionId !== undefined && revision.revisionId !== revisionId) ||
      (revision.decisionId !== undefined && revision.decisionId !== decision?.id)) return stale;
  if (decision === null)
    return revision.requestHash !== undefined || revision.revisionId !== undefined ? stale : undefined;
  if (!decision.confirmed || decision.revisionId !== revisionId || !Number.isSafeInteger(decision.number) ||
      decision.number < 1) return decisionIssue;
  if (decision.mode === 'reference' && decision.material)
    return 'В решении указана замена материала. Проверьте её в БАЗИСе и согласуйте материал в самой модели.';
  const { id, number: sequence, createdAt, revisionId: selected, questions, ...fields } = decision;
  const input = parseEngineering(JSON.stringify({ ...fields, expectedDecisionId: null }));
  if (!isDeepStrictEqual(prepareDecision(input, revision.scene), { ...fields, questions })) return decisionIssue;
}

function measured(context: ProductionContext): Extract<ProductionReport, { status: 'blocked' }> {
  const { revision, revisionId, decision, projectId, number } = context;
  const { scene } = revision;
  const [width, height, depth] = overallSize(scene);
  return {
    version: 1, kind: 'production-check', status: 'blocked', projectId, revisionId, revisionNumber: number,
    decisionId: decision?.id ?? null, dimensions: { width, height, depth }, dimensionsProposed: true,
    drawers: 0, doors: 0, parts: scene.parts.length,
    releaseAllowed: false, connectionsVerified: false, physicalDrillingVerified: false,
    counts: { pairs: 0, mounts: 0, holes: 0 }, blocking: [], outstanding: [],
  };
}

export async function prepareProduction(input: ProductionContext, provider: ProductionKitProvider | undefined,
    exportB3d: WebRuntime['exportB3d'], confirmation?: ProductionConfirmation): Promise<Result> {
  const context = structuredClone(input);
  const { owner, revision, revisionId, decision } = context;
  const report = measured(context);
  const blocked = (why: string): Result => {
    if (!report.carcassThicknessMm)
      Object.assign(report, productionOpening(revision.scene.motions, revision.scene.motions.length));
    report.blocking = [why];
    report.outstanding = outstanding(report);
    if (!isProductionReport(report)) throw new WebError(422, 'Проверьте состав и размеры сохранённой редакции.');
    return { report };
  };
  if (confirmation !== undefined && !isProductionConfirmation(confirmation)) return blocked(stale);
  const consent = confirmation && { ...confirmation };
  let failure = 'Уточните замеры, состав и открывание в параметрах сохранённой редакции.';
  try {
    const requirements = parseRequirements(revision.requirements);
    if (axes.some(axis => Math.abs((requirements?.[axis] ?? report.dimensions[axis]) - report.dimensions[axis]) > 1e-8))
      return blocked(failure);
    failure = 'Проверьте одинаковую толщину всех плит корпуса и её соответствие параметрам и модели.';
    const carcass = assembleCarcass(revision, requirements?.carcassThicknessMm);
    if (!carcass) {
      if (!inspect(revision.scene).ok)
        return blocked('Проверьте пересечения деталей и свободный ход при открывании.');
      return blocked(failure);
    }
    const { thicknessMm } = carcass;
    Object.assign(report, productionOpening(revision.scene.motions, carcass.freeMotionCount));
    report.carcassThicknessMm = thicknessMm;
    report.dimensionsProposed = !requirements?.carcassThicknessMm || axes.some(axis => !requirements[axis]);
    report.outstanding = outstanding(report);
    const mismatch = productionOpeningIssue(report, requirements);
    if (mismatch) return blocked(mismatch);
    // В эскизе все линейные движения считаются ящиками. Для смешанных сцен
    // эти три требования уже сверены по ролям. В отпечатке остаются все поля редакции.
    const { drawers, doors, drawerDirection, ...remaining } = requirements ?? {};
    const sketchRequirements = report.unclassified ? remaining : requirements;
    failure = 'Уточните замеры и разбивку в параметрах сохранённой редакции.';
    assertRequirements(revision.scene, sketchRequirements);
    failure = decisionIssue;
    const issue = decisionError(context);
    if (issue) return blocked(issue);
    if (productionOpeningIssue(report, decision?.measurements))
      return blocked('Число ящиков, створок или направление выдвижения в подтверждённом решении расходится с конструкцией. Измените решение в разделе «БАЗИС».');
    if (decision && report.dimensionsProposed) {
      const labels = { width: 'ширину', height: 'высоту', depth: 'глубину с ручками', carcassThicknessMm: 'толщину корпуса' };
      const missing = [...axes, 'carcassThicknessMm' as const].filter(key => !requirements?.[key]);
      return blocked('В «Параметрах» подтвердите ' + missing.map(key => labels[key]).join(', ') + ' и отправьте правку.');
    }
    failure = 'Уточните конструкцию и подтвердите опирание столешницы в параметрах редакции.';
    const support = checkDeskSupport(revision, requirements?.deskSupport, true);
    if (support?.kind === 'wall') return blocked('Проверьте узел крепления столешницы к стене. Пока доступен эскиз.');
    if (support && (support.status !== 'confirmed' || !requirements?.deskSupport?.side)) return blocked(failure);
    if (support) report.outstanding.push('Проверьте прочность опор и крепление столешницы.');
    failure = 'Библиотека крепежа недоступна. Обратитесь к администратору.';
    if (!provider?.allowed(owner)) return blocked(failure);
    const selected = await provider.read(owner, thicknessMm);
    if (!selected) return blocked('Нет образца для корпуса толщиной ' + thicknessMm + ' мм. Уточните комплект крепежа.');
    const { reference: original, ...fields } = selected;
    const record = structuredClone(fields);
    const kit = { ...record, reference: Buffer.from(original) };
    const { reference, referenceSha256, indexSha256, sample, offsets, envelope } = kit;
    failure = 'Сверьте образец крепежа и его толщину в библиотеке.';
    if (kit.thicknessMm !== thicknessMm || !/^[a-f0-9]{64}$/u.test(indexSha256) ||
        createHash('sha256').update(reference).digest('hex') !== referenceSha256 || !(offsets.endMm > 0)) return blocked(failure);
    if (consent && consent.kitId !== kit.id) return blocked(stale);

    // Замеры дополняют только запрос. Сохранённые значения и предыдущее решение остаются неизменными.
    const source: AssemblyRevision = {
      spec: revision.spec, scene: revision.scene, recipe: revision.recipe,
      requirements: { ...report.dimensions, carcassThicknessMm: thicknessMm, ...sketchRequirements },
      ...(decision ? { revisionId, decisionId: decision.id, requestHash: revision.requestHash }
        : { localRevisionSha256: canonicalHash(context) }),
    };
    failure = 'Эскиз B3D не прошёл проверку. Сверьте габариты с ручками, состав деталей и открывание.';
    const { sketch, staticBytes } = await prepareApprovalSketch(source, exportB3d);
    if (sketch.report.parts !== report.parts || sketch.report.motions !== revision.scene.motions.length ||
        sketch.report.carcass?.thicknessMm !== thicknessMm ||
        axes.some(key => Math.abs(report.dimensions[key] - sketch.report.dimensions[key]) > 1e-8)) return blocked(failure);
    report.dimensions = sketch.report.dimensions;

    failure = 'Сверьте контакт обеих боковин с дном и крышкой каждого корпуса.';
    const { choices } = sketchContacts(sketch);
    const targets = choices.map(({ pair: { cabinetId, faceId, edgeId } }) => ({ cabinetId, faceId, edgeId }));
    const pairs = targets.length, mounts = pairs * 2;
    if (!pairs || pairs !== carcass.cabinetCount * 4) return blocked(failure);
    if (mounts > 512) return blocked('Для всех стыков требуется больше 512 установок. Проверьте корпуса раздельно.');
    const query = { version: 1, referenceSha256, sketchSha256: sketch.report.sha256, sample, offsets, targets,
      ...(envelope && { envelope }), ...(decision && { revisionId, decisionId: decision.id }) };

    // Каждый проход снова проверяет исходный файл Rust и сверяет хеш эскиза после записи движений.
    const sameSketch = async () => Buffer.from(staticBytes);
    failure = 'Сверьте образец крепежа, свободное место под головку и положение точек на каждом стыке.';
    const preview = await previewApprovalAssembly(source, reference, query, sameSketch);
    const description = describeSample(kit, preview);
    if (description) report.kit = description;
    const { joints, candidateSha256, planSha256: assemblyPlan } = preview;
    if (!description || preview.status !== 'review' || !assemblyPlan || !candidateSha256 || preview.issues.length ||
        preview.pairs.length !== pairs || preview.placements.length !== mounts || joints?.status !== 'matched' ||
        joints.checked !== mounts || joints.expected !== mounts || joints.candidateSha256 !== candidateSha256)
      return blocked(assemblyIssue(preview.issues));
    // Сохраняем только проверенный цвет. Название материала в эскизе может быть произвольным.
    const colors = (key: 'faceMaterial' | 'edgeMaterial') =>
      Array.from(new Set(preview.pairs.map(pair => pair[key].slice(-7))));
    const materials = { face: colors('faceMaterial'), edge: colors('edgeMaterial') };
    const counts = { pairs, mounts, holes: mounts * 2, otherContacts: joints.uncheckedContacts.length };
    const planSha256 = canonicalHash({ version: 1, context, record, query, assemblyPlan, candidateSha256, counts, description });
    const review: ProductionReport = { ...report, status: 'review', carcassThicknessMm: thicknessMm,
      kit: description, materials, counts, planSha256, candidateSha256 };
    if (!isProductionReport(review)) return blocked(failure);
    if (!consent) return { report: review };
    if (consent.planSha256 !== planSha256 || consent.candidateSha256 !== candidateSha256) return blocked(stale);
    failure = stale;
    const output = await exportApprovalAssembly(source, reference, { ...query, planSha256: assemblyPlan,
      confirmed: consent.confirmed, materialConfirmed: consent.materialConfirmed }, sameSketch);
    if (output.report.planSha256 !== assemblyPlan || output.report.candidateSha256 !== candidateSha256 ||
        createHash('sha256').update(output.bytes).digest('hex') !== candidateSha256) return blocked(stale);
    return { report: review, bytes: output.bytes };
  } catch (error) {
    if (error instanceof WebError && error.statusCode === 503)
      throw new WebError(503, 'Экспортёр B3D временно недоступен. Повторите проверку позже.');
    return blocked(failure);
  }
}
