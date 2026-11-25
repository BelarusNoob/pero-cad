import { approximateDimension } from './dimension-certainty.js';
import { applyDimensionCorrections, readDimensionCorrections } from './dimension-review-edits.js';
import type { DimensionGroup, DimensionReviewDraft, DimensionValue } from './dimension-review-types.js';
import { explicitEnvelope } from './dimensions.js';
import type { FastSources } from './fast-sources.js';
import type { PhotoDimensionPerception } from './photo-dimension-perception.js';
import { proposePhotoEnvelope } from './photo-dimension-scale.js';
import { planWebTurn, type WebTurnInput } from './planner.js';
import { asksForInformation, notesText, userBrief, type SourceNote } from './reference-context.js';
import { mentionsPhotoReference, namedReferenceDimensions, requestsReferenceScale } from './reference-measurements.js';
import { compileScene } from './scene.js';
import { modelError, type Vec3, type WebSpec } from './spec.js';

const axes = ['width', 'height', 'depth'] as const;
const titles = { width: 'Ширина', height: 'Высота', depth: 'Глубина' } as const;
const comparable = (left: number, right: number) => Math.abs(left - right) <= .1;
const product = (groups: DimensionGroup[]) => groups.find(group => group.id === 'product');
const productsByAxis = (groups: DimensionGroup[]) => axes.map(axis => product(groups)?.dimensions.find(row => row.id === axis));
const valid = (n: number) => Number.isFinite(n) && n > 0 && n <= 12000;
const quote = 'Подготовил эскиз для согласования. Подходят ли эти размеры?';

type GeneralResult = { draft?: DimensionReviewDraft; text: string; local?: boolean };
export type ReadGeneralPhoto = (input: WebTurnInput) => Promise<{ observation: PhotoDimensionPerception; sources: FastSources }>;
type GeneralContext = { brief: string; notes: SourceNote[]; imageSizes: FastSources['sizes']; perception?: PhotoDimensionPerception };

function measure(spec: WebSpec): Vec3 {
  const { bounds } = compileScene(spec);
  return bounds.max.map((value, axis) => value - bounds.min[axis]) as Vec3;
}

function dimensionTargets(context: GeneralContext, subject: string): DimensionGroup[] {
  if (context.perception) return proposePhotoEnvelope(context.perception, context);
  const explicit = explicitEnvelope(context.brief);
  return [{ id: 'product', label: subject, dimensions: axes.flatMap(id => explicit[id] !== undefined ? [{ id, label: titles[id], valueMm: explicit[id],
    source: approximateDimension(context.brief, id) ? 'estimated' : 'user', basis: 'Размер указан в задании.' }] : []) }];
}

function compareGeometry(actual: Vec3, targets: Array<DimensionValue | undefined>) {
  return targets.flatMap((row, index) => row && !comparable(row.valueMm, actual[index]) ? [`${row.label.toLowerCase()} ${row.valueMm} мм → ${Number(actual[index].toFixed(1))} мм`] : []);
}

async function calculateDraft(input: WebTurnInput, context: GeneralContext, targets: DimensionGroup[], keepAll = false): Promise<GeneralResult> {
  const selected = productsByAxis(targets).map(row => row && (keepAll || row.source !== 'assumed') ? row : undefined);
  const confirmedAnchors = new Set(targets.find(group => group.id === 'scale-reference')?.dimensions.filter(row => row.source === 'user').map(row => row.id));
  const locked = selected.filter((row): row is DimensionValue => !!row && (keepAll || row.source === 'user' || row.source === 'measured' ||
    !!row.scale && confirmedAnchors.has(row.scale.anchorId)));
  const hints = selected.filter((row): row is DimensionValue => !!row && !locked.includes(row));
  const specify = (rows: DimensionValue[]) => rows.map(row => row.label + ' изделия ' + row.valueMm + ' мм.').join(' ');
  const observed = context.perception && { subject: context.perception.subject, overview: context.perception.overview,
    anchors: context.perception.anchors, observations: context.perception.observations };
  input.onActivity?.({ stage: 'planning', title: 'Подготавливаю черновую CAD-конструкцию для согласования размеров' });
  // Keep all sources already authorized for this review together in the generic planner's one reference batch.
  const images = input.current ? input.images.map((image, index) => ({ ...image, source: 'current' as const,
    sourceTurnId: undefined, sourceTurnOffset: 0, sourceImageNumber: index + 1 })) : input.images;
  const plan = await planWebTurn({ ...input, dimensionReview: undefined, resume: false,
    images, text: [input.current ? 'Измени габариты черновой CAD-конструкции для согласования. Сохрани остальные детали и отделку.' :
      'Подготовь черновую CAD-конструкцию для согласования. Сохрани форму, конфигурацию и отделку изделия.', context.brief,
      observed && 'Наблюдения исходного вида (пиксели, роли и наблюдаемые ориентиры): ' + JSON.stringify(observed),
      context.notes.length && notesText(context.notes), locked.length && specify(locked),
      hints.length && 'Оценки видимых габаритов для эскиза: ' + specify(hints),
      'Если остальные габариты неизвестны, предложи допустимые размеры для эскиза и верни полную CAD-спецификацию для согласования.',
    ].filter(Boolean).join('\n') });
  if (plan.kind !== 'propose') return { text: plan.text };
  const extents = measure(plan.spec);
  if (!extents.every(valid)) return { text: 'Габариты эскиза вышли за пределы допустимых размеров. Укажите наружный размер изделия или приложите размерный вид.' };
  const differences = compareGeometry(extents, selected.map(row => row && locked.includes(row) ? row : undefined));
  if (differences.length) return { text: 'Габариты эскиза расходятся с заданными: ' + differences.join(', ') + '. Укажите допустимое изменение либо приложите размерный вид.' };
  const label = product(targets)?.label || plan.spec.name;
  const dimensions = axes.map((id, index): DimensionValue => {
    const row = selected[index];
    return row && comparable(row.valueMm, extents[index]) ? row : {
      id, label: titles[id], valueMm: Number(extents[index].toFixed(3)), source: 'assumed',
      basis: 'Размер рассчитанного CAD-эскиза. Обмер этого габарита не подтверждён.',
    };
  });
  return { draft: { groups: [{ id: 'product', label, dimensions }, ...targets.filter(group => group.id !== 'product')],
    snapshot: { kind: 'general', spec: plan.spec, extents, ...context } }, text: quote };
}

export async function prepareGeneralDimensionReview(input: WebTurnInput, sources: FastSources, perception?: PhotoDimensionPerception): Promise<GeneralResult> {
  const context = { brief: userBrief(input), notes: sources.notes, imageSizes: sources.sizes, perception };
  return calculateDraft(input, context, dimensionTargets(context, perception?.subject ?? 'Габариты изделия'));
}

export function generalReviewIsLocal(text: string, groups: DimensionGroup[]) {
  if (requestsReferenceScale(text)) return false;
  const changes = readDimensionCorrections(text, groups);
  if (!changes) return false;
  try {
    const next = productsByAxis(applyDimensionCorrections(groups, changes));
    const previous = productsByAxis(groups);
    return next.every((row, i) => row && comparable(row.valueMm, previous[i]?.valueMm ?? NaN));
  } catch { return false; }
}

async function refreshedScale(input: WebTurnInput, context: GeneralContext, groups: DimensionGroup[], readPhoto?: ReadGeneralPhoto) {
  if (!requestsReferenceScale(input.text)) return;
  const labels = (context.perception?.anchors ?? []).map(anchor => anchor.label ?? (anchor.kind === 'door' ? 'дверь' : undefined));
  const present = labels.some(label => label && (mentionsPhotoReference(input.text, label) || Object.keys(namedReferenceDimensions(input.text, label)).length));
  if ((!present || input.images.some(image => image.source !== 'project')) && input.images.length && readPhoto) {
    const fresh = await readPhoto({ ...input, text: context.brief });
    context.perception = fresh.observation;
    context.notes = fresh.sources.notes;
    context.imageSizes = fresh.sources.sizes;
  }
  if (!context.perception?.overview) return;
  const observed = dimensionTargets(context, context.perception.subject);
  const references = observed.find(group => group.id === 'scale-reference')?.dimensions ?? [];
  if (!references.some(ref => ref.source === 'user' || product(observed)?.dimensions.some(row => row.scale?.anchorId === ref.id))) return;
  const fixed = (product(groups)?.dimensions ?? []).filter(row => row.source === 'user' || row.source === 'measured')
    .map(({ id, valueMm, source, basis }) => ({ id, valueMm, source, basis }));
  const locked = applyDimensionCorrections(observed, fixed);
  const nextProduct = product(locked);
  if (nextProduct) nextProduct.dimensions = nextProduct.dimensions.map(row =>
    row.source === 'assumed' ? product(groups)?.dimensions.find(previous => previous.id === row.id) ?? row : row);
  return locked;
}

export async function reviseGeneralDimensionReview(input: WebTurnInput, draft: DimensionReviewDraft, readPhoto?: ReadGeneralPhoto): Promise<GeneralResult> {
  const s = draft.snapshot;
  if (s.kind !== 'general') throw modelError('MODEL_INVALID', 'Габариты не относятся к этому эскизу.');
  if (asksForInformation(input.text) && !input.images.some(image => image.source !== 'project'))
    return { text: 'В карточке указаны размеры рассчитанного эскиза и основание каждого значения. Чтобы изменить габарит, назовите ось и размер в миллиметрах.', local: true };
  const scaleRequest = requestsReferenceScale(input.text);
  const changes = scaleRequest ? undefined : readDimensionCorrections(input.text, draft.groups);
  const newImages = input.images.some(image => image.source !== 'project');
  const brief = s.brief + '\n' + input.text;
  if (changes && !newImages && generalReviewIsLocal(input.text, draft.groups))
    return { draft: { groups: applyDimensionCorrections(draft.groups, changes), snapshot: { ...s, brief } }, text: quote, local: true };
  const context: GeneralContext = { brief, notes: s.notes, imageSizes: s.imageSizes, perception: s.perception };
  const scaled = await refreshedScale(input, context, draft.groups, readPhoto);
  if (!changes && !scaled && scaleRequest && !newImages)
    return { text: 'Указанный ориентир нельзя связать с габаритом по этому виду. Укажите размер самого изделия или приложите вид, где изделие и ориентир видны целиком.' };
  if (scaled && !newImages && !compareGeometry(s.extents, productsByAxis(scaled)).length)
    return { draft: { groups: scaled, snapshot: { ...s, ...context } }, text: 'Размер ориентира учтён. Габариты эскиза указаны в карточке.', local: false };
  const targets = changes ? applyDimensionCorrections(draft.groups, changes) : scaled ?? draft.groups;
  return calculateDraft({ ...input, current: s.spec, history: [] }, context, targets, true);
}

export function buildReviewedGeneral(draft: DimensionReviewDraft) {
  const s = draft.snapshot;
  if (s.kind !== 'general') throw modelError('MODEL_INVALID', 'Для построения нужен согласованный эскиз.');
  const extents = measure(s.spec);
  const rows = productsByAxis(draft.groups);
  if (rows.some(row => !row || !valid(row.valueMm)) || extents.some((value, index) => !comparable(value, s.extents[index])) || compareGeometry(extents, rows).length)
    throw modelError('MODEL_INVALID', 'Размеры в карточке должны совпадать с геометрией эскиза. Уточните изменяемый размер.');
  return { spec: s.spec, text: 'Габариты эскиза — ' + extents.map(value => Number(value.toFixed(3))).join(' × ') + ' мм.' };
}
