import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { canonicalHash } from '@bazis/contracts';
import { z } from 'zod';
import { fileView } from '../../../../packages/web-model/src/approval-b3d-assembly-codec.js';
import { installRunnerAssembly } from '../../../../packages/web-model/src/approval-b3d-runner.js';
import type { ProductionKitProvider } from './approval3d-production-catalog.js';
import { isProductionConfirmation, prepareProduction, type ProductionConfirmation, type ProductionContext }
  from './approval3d-production.js';
import type { RunnerLibrary } from './approval3d-runner-catalog.js';
import { evaluateRunnerFit, measureRunnerFit } from './approval3d-runner-fit.js';
import { runnerItem, runnerTemplate, verify } from './approval3d-runner-manifest.js';
import { checkRunnerReference } from './approval3d-runner-reference.js';
import { WebError, type WebRuntime } from './types.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const preview = runnerItem.extend({
  version: z.literal(1), base: z.custom<ProductionConfirmation>(isProductionConfirmation),
}).strict();
const copy = preview.extend({
  pose: z.enum(['closed', 'open']), trialConfirmed: z.literal(true), clipOffsetZMm: z.number().finite().min(0.1).max(10),
  planSha256: digest, candidateSha256: digest,
}).strict();
type Command = z.infer<typeof preview> | z.infer<typeof copy>;
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
export const changed = () => new WebError(409, 'Данные проверки изменились. Повторите подготовку и выбор направляющих.');
const failed = () => new WebError(422, 'Не удалось проверить установку направляющих. Сверьте образец и все ящики.');

export function runnerCommand(body: string, download: boolean): Command {
  try {
    const data: unknown = JSON.parse(body, (_key, value: unknown, ctx?: { source?: string }) => {
      if (typeof value === 'number') verify(ctx?.source === String(value));
      return value;
    });
    // Разрешённые строки не содержат двоеточий. Каждый повтор поля добавляет разделитель.
    verify(body.split(':').length === JSON.stringify(data).split(':').length);
    return (download ? copy : preview).parse(data);
  } catch {
    throw new WebError(422, 'Проверьте выбранный образец и подтверждения задания.');
  }
}

// Выбор привязан к индексу целиком, в том числе к невыбранному образцу.
// При повторном чтении библиотека проверяет все файлы, их длины и контрольные суммы.
export function runnerFingerprint({ assembly, templates }: RunnerLibrary) {
  verify(assembly && digest.safeParse(assembly.indexSha256).success);
  const { indexSha256, index, manifest, samples } = assembly;
  verify(samples.length === manifest.references.length && templates.length === samples.length);
  for (const [i, ref] of manifest.references.entries()) {
    const template = runnerTemplate(index, manifest, ref);
    verify(templates.some(t => same(t, template)) && ref.bytes === samples[i].length && ref.sha256 === sha(samples[i]));
  }
  return canonicalHash({ indexSha256, index, manifest });
}

function selected(library: RunnerLibrary, command: Command, { revision }: ProductionContext) {
  const { maker, article, nominalMm } = command;
  const fingerprint = runnerFingerprint(library);
  const { index, manifest, samples } = library.assembly!;
  const i = manifest.references.findIndex(record => record.nominalMm === nominalMm);
  if (i < 0) throw changed();
  const ref = manifest.references[i], template = runnerTemplate(index, manifest, ref);
  if (template.maker !== maker || template.article !== article) throw changed();
  const { count, items: [fit] } = evaluateRunnerFit(revision, [template]);
  if (fit.status !== 'fits' || !count || fit.measured !== count) throw changed();
  // Проверяем именно сохранённую сцену, включая заданную сотрудником высоту стенок.
  const { issues, measurements } = measureRunnerFit(revision.scene, { ...template, box: fit.box });
  const clipOffsetZMm = manifest.application.clipAdjustmentZMm;
  verify(!issues.length && measurements.length === count && new Set(measurements.map(m => m.motionId)).size === count &&
    measurements.every(m => m.proposedClipOffsetZMm === clipOffsetZMm));
  if ('pose' in command && command.clipOffsetZMm !== clipOffsetZMm) throw changed();
  const sample = Buffer.from(fileView(samples[i]));
  checkRunnerReference(sample, manifest, ref);
  return { fingerprint, manifest, ref, sample, measurements, clipOffsetZMm };
}

export async function prepareRunnerAssembly(context: ProductionContext, kit: ProductionKitProvider,
    exportB3d: WebRuntime['exportB3d'], library: RunnerLibrary, command: Command) {
  try {
    const { fingerprint, manifest, ref, sample, measurements, clipOffsetZMm } = selected(library, command, context);
    const { version, maker, article, nominalMm, base } = command;
    const { report, bytes } = await prepareProduction(context, kit, exportB3d, base);
    if (!bytes || report.status !== 'review' || report.drawers !== measurements.length ||
        report.drawerDirection !== 'front' || report.unclassified || report.candidateSha256 !== sha(bytes)) throw changed();
    const { projectId, revisionId, number } = context;
    const { boxDepthMm, travelMm, middleMm } = ref;
    const envelope = report.kit.envelope;
    // Установщик перечитывает обе позы и сверяет физические привязки и исходные детали по байтам.
    const result = installRunnerAssembly({ base: bytes, scene: context.revision.scene, manifest, ref, sample,
      measurements, ...(envelope && { envelope }) });
    const { drawers, meshes, runnerAxes, carcassAxes } = result;
    verify(drawers === report.drawers && meshes === drawers * manifest.mapping.meshCount &&
      runnerAxes === drawers * manifest.mapping.mountAxes && carcassAxes === report.counts.holes);
    const closedSha256 = sha(fileView(result.closed)), openSha256 = sha(fileView(result.open));
    verify(closedSha256 !== openSha256 && ![closedSha256, openSha256].includes(base.candidateSha256));
    const summary = {
      version, kind: 'drawer-runner-check', projectId, revisionId, number,
      releaseAllowed: false, physicalDrillingVerified: false, singleClickMotion: false,
      maker, article, nominalMm, boxDepthMm, travelMm, middleMm, clipOffsetZMm, drawers, meshes, runnerAxes, carcassAxes,
      basePlanSha256: report.planSha256, baseSha256: report.candidateSha256, closedSha256, openSha256,
    } as const;
    const planSha256 = canonicalHash({ summary, context, base, fingerprint, measurements });
    const info = { ...summary, planSha256 };
    if (!('pose' in command)) return { fingerprint, info };
    if (command.planSha256 !== planSha256 || command.candidateSha256 !== info[`${command.pose}Sha256`]) throw changed();
    return { fingerprint, info, bytes: Buffer.from(fileView(result[command.pose])) };
  } catch (error) {
    if (error instanceof WebError && error.statusCode === 503)
      throw new WebError(503, 'Экспортёр B3D временно недоступен. Повторите проверку позже.');
    if (error instanceof WebError && error.statusCode === 409) throw changed();
    throw failed();
  }
}
