import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { compoundClarificationReference } from './clarification-reference.js';
import { explicitEnvelope, resolveCaseworkDepthDatum } from './dimensions.js';
import { refineFacadeLayout } from './fast-appearance.js';
import { reconcileInteriorBoards } from './interior-observations.js';
import { designNamedOpenShelf, needsOpenShelfReading, readOpenShelfStructure } from './open-shelving-vision.js';
import { flatCabinetElevation } from './flat-cabinet-elevation.js';
import { repairAppearanceOnOriginal } from './fast-appearance-repair.js';
import { applyPhotoAccessoryMembershipReview, photoAccessoryMembership } from './casework-accessory-membership.js';
import { applyFastCabinetEdit } from './fast-cabinet-edit.js';
import { applyCurrentEdit } from './current-edit.js';
import { editPhotoCasters } from './caster-photo-edit.js';
import { editCaseworkConstruction, requestsCaseworkConstruction } from './casework-construction-edit.js';
import { applyConstructionInstructions, bodyReturnSketchNote, bodyReturnUnknownNote, drawerTopSketchNote, readConstructionInstructions } from './construction-evidence.js';
import { photoMountingQuestion } from './fast-appearance-mount.js';
import { partlyConfirmedPocket, pocketDepthEstimatePrefix, unconfirmedPocket } from './fast-casework-niche-opening.js';
import { compileFastCasework, reconcilePhotoCaseworkLayout } from './fast-casework.js';
import { isMeasuredBoardConflict } from './fast-casework-verify.js';
import { reconcileNamedMirrorFacades, underSeatDrawerAssumptions } from './fast-casework-observation.js';
import { drawingFacadeInstructions, readDrawingFacadeEvidence, reconcileDrawingFacades, verifyDrawingFacades,
  type DrawingFacadeEvidence } from './fast-drawing-facades.js';
import { compactDrawingSources, perceiveDrawingCasework } from './fast-drawing-perception.js';
import { fastPerceptionImageSizes, fastPerceptionSchema, perceiveCasework, UnsupportedCaseworkError, type FastPerception, type FastPerceptionOptions } from './fast-perception.js';
import { checkpointKey, readTurnCheckpoint, saveTurnCheckpoint } from './validated-step-cache.js';
import { cleanCardLines, collectFastSources, type FastSources } from './fast-sources.js';
import { readTechnicalCard } from './reference-card.js';
import { DEFAULT_WEB_MODEL } from './model-catalog.js';
import { isProviderError, isProviderInputLimit } from './model-limit.js';
import { createStepContext, type StepContext } from './model-steps.js';
import { planWebTurn, type WebTurnInput, type WebTurnResult } from './planner.js';
import { asksForInformation, compoundPhotoScaleQuestion, compoundScaleReading, describesKitchen, notesText, resolveRetry, userBrief, type SourceNote } from './reference-context.js';
import { compileScene } from './scene.js';
import { builtCaseworkMessage } from './casework-chat.js';
import { decorativeFacadeRequested } from './casework-front-relief.js';
import { cabinetBodyLabel, readCaseworkMountDatum, requestsCabinetBodyOnly } from './casework-mount-datum.js';
import { readProfiledFrontDetails } from './casework-profile-perception.js';
import { readMeasuredProfiledCasework } from './casework-profile-measured.js';
import { readMeasuredCaseworkPhoto } from './measured-casework-photo-facts.js';
import { measuredHandleQuestion, prepareMeasuredHandleReview } from './measured-handle-review.js';
import { observeMeasuredPartition } from './measured-partition-observation.js';
import { completesProfiledDrawerRow, frontalProfileFields, hasOtherFrontFields, profiledCaseworkTargetQuestion, selectProfiledCaseworkTarget } from './casework-profile-target.js';
import { squareProfiledReturns } from './casework-corner-crease.js';
import { localizedConstructionDetails } from './construction-photos.js';
import { addObservedUnits, restorePhotographicUnits, reviewPhotographicUnitOwnership } from './casework-appearance-units.js';
import { readObliqueDrawerBank, selectsLowerDrawerBank, shouldReadDrawerBank } from './casework-drawer-bank.js';
import { calibrateCabinetPhoto } from './photo-cabinet-frame.js';
import { requestedProductDimensions } from './reference-measurements.js';
import { completeSourceNotes, referencesFitInline } from './source-delivery.js';
import { modelError, webSpecSchema } from './spec.js';
import { cadSchemaDiagnostic } from './cad-schema-diagnostic.js';
import { specifiedStorageInventory } from './storage-inventory.js';
import { storageOrder } from './storage-order.js';
import { requestsDimensionEstimate, completeOuterSize, allBlocksDimensioned, isSlatPartition, prepareCaseworkDimensions, buildReviewedCasework, reviewedCaseworkInput, caseworkObservationNotes, textCaseworkLayout, emptyDimensionSources } from './dimension-casework.js';
import { applyDimensionCorrections } from './dimension-review-edits.js';
import type { DimensionReviewDraft } from './dimension-review-types.js';
import { answerDimensionReview, dimensionQuestion } from './dimension-review.js';
import { reviewExistingComponent, isExistingComponentDimensionRequest } from './dimension-existing.js';
import { prepareGeneralDimensionReview } from './dimension-general.js';
import { prepareDimensionRecipe } from './dimension-recipe.js';
import { asCaseworkPhotoObservation, perceivePhotoDimensions, readPhotoDimensions, type PhotoDimensionPerception } from './photo-dimension-perception.js';
import { compactPhotoCaseworkBrief } from './photo-casework-prompt.js';
import { proposeSlatPartitionDimensions, compileSlatPartition, partitionLayoutIssue } from './slat-partition.js';
import { requestsReferenceRepair } from './appearance-review.js';
import { buildCompoundPhoto, compoundDimensions, mentionsCompoundDesk, prepareCompoundDraft,
  requestedCompoundSubset, requestsCompoundPhotoLayout } from './compound-design.js';
import { calibrateCompoundPhoto, type CompoundPhotoDiagnostic } from './compound-photo-optics.js';
import { legacyCompoundCandidate, likelyCompoundRequest, remapCompoundPhotoImages, type CompoundPhotoPerception } from './compound-photo-perception.js';
import { hasWrittenDeskUnderframe } from './compound-desk-underframe-evidence.js';
import { repairStoredDeskUnderframe } from './desk-underframe-revision.js';
import { planSemanticRevision } from './semantic-revision-edit.js';

const casework = /(?<![\p{L}\p{N}])(?:шкаф|тумб|комод|прихож|гардероб|стеллаж|пенал|casework|cabinet|wardrobe|sideboard|bookcase)\p{L}*/iu;
const furnitureRecipe = /(?<![\p{L}\p{N}])(?:стол|столик|консол|table|console)\p{L}*/iu;
const specialObject = /(?:кругл|овальн|цилиндрическ|радиусн|криволинейн|гнут|полукругл)\p{L}*\s+(?:тумб|шкаф|стеллаж|консол|комод|корпус|фасад|панел|издели)\p{L}*|фрезеров|фрезерован|токарн|скошенн\p{L}*\s+(?:панел|корпус)|arched|curved|round (?:cabinet|wardrobe)|\bmilling\b/iu;
// Integral pulls are features of a rectangular facade. Keep their wording for compilation.
const milledPull = /(?<!\p{L})(?:ручк\p{L}*\s+фрезерован\p{L}*|фрезерован\p{L}*\s+(?:интегрированн\p{L}*\s+)?ручк\p{L}*|фрезеровк\p{L}*\s+(?:под|для)\s+ручк\p{L}*)/giu;
const specialty = (text: string, cabinet = casework.test(text)) => describesKitchen(text) || specialObject.test(cabinet ? text.replace(milledPull, ' ') : text);
function supportedCabinetDetails(text:string){
  if(describesKitchen(text)||/(?:кругл|цилиндрическ|овальн)\p{L}*\s+(?:тумб|шкаф|комод|корпус)|полукругл\p{L}*\s+корпус/iu.test(text))return false;
  const instructions=readConstructionInstructions(text);
  return instructions.frontCorners?.kind==='front-to-side'||instructions.pulls.length>0||!!instructions.pocket;
}
const allPositions = (input: WebTurnInput) => input.images.map((_, i) => i + 1);

const quantityWords: Record<string, number> = { ноль: 0, один: 1, одна: 1, одну: 1, одной: 1,
  две: 2, два: 2, двумя: 2, три: 3, тремя: 3, четыре: 4, пять: 5, шесть: 6, семь: 7, восемь: 8,
  девять: 9, десять: 10, одиннадцать: 11, двенадцать: 12 };
const quantity = '(\\d+|' + Object.keys(quantityWords).join('|') + ')';
const dimensions = /(?<![\p{L}\d])(?:габарит\p{L}*\s*[:=—–]?\s*)?(?:[швгwhd]?\s*\d+(?:[.,]\d+)?\s*[×xх]\s*){2}[швгwhd]?\s*\d+(?:[.,]\d+)?\s*(?:мм|см|м)?(?:\s*\(\s*[швгwhd]\s*[×xх]\s*[швгwhd]\s*[×xх]\s*[швгwhd]\s*\))?/gu;
const axisSize = /(?:ширин|высот|глубин)[ауыеой]*(?:\s+(?:корпуса|изделия|шкафа|стеллажа))?\s*(?:[:=—–]|равна)?\s*\d+(?:[.,]\d+)?\s*(?:мм|см|м)?(?!\p{L})/gu;

function parameterCabinet(input: WebTurnInput): WebTurnResult | undefined {
  if (input.current || input.images.length || input.text.trim().endsWith('?')) return;
  const text = input.text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').trim();
  // Accept a complete, plain numeric request. Leave unsupported wording to the general planner.
  const named = /^(?:(?:пожалуйста|давай)[,\s]+)?(?:(?:создай(?:те)?|спроектируй(?:те)?|построй(?:те)?|сделай(?:те)?|нужен)\s+)?(?:простой\s+|прямоугольный\s+|открытый\s+|напольный\s+)*(шкаф|стеллаж)(?!\p{L})/u.exec(text);
  if (!named) return;
  const size = explicitEnvelope(text);
  if (size.width === undefined || size.height === undefined || size.depth === undefined) return;
  const counts = { shelves: new Set<number>(), doors: new Set<number>() };
  const counter = new RegExp('(?<![\\p{L}\\d])' + quantity + '\\s+(?:(?:внутренн|распашн)\\p{L}*\\s+)?(полк\\p{L}*|полок|двер\\p{L}*|створк\\p{L}*|створок)(?!\\p{L})', 'gu');
  const leftovers = text.slice(named[0].length).replace(dimensions, ' ').replace(axisSize, ' ').replace(counter, (_, count, kind) => {
    counts[/^пол/u.test(kind) ? 'shelves' : 'doors'].add(quantityWords[count] ?? Number(count));
    return ' ';
  }).replace(/(?<!\p{L})(?:с|и|внутри|всего|итого|полностью|габариты|размеры)(?!\p{L})/gu, ' ')
    .replace(/[\s,.;:!×=—–-]+/gu, '');
  if (leftovers || counts.shelves.size > 1 || counts.doors.size > 1 || counts.shelves.size + counts.doors.size === 0) return;
  const shelves = [...counts.shelves][0] ?? 0;
  const doors = [...counts.doors][0] ?? (named[1] === 'стеллаж' || /открытый/u.test(named[0]) ? 0 : undefined);
  if (doors === undefined || doors > 12 || shelves > 40) return;
  const name = named[1] === 'стеллаж' ? 'Стеллаж' : 'Шкаф';
  const parsed = webSpecSchema.safeParse({ version: 1, name, modules: [{ id: 'cabinet', name, ...size, doors, shelves }], panels: [] });
  if (!parsed.success) return;
  const spec = parsed.data;
  const scene = compileScene(spec);
  const movements = scene.motions?.filter(motion => motion.kind === 'door').length ?? 0;
  const actualEnvelope = scene.bounds.max.map((max, index) => max - scene.bounds.min[index]);
  if (scene.panels.filter(part => part.role === 'shelf').length !== shelves || movements !== doors ||
      [size.width, size.height, size.depth].some((mm, index) => Math.abs(mm - actualEnvelope[index]) > .1))
    throw modelError('MODEL_INVALID', 'Изготовленная конструкция не соответствует указанному числу полок или створок.');
  return { kind: 'propose', execution: 'local-parameters', spec, text: name + ' — ' + [size.width, size.height, size.depth].join(' × ') +
    ' мм. Створок — ' + doors + '. Полок — ' + shelves + '.' };
}

type PerceptionRole = FastPerception['sources'][number]['role'];
type RoleDeclaration = FastPerception['sources'][number];
function visualRole(role: SourceNote['role'] | undefined): PerceptionRole | undefined {
  if (role === 'layout') return 'drawing';
  if (role === 'appearance' || role === 'specification' || role === 'detail') return role;
}

function locallyReadPacket(sources: FastSources, input: WebTurnInput): RoleDeclaration[] | undefined {
  const roles = allPositions(input).map(image => ({ image, role: visualRole(sources.roles[image - 1]) }));
  if (roles.some(source => source.role === undefined) || !roles.some(source => source.role === 'appearance') ||
      !roles.some(source => source.role === 'drawing') || !roles.some(source => source.role === 'specification')) return;
  const ready = roles.every(({ image, role }) => {
    if (role === 'drawing') return sources.views.some(view => view.image === image && view.widthMm > 0 && view.heightMm > 0 && view.columns?.length);
    if (role !== 'specification') return true;
    const card = sources.notes.find(note => note.image === image && note.transcribed && !note.needsOriginal);
    if (!card) return false;
    const order = storageOrder(input.text, [card]);
    const inventory = specifiedStorageInventory(input.text, [card]);
    return Boolean(order.boardMaterial && order.frontMaterial) &&
      (!card.requirements.some(line => /комплектац|наполнени|внутренн\p{L}*\s+(?:полк|полок)/iu.test(line)) || inventory.shelves !== undefined);
  });
  return ready ? roles as RoleDeclaration[] : undefined;
}

function localDrawingNotes(sources: FastSources) {
  const notes = [...sources.notes];
  for (const hint of sources.hints) {
    if (!sources.views.some(view => view.image === hint.image) || notes.some(note => note.image === hint.image)) continue;
    notes.push({ image: hint.image, role: 'layout', subject: 'Размерный чертёж', layout: [hint.text], requirements: [], measured: [], uncertainty: [] });
  }
  return notes;
}

function authoritativeLayout(layout: FastPerception, sources: FastSources) {
  const blocks = [...layout.blocks].sort((a, b) => a.bbox[0] - b.bbox[0]);
  const views = [...sources.views].sort((a, b) => a.image - b.image || a.bounds.left - b.bounds.left);
  const sameSheet = views.every(view => view.image === views[0]?.image);
  const scale = views.length === blocks.length ? blocks.map(({ bbox }, index) => (bbox[2] - bbox[0]) / views[index].widthMm) : [];
  const sameRow = sameSheet && scale.length > 0 && Math.max(...scale) <= 1.45 * Math.min(...scale);
  const remaining = new Set(views);
  const proven = blocks.map((block, i) => {
    const d = block.dimensions;
    const exact = [...remaining].filter(view => d && (d.widthMm !== undefined || d.heightMm !== undefined) &&
      (d.widthMm === undefined || Math.abs(d.widthMm - view.widthMm) <= .1) &&
      (d.heightMm === undefined || Math.abs(d.heightMm - view.heightMm) <= .1));
    const selected = exact.length === 1 ? exact[0] : sameRow && remaining.has(views[i]) ? views[i] : undefined;
    if (!selected) return block;
    remaining.delete(selected);
    return { ...block, dimensions: { ...d, sourceImage: selected.image, widthMm: selected.widthMm, heightMm: selected.heightMm,
      ...(selected.depthMm !== undefined && { depthMm: selected.depthMm }), ...(selected.plinthMm !== undefined && { plinthMm: selected.plinthMm }),
      ...(selected.topBox && { topTierMm: selected.topBox.heightMm }) } };
  });
  // Reliable written or locally parsed values outrank any provider interpretation of the same image.
  const roles = layout.sources.map(source => {
    const local = visualRole(sources.roles[source.image - 1]);
    const read = local === 'drawing' ? sources.views.some(view => view.image === source.image) :
      local === 'specification' ? sources.notes.some(note => note.image === source.image && note.transcribed && !note.needsOriginal) : true;
    return { ...source, role: (read ? local : undefined) ?? source.role };
  });
  return { ...layout, blocks: proven, sources: roles };
}

async function smallerImages(input: WebTurnInput, sources: FastSources, active: readonly number[], side = 1440) {
  const images = [...input.images], imageSizes = [...sources.sizes], retained: number[] = [];
  for (const number of active) {
    const original = input.images[number - 1];
    const raster = await sharp(Buffer.from(original.data, 'base64'), { limitInputPixels: 40_000_000 }).rotate()
      .resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true }).flatten({ background: 'white' })
      .jpeg({ quality: 82 }).toBuffer({ resolveWithObject: true });
    images[number - 1] = { name: original.name, source: original.source, sourceTurnId: original.sourceTurnId,
      sourceTurnOffset: original.sourceTurnOffset, sourceImageNumber: original.sourceImageNumber,
      mimeType: 'image/jpeg', data: raster.data.toString('base64'), byteLength: raster.data.length };
    imageSizes[number - 1] = { width: raster.info.width, height: raster.info.height };
    retained.push(number);
    if (!referencesFitInline({ images }, retained)) return;
  }
  return { input: { ...input, images }, imageSizes };
}

type PacketOptions = FastPerceptionOptions;
function providerOptions(input: WebTurnInput, sources: FastSources, known?: RoleDeclaration[]): PacketOptions {
  const go = !input.modelId || input.modelId === DEFAULT_WEB_MODEL;
  const useKnown = go && known?.length;
  const distinctSheet = sources.views.length && new Set(sources.views.map(view => view.image)).size === 1;
  return { ocr: sources.hints, imageSizes: sources.sizes,
    sourceRoles: sources.roles.map(visualRole),
    requestFormat: go ? 'json' : 'text', responseFormat: go ? 'json' : 'tool',
    ...(useKnown && { purpose: 'appearance-only', knownSources: known,
      ...(distinctSheet && { knownUnitCount: sources.views.length, acceptIncompleteUnits:true }) }) };
}

type PerceivedPacket = { layout: FastPerception; notes: SourceNote[];
  correctAppearance?: (problem: string, previous: FastPerception) => Promise<FastPerception> };

function ambiguousFacadeLayout(message:string) {
  return /количество и положение фасадов|для разных фасадов в одном ряду|горизонтальный ряд не помещается|ось повторения открытых/iu.test(message);
}
function correctableAppearance(message: string) {
  if (/^Нужна локальная сверка фасадов\.|^По карточке требуется (?:реечная панель|настенная полка)[.,]/u.test(message)) return true;
  return /^Комплектация · (?:Выдвижные ящики|Откидные фасады|Зеркальные двери|Настенные зеркала|Крючки|Створки) по заданию/u.test(message) ||
    ambiguousFacadeLayout(message) || /видимый фасад не сопоставлен|настенная полка выходит|зеркало выходит за границу опорной панели|ряд крючков выходит за заданную область/iu.test(message);
}

function unresolvedFacadeRow(error: unknown) {
  if (isProviderError(error) && error.code === 'MODEL_INVALID' && 'facadeRowQuestion' in error &&
      typeof error.facadeRowQuestion === 'string') return error.facadeRowQuestion;
}

async function rereadAppearance(input: WebTurnInput, sources: FastSources, ctx: StepContext, notes: SourceNote[],
  previous: FastPerception, problem: string) {
  return repairAppearanceOnOriginal(input, sources.sizes[previous.visualImage - 1], ctx, notes, previous, problem);
}

async function reviewAccessoryPlacement(input: WebTurnInput, brief: string, sources: FastSources,
  source: FastPerception, ctx: StepContext, alreadyReviewed=false) {
  const { layout, candidates } = photoAccessoryMembership(source, brief, sources.notes);
  if (!candidates.length || alreadyReviewed || !input.images[source.visualImage - 1] ||
      input.modelId && input.modelId !== DEFAULT_WEB_MODEL) return { layout, reviewed: false };
  try {
    ctx.report?.({ stage: 'review', title: 'Проверяю опору отдельных деталей по исходному виду' });
    const checked = await rereadAppearance(input, sources, ctx, sources.notes, source,
      'Уточни только перечисленные детали: ' + candidates.map(item => item.id).join(', ') + '. '+
      'Сверь их границы и физическую опору по исходному кадру. Деталь внутри ниши привяжи к видимому проёму и действительному владельцу. '+
      'Собственные крышка, стенка, цоколь, тень, стена комнаты и предметы на мебели не являются отдельными деталями. '+
      'Сохрани все остальные наблюдения. Уточнённые видимые детали верни по их прежним id с partial:true. '+
      'У детали без подтверждённой опоры сохрани границы и скажи об этом в basis. Задание: ' + brief);
    return { layout: applyPhotoAccessoryMembershipReview(source, checked, candidates, brief, sources.notes), reviewed: true };
  } catch (error) {
    if (!isProviderInputLimit(error) && (!isProviderError(error) || error.code !== 'MODEL_INVALID')) throw error;
    return { layout, reviewed: true };
  }
}

async function perceivePacket(input: WebTurnInput, sources: FastSources, ctx: StepContext, neutral: boolean,
  drawingFacades?: DrawingFacadeEvidence, profiledSources?: RoleDeclaration[]): Promise<PerceivedPacket> {
  const local = localDrawingNotes(sources);
  if (drawingFacades && completeOuterSize(input.text, sources) && referencesFitInline(input, [drawingFacades.image])) {
    const roles = compactDrawingSources(input, sources, drawingFacades);
    if (roles) return { layout: await perceiveDrawingCasework(input, sources, drawingFacades, roles, ctx), notes: local };
  }
  const locallyKnown = !drawingFacades && !profiledSources ? locallyReadPacket(sources, input) : undefined;
  const opts = { ...providerOptions(input, sources, drawingFacades ? undefined : profiledSources ?? locallyKnown), allowUnsupported: neutral };
  if(opts.purpose==='appearance-only'&&opts.knownUnitCount){
    const written=local.filter(note=>note.role==='specification'&&note.transcribed&&!note.needsOriginal).flatMap(note=>note.requirements).join('\n');
    const schedule=specifiedStorageInventory(input.text,local);
    const visibleAccessories=[...(/реечн\p{L}*\s+(?:стенов\p{L}*\s+)?панел/iu.test(written)?['реечная панель (slats)']:[]),
      ...(/настенн\p{L}*\s+полк|реечная\s+панель\s+и\s+полка/iu.test(written)?['настенная полка (shelf)']:[]),
      ...(schedule.hooks?['ряд крючков (hooks)']:[]),...(schedule.wallMirrors?['отдельное настенное зеркало (mirror)']:[])];
    if (locallyKnown) {
      const fraction = (value: number) => Math.round(value * 1000) / 1000;
      opts.measuredAppearance = { units: [...sources.views].sort((a,b)=>a.bounds.left-b.bounds.left).map(view => {
        const steps = view.profile?.steps ?? [];
        const tier = view.topBox?.heightMm;
        return { widthMm: view.widthMm, heightMm: view.heightMm,
          ...(steps.length > 1 && { outlineSteps: steps.map(({ from, to, height }) => [fraction(from), fraction(to), fraction(height)] as const) }),
          ...(tier !== undefined && tier > 0 && tier < view.heightMm && { upperTierRatio: fraction(tier / view.heightMm) }),
        };
      }), quantities: { drawers: schedule.drawers, flaps: schedule.flaps, mirrorDoors: schedule.mirrors,
        wallMirrors: schedule.wallMirrors, hooks: schedule.hooks }, visibleAccessories };
    }
    if(opts.knownUnitCount>1){
      opts.visibleRequirements=visibleAccessories;
      const picture=opts.knownSources!.find(source=>source.role==='appearance')?.image, size=picture&&sources.sizes[picture-1];
      if(picture&&size&&visibleAccessories.length){
        const count=Math.min(3,opts.knownUnitCount);
        opts.constructionDetails=await localizedConstructionDetails(input,sources.sizes,Array.from({length:count},(_,i)=>({image:picture,boundsPx:[
          Math.max(0,Math.floor(size.width*(i-.17)/count)),0,Math.min(size.width,Math.ceil(size.width*(i+1.17)/count)),size.height,
        ]})));
      }
    }
  }
  const directed = drawingFacades ? { ...input, text: input.text + drawingFacadeInstructions(drawingFacades) } : input;
  const active = opts.purpose === 'appearance-only' ? opts.knownSources!.filter(source => source.role === 'appearance' || source.role === 'detail')
    .map(source => source.image) : allPositions(input);
  let repaired = false;
  const send = async (request: WebTurnInput, options: PacketOptions): Promise<FastPerception> => {
    try {
      return await perceiveCasework(request, ctx, options);
    } catch (error) {
      if (repaired || options.responseFormat !== 'json' || !isProviderError(error) || error.code !== 'MODEL_INVALID') throw error;
      repaired = true;
      const validationRetry: StepContext = { ...ctx, call: (step, stage, policy) => ctx.call({ ...step, messages: [...step.messages, {
        role: 'user', content: 'Предыдущая разметка не прошла проверку JSON. Сверь номер основного вида, обязательные поля и границы прямоугольников ' +
          'с шириной и высотой переданного кадра. Верни один JSON по схеме.',
      }] }, stage, policy) };
      return perceiveCasework(request, validationRetry, { ...options,responseFormat:'tool' });
    }
  };
  if (referencesFitInline(input, active)) {
    try {
      let layout = await send(directed, opts);
      let ownershipReviewed=false;
      if(opts.knownUnitCount&&layout.blocks.length!==opts.knownUnitCount){
        const units=[...sources.views].sort((a,b)=>a.bounds.left-b.bounds.left);
        const fixed=restorePhotographicUnits(layout,units.map(view=>view.widthMm));
        if(fixed)layout=fixed;
        else if(layout.blocks.length<opts.knownUnitCount){
          const seen=layout.blocks.map(({id,bbox})=>({id,bbox}));
          const focus:StepContext={...ctx,call:(step,stage,policy)=>ctx.call({...step,messages:[...step.messages,{role:'user',
            content:'Уточнение только отсутствующего отдельного корпуса. Уже проверены области в шкале 0…1000 '+JSON.stringify(seen)+
            '. Верни только недостающие отдельно стоящие блоки и их собственные детали. Не переделывай и не дублируй подтверждённые области. Их координаты в исходном снимке по прежнему правилу.'}]},stage,policy)};
          const supplement=await perceiveCasework(directed,focus,{...opts,knownUnitCount:opts.knownUnitCount-layout.blocks.length,acceptIncompleteUnits:false});
          const joined=addObservedUnits(layout,supplement,opts.knownUnitCount);
          if(!joined)throw modelError('MODEL_INVALID','Не удалось отделить недостающий корпус от уже прочитанного. Покажите оба корпуса с промежутком между ними.');
          layout=joined;
        }else{
          const inspected=await reviewPhotographicUnitOwnership(input,layout,units,ctx);
          if('question' in inspected)throw Object.assign(modelError('MODEL_INVALID',inspected.question),{unitOwnershipQuestion:true});
          layout=inspected.layout;
          ownershipReviewed=true;
        }
      }
      const correctAppearance: PerceivedPacket['correctAppearance'] = opts.responseFormat === 'json' && !ownershipReviewed
        ? (problem, previous) => rereadAppearance(input, sources, ctx, local, previous, problem) : undefined;
      return { layout, notes: local, correctAppearance };
    }
    catch (error) { if (!isProviderInputLimit(error)) throw error; }
  }
  const compact = await smallerImages(directed, sources, active);
  if (compact) {
    try { return { layout: await send(compact.input, { ...opts, imageSizes: compact.imageSizes,acceptIncompleteUnits:false }), notes: local }; }
    catch (error) { if (!isProviderInputLimit(error)) throw error; }
  }
  // Every additional payload is still read with its original ordinal before narrowing the CAD coordinate frame.
  const notes = await completeSourceNotes(input, local, ctx);
  const visual = notes.find(note => note.role === 'appearance' || note.role === 'mixed') ?? notes.find(note => note.role === 'layout');
  if (!visual && !drawingFacades) throw modelError('MODEL_INVALID', 'Среди проверенных вложений нет общего вида для построения корпуса.');
  const image = drawingFacades?.image ?? visual!.image, compactFacts = notes.map(note => ({ ...note, layout: note.layout.slice(0, 2),
    requirements: note.role === 'specification' ? note.requirements : note.requirements.slice(0, 2), uncertainty: note.uncertainty.slice(0, 1) }));
  const final = { ...input, images: [input.images[image - 1]], text: input.text + '\nКадр для координат — исходное изображение №' +
    image + '. Остальные исходники прочитаны отдельно.\n' + notesText(compactFacts) +
    (drawingFacades ? drawingFacadeInstructions({ image: 1 }) : '') };
  const settings: PacketOptions = { ...providerOptions(final, sources), ocr: [], imageSizes: [sources.sizes[image - 1]],
    sourceRoles: [visualRole(visual?.role)], allowUnsupported: neutral };
  let result: FastPerception;
  try { result = await send(final, settings); }
  catch (error) {
    if (!isProviderInputLimit(error)) throw error;
    const resized = await smallerImages(final, { ...sources, sizes: settings.imageSizes!.map(size => ({ ...size })) }, [1], 960);
    if (!resized) throw error;
    result = await send(resized.input, { ...settings, imageSizes: resized.imageSizes });
  }
  const roles = notes.map(note => ({ image: note.image, role: (note.image === image ? result.sources[0].role : visualRole(note.role)) ?? 'detail' as const }));
  const blocks = result.blocks.map(block => block.dimensions?.sourceImage !== undefined
    ? { ...block, dimensions: { ...block.dimensions, sourceImage: image } } : block);
  return { layout: { ...result, visualImage: image, sources: roles, blocks }, notes };
}

async function recognizeDimensions(input:WebTurnInput,sources:FastSources,ctx:StepContext,purpose:'dimensions'|'construction'='dimensions',
  reviewConstruction=true, compound?:'required'|'none') {
  if(purpose==='dimensions'){
    const partition=await observeMeasuredPartition(input,sources,ctx);
    if(partition)return {observation:partition,sources};
  }
  const positions=allPositions(input);
  const caseworkBrief=purpose==='dimensions' && compound!=='required' ? await compactPhotoCaseworkBrief(input,sources):undefined;
  const options = { ocr:sources.hints,responseFormat:(purpose==='construction'?'tool':!input.modelId||input.modelId===DEFAULT_WEB_MODEL?'json':'tool') as 'json'|'tool',
    purpose,constructionNotes:sources.notes,reviewConstruction,caseworkBrief,compound,
    ...(compound==='required' && requestedCompoundSubset(input.text)==='casework' && { observeCabinetAndRuler:true }),
    ...(purpose==='construction'&&{retryInvalid:false,scaleCloseup:false}) };
  const read=(request:WebTurnInput,sizes:FastSources['sizes'])=>perceivePhotoDimensions(request,ctx,{...options,imageSizes:sizes});
  if(referencesFitInline(input,positions)){
    try{return {observation:await read(input,sources.sizes),sources};}catch(e){if(!isProviderInputLimit(e))throw e;}
  }
  for(const length of [1280,720]){
    const smaller=await smallerImages(input,sources,positions,length);
    if(!smaller)continue;
    try{return {observation:await read(smaller.input,smaller.imageSizes),sources:{...sources,sizes:smaller.imageSizes}};}
    catch(e){if(!isProviderInputLimit(e))throw e;}
  }
  // Summarize all sources before selecting pixel canvases that fit the transport.
  const notes=await completeSourceNotes(input,localDrawingNotes(sources),ctx);
  const ordered=[...notes].sort((a,b)=>Number(b.role==='appearance')-Number(a.role==='appearance')||
    Number(b.role==='detail')-Number(a.role==='detail')||a.image-b.image);
  const selected:number[]=[];
  for(const note of ordered){
    if(note.role==='specification' || note.role==='other')continue;
    if(referencesFitInline(input,[...selected,note.image]))selected.push(note.image);
  }
  if(!selected.length)selected.push(ordered[0].image);
  const images=selected.map(i=>input.images[i-1]);
  const request={...input,images,text:input.text+'\nСведения из всех приложений:\n'+notesText(notes)};
  const subset={...sources,sizes:selected.map(i=>sources.sizes[i-1])};
  const compact=await smallerImages(request,subset,allPositions(request),960);
  if(!compact)throw modelError('MODEL_INVALID','Не удалось подготовить общий вид для оценки размеров.');
  const result=await perceivePhotoDimensions(compact.input,ctx,{...options,ocr:[],imageSizes:compact.imageSizes});
  const index=(n:number)=>selected[n-1], sourcesByImage=new Map(result.sources.map(s=>[index(s.image),s.role]));
  const remapped=result.kind==='compound'?remapCompoundPhotoImages(result,index):result;
  const observation:PhotoDimensionPerception={...remapped,sources:notes.map(note=>({image:note.image,role:sourcesByImage.get(note.image)??visualRole(note.role)??'other'})),
    anchors:result.anchors?.map(anchor=>({...anchor,image:index(anchor.image)}))};
  if(observation.overview)observation.overview.image=index(observation.overview.image);
  if(observation.detail)observation.detail.image=index(observation.detail.image);
  if(observation.productEdges)observation.productEdges=observation.productEdges.map(edge=>({...edge,image:index(edge.image)}));
  if(observation.kind==='partition'){
    observation.partition.image=index(observation.partition.image);
    for(const sample of observation.partition.samples??[])sample.image=index(sample.image);
    if(observation.partition.pixelPattern)observation.partition.pixelPattern.image=index(observation.partition.pixelPattern.image);
  }
  const sizes=[...sources.sizes];selected.forEach((n,i)=>{sizes[n-1]=compact.imageSizes[i];});
  return {observation,sources:{...sources,notes,sizes}};
}

async function designCompound(input: WebTurnInput, brief: string, evidence: FastSources, observation: CompoundPhotoPerception,
  repair = false): Promise<WebTurnResult> {
  input.onActivity?.({ stage: 'reference', title: 'Рассчитываю размеры и положение узлов по исходному фото' });
  const diagnostics: CompoundPhotoDiagnostic[] = [];
  const calibration = await calibrateCompoundPhoto(observation, { brief, images: input.images, imageSizes: evidence.sizes,
    scope: requestedCompoundSubset(brief), onDiagnostic: issue => diagnostics.push(issue) });
  if (!calibration) {
    const issue = diagnostics.find(item => item.stage === 'underframe') ?? diagnostics.find(item => item.stage === 'placement') ?? diagnostics[0];
    const target = issue?.stage === 'placement' ? observation.assembly.nodes.find(node => issue.nodeIds?.includes(node.id)) : undefined;
    const text = target
      ? 'Нужно уточнить, как установлен узел «' + target.name + '». В каком месте он соединяется с остальной мебелью?'
      : issue?.stage === 'ground' ? 'Уточните опору изделия. Какие ножки или корпуса стоят на одном уровне пола?'
        : issue?.stage === 'underframe' ? 'Покажите с торца, где нижние ножки соединяются с продольным ребром и где верхние опоры примыкают к столешнице.'
        : compoundPhotoScaleQuestion;
    if (text === compoundPhotoScaleQuestion) {
      const sourceHashes = input.images.map(image => image.contentHash ?? createHash('sha256').update(image.data, 'base64').digest('hex'));
      await saveTurnCheckpoint(checkpointKey(compoundScaleReading, sourceHashes), {
        kind: compoundScaleReading, sourceHashes, imageSizes: evidence.sizes, observation: { ...observation, coordinateSpace: 'pixels' },
      });
      if (input.previousCompoundReading) return { kind: 'clarify', execution: 'local-parameters', text:
        'Принял уточнение размера. Чтобы связать его с исходным видом, отметьте две точки, между которыми он задан, или приложите вид, где обе точки видны целиком.' };
    }
    return { kind: 'clarify', execution: 'fast-casework', text,
      clarificationReference: target ? compoundClarificationReference(observation, target.id, evidence.sizes) : undefined };
  }
  const draft = prepareCompoundDraft(calibration, brief, evidence.sizes, input.images);
  if (!draft) return { kind: 'clarify', execution: 'fast-casework', text: 'Какой из видимых узлов нужно построить? Назовите его или отметьте на снимке.' };
  input.onActivity?.({ stage: 'validation', title: 'Проверяю размеры, стыки и ход подвижных деталей' });
  const previous = repair ? input.previousScene ?? (input.current ? compileScene(input.current) : undefined) : undefined;
  const built = buildCompoundPhoto(draft, previous);
  if (repair) return { ...built, execution: 'fast-casework' };
  if (calibration.evidence.underframeProposed)
    return dimensionQuestion(draft, 'Предлагаю продольное ребро по середине глубины. Две нижние ножки сходятся на ребре, отдельные верхние опоры примыкают к столешнице. Проверьте схему и оценки перед построением.');
  if (!input.dimensionReview && draft.groups.every(group => group.dimensions.every(row => row.source === 'user' || row.source === 'measured')))
    return { ...built, execution:'fast-casework', text:built.text.replace('Собрал по согласованным размерам.', 'Собрал по заданным размерам.') };
  const names = draft.snapshot.kind === 'compound' ? draft.snapshot.plan.input.nodes.map(node => node.name) : [];
  return dimensionQuestion(draft, names.length && names.length <= 8
    ? 'На фото распознаны ' + names.join(', ') + '. Подходят ли размеры для построения?' : undefined);
}

async function resolveSavedCompoundScale(input: WebTurnInput, brief: string) {
  const reading = input.previousCompoundReading!;
  const sizes = reading.imageSizes ?? await fastPerceptionImageSizes(input);
  input.onActivity?.({ stage: 'reference', title: 'Применяю уточнённый размер к распознанным деталям' });
  let observation: PhotoDimensionPerception | undefined;
  try {
    observation = readPhotoDimensions({ role: 'assistant', content: JSON.stringify(reading.observation) }, sizes, 'json');
  } catch (error) {
    if (!isProviderError(error) || error.code !== 'MODEL_INVALID') throw error;
  }
  if (observation?.kind !== 'compound') return { kind: 'clarify' as const, execution: 'local-parameters' as const,
    text: 'В сохранённой разметке не хватает общего вида. Приложите фото, на котором целиком видны детали, к которым относится размер.' };
  const result = await designCompound(input, brief, { ...emptyDimensionSources(), sizes }, observation);
  return { ...result, execution: 'local-parameters' as const };
}

async function checkedCaseworkReview(input: WebTurnInput, brief: string, sources: FastSources, layout: FastPerception, ctx: StepContext,
  observation?: Extract<PhotoDimensionPerception, { kind: 'cabinet' }>, wording?: string, publishMeasured=false):Promise<WebTurnResult> {
  const bodyOnly=requestsCabinetBodyOnly(brief);
  const proof = input.images.length ? await readDrawingFacadeEvidence(input, sources, brief) : undefined;
  const membership = await reviewAccessoryPlacement(input, brief, sources, layout, ctx, observation?.visualRecheckUsed);
  layout = membership.layout;
  const verify = (shape: FastPerception): { draft: DimensionReviewDraft; built:ReturnType<typeof buildReviewedCasework>; message?:string; confirmLayout:boolean } | { problem: string } => {
    try {
      const corrected = proof ? reconcileDrawingFacades(shape, proof, brief) : shape;
      const observed = input.images.length ? reconcilePhotoCaseworkLayout(
        applyConstructionInstructions(corrected,brief,{checkPhotographedDoorPulls:true}), brief, sources.notes,{views:sources.views}) : corrected;
      observed.accessories = reconcileInteriorBoards(observed,brief);
      const draft = prepareCaseworkDimensions(observed, brief, sources, observation);
      if(!input.current && draft.snapshot.kind==='casework' && explicitEnvelope(input.text).depth!==undefined)
        draft.snapshot.depthDatum=resolveCaseworkDepthDatum(brief,input.text,draft.snapshot.depthDatum??'closed-panels');
      const built = buildReviewedCasework(draft);
      if (proof) verifyDrawingFacades(compileScene(built.spec), proof, brief);
      const notes=underSeatDrawerAssumptions(observed);
      const unmarked=observation&&!proof?observed.blocks.flatMap(b=>b.faces.filter(f=>f.kind!=='open'&&(f.count??1)>1&&!f.repeat)):[];
      if(observation){
        const contents=builtCaseworkMessage(built.spec,false);
        if(contents)notes.unshift(contents);
        if(unmarked.length){
          const groups=unmarked.map(f=>f.count+' шт.').join(', ');
          notes.push('В эскизе фасады расположены рядом ('+groups+'). Направление швов по фото остаётся приблизительным, его можно уточнить.');
        }
        const b=observed.blocks[0], features=b?.faces.flatMap(f=>f.pull?.kind==='recessed'&&f.pull.milling==='edge-open'?[f]:[])??[];
        if(features.length)notes.push('Захваты предусмотрены выборкой материала у кромок.');
        const shaped=built.spec.modules.find(m=>m.frontCorners);
        if(shaped?.frontCorners){
          const corners=shaped.frontCorners;
          const sizes=corners.sideRadiiMm ? (corners.sides??['left','right'] as const).map(side=>
            (corners.sideRadiiMm?.[side]??corners.radiusMm)+' мм '+(side==='left'?'слева':'справа')).join(' и ') :
            corners.radiusMm+' мм';
          notes.push('Эскизный радиус перехода от фасада к боковине — '+sizes+'.');
        }
        if(!bodyOnly&&b?.mounting?.support==='wall')notes.push('Корпус подвесной. Крепление к стене требует данных об основании.');
        const pocketDepth=built.spec.assumptions.filter(note=>note.startsWith(pocketDepthEstimatePrefix));
        if(pocketDepth.length)notes.push(...pocketDepth);
        else if(built.spec.panels.some(panel=>panel.name==='Задняя стенка кармана'))notes.push('В облицовке предусмотрен карман с углублённой задней стенкой.');
        notes.push(...built.spec.assumptions.filter(note=>note===unconfirmedPocket||note===partlyConfirmedPocket));
        const offeredDrawer = observed.blocks.some(block=>block.faces.some(face=>face.pull?.basis===drawerTopSketchNote));
        const offeredRadius = built.spec.assumptions.includes(bodyReturnSketchNote);
        const height = draft.groups.find(group=>group.id==='product')?.dimensions.find(row=>row.id==='height')?.valueMm;
        const mounting = bodyOnly?undefined:photoMountingQuestion(observed,height);
        if(offeredDrawer)notes.push(drawerTopSketchNote);
        if(offeredRadius)notes.push(bodyReturnSketchNote);
        if(mounting)notes.push(mounting);
        notes.push(...caseworkObservationNotes(observed,observation,built.spec.assumptions).filter(note=>
          !(offeredRadius && note===bodyReturnUnknownNote) && !((bodyOnly || mounting) && /тип опоры|уточните монтаж/iu.test(note))));
      }
      return { draft,built,confirmLayout:unmarked.length>0,message:notes.length ? [...new Set(notes),wording??'Подходят ли конструкция и размеры для построения?'].join('\n') : wording };
    } catch (error) {
      if (isProviderError(error)) {
        if (error.code !== 'MODEL_INVALID') throw error;
        return { problem: error.message };
      }
      const diagnostic = cadSchemaDiagnostic(error, fastPerceptionSchema);
      return { problem: diagnostic?.text ?? 'Не удалось согласовать габариты и наполнение корпуса. Уточните наружные размеры и положение отделений.' };
    }
  };
  const deliver=(found:Extract<ReturnType<typeof verify>,{draft:DimensionReviewDraft}>):WebTurnResult=>{
    const provisionalDrawer = found.draft.snapshot.kind==='casework' && underSeatDrawerAssumptions(found.draft.snapshot.layout).length>0;
    if(publishMeasured && !found.confirmLayout && !provisionalDrawer && found.draft.groups.filter(g=>g.id!=='scale-reference').every(g=>g.dimensions.every(d=>d.source==='user'||d.source==='measured')))
      return {kind:'propose',execution:'fast-casework',caseworkSource:reviewedCaseworkInput(found.draft),spec:found.built.spec,
        text:builtCaseworkMessage(found.built.spec)};
    return dimensionQuestion(found.draft,found.message,!input.images.length);
  };
  const first = verify(layout);
  if ('draft' in first) return deliver(first);
  let problem = first.problem;
  const original = input.images[layout.visualImage - 1];
  // A close-up of a pull cannot settle a row of cells. At most one targeted
  // pass on the full elevation is needed after the local assembly check.
  if (original && !membership.reviewed && (!observation?.visualRecheckUsed || ambiguousFacadeLayout(problem)) &&
      (!input.modelId || input.modelId === DEFAULT_WEB_MODEL) && correctableAppearance(problem)) {
    input.onActivity?.({ stage: 'review', title: 'Сверяю комплектование эскиза с исходным видом' });
    try {
      const corrected = await rereadAppearance(input, sources, ctx, sources.notes, layout, problem + '\nТребования задания: ' + brief);
      const refined = authoritativeLayout(await refineFacadeLayout(corrected, Buffer.from(original.data, 'base64'), sources.views, sources.notes,brief), sources);
      const second = verify(refined);
      if ('draft' in second) return deliver(second);
      problem = second.problem;
    } catch (error) {
      const diagnostic = cadSchemaDiagnostic(error, fastPerceptionSchema);
      if (diagnostic) problem = diagnostic.text ?? problem;
      else if (!isProviderError(error) || error.code !== 'MODEL_INVALID') throw error;
    }
  }
  const missing=/В ТЗ (\d+) выдвижных ящиков, на разметке (\d+)\./u.exec(problem);
  if(missing){
    const locations=layout.accessories.some(part=>part.kind==='seat')?'под сиденьем, за дверцей или в другой секции':'за дверцей или с отдельным наружным фасадом';
    return {kind:'clarify',text:'Количество ящиков в задании — '+missing[1]+'. На фото удалось разместить '+missing[2]+
      '. Где должны находиться ящики — '+locations+'?'};
  }
  return { kind: 'clarify' as const, text: problem };
}

async function estimateDimensions(input:WebTurnInput, brief:string, sources:FastSources, ctx:StepContext,
  explicit:boolean, existingLayout?:FastPerception):Promise<WebTurnResult> {
  if(!input.images.length){
    const layout=textCaseworkLayout(brief);
    if(layout&&!specialty(brief)&&!input.current){
      const fronts=layout.blocks[0].faces.map(face=>({door:'дверцы',drawer:'ящики',fixed:'глухие панели',open:'открытый отсек',flap:'откидные фасады',mirror:'зеркальные двери'})[face.kind]+' — '+(face.count??1));
      return checkedCaseworkReview(input,brief,sources,layout,ctx,undefined,
        'Предлагаю компоновку: '+[...fronts,'полки — '+(layout.inventory?.shelves??0)].join(', ')+'. Подходят ли размеры для построения?');
    }
    const recipe=await prepareDimensionRecipe(input,sources,brief);
    if(recipe)return dimensionQuestion(recipe);
    if(!input.current&&(Object.keys(explicitEnvelope(brief)).length||/сделай|построй|спроектируй|изготов|проектир/u.test(brief.toLowerCase()))){
      const result=await prepareGeneralDimensionReview(input,sources);
      return result.draft?dimensionQuestion(result.draft,result.text):{kind:'clarify',text:result.text};
    }
    return {kind:'clarify',text:'Какое изделие или деталь вы хотите оценить? Можно указать название или приложить общий вид.'};
  }
  const scope = requestedCompoundSubset(brief);
  const observeCabinetAndRuler = scope === 'casework' && likelyCompoundRequest(brief);
  const analysis=await recognizeDimensions({...input,text:brief},sources,ctx,'dimensions',true,
    !describesKitchen(brief) && (observeCabinetAndRuler || requestsCompoundPhotoLayout(brief) && !scope) ? 'required' : undefined);
  const evidence=analysis.sources;
  let observation=analysis.observation;
  if (observation.kind === 'compound') return designCompound(input, brief, evidence, observation);
  const bodyOnly=requestsCabinetBodyOnly(brief);
  if(bodyOnly&&observation.kind==='cabinet'&&observation.cabinet)
    observation={...observation,subject:cabinetBodyLabel(observation.subject),cabinet:{...observation.cabinet,mounting:undefined}};
  if(!input.current&&!existingLayout&&!evidence.views.length&&observation.kind==='cabinet'&&
      requestedProductDimensions(brief,observation.subject).envelope.height!==undefined){
    const i=observation.overview.image-1, original=input.images[i], size=evidence.sizes[i];
    const support=readConstructionInstructions(brief).mounting?.support;
    if(original&&size)observation=await calibrateCabinetPhoto(observation,Buffer.from(original.data,'base64'),size,!bodyOnly&&(!support||support==='floor'));
  }
  const options={brief,notes:evidence.notes,imageSizes:evidence.sizes};
  if(observation.kind==='partition' && !input.current){
    const groups=proposeSlatPartitionDimensions(observation,options);
    if(!explicit && !partitionLayoutIssue(observation,options) && groups.every(g=>g.dimensions.every(d=>d.source==='measured'||d.source==='user'))){
      const result=compileSlatPartition(observation,groups,options);
      return {kind:'propose',execution:'fast-casework',...result};
    }
    const sourceHashes=input.images.map(image=>image.contentHash??createHash('sha256').update(image.data,'base64').digest('hex'));
    return dimensionQuestion({groups,sourceHashes,snapshot:{kind:'partition',perception:observation,...options}});
  }
  let layout=existingLayout, caseworkEvidence=evidence;
  const namedCabinet=casework.test(brief)&&!furnitureRecipe.test(brief);
  if(!layout && !input.current && (observation.kind==='cabinet'||namedCabinet) &&
    (!specialty(brief,true)||observation.kind==='cabinet'&&supportedCabinetDetails(brief))){
    const observed=asCaseworkPhotoObservation(observation,evidence.sizes,brief,evidence.notes);
    if(observed?.blocks.every(block=>block.faces.length))layout=observed;
    else if(observation.kind!=='other'||!observation.unresolved){
      try{
        const packet=await perceivePacket({...input,text:brief},sources,ctx,true);
        layout=packet.layout;
        const notes=new Map([...packet.notes,...evidence.notes].map(note=>[note.image,note]));
        caseworkEvidence={...evidence,notes:[...notes.values()].sort((a,b)=>a.image-b.image)};
      }catch(error){if(!(error instanceof UnsupportedCaseworkError))throw error;}
    }
    if(layout){
      const visual=input.images[layout.visualImage-1];
      if(!visual)throw modelError('MODEL_INVALID','Не удалось привязать размеры и фасады к исходному изображению.');
      if(shouldReadDrawerBank(observation,brief)&&!caseworkEvidence.views.length){
        try {
          const stack=await readObliqueDrawerBank({...input,text:brief},layout,caseworkEvidence.sizes,ctx);
          if(!stack)return {kind:'clarify',text:bodyOnly?'Отметьте лицевую плоскость выбранного корпуса или приложите крупный вид фасадов и зазоров между ними.':
            'Отметьте лицевую плоскость выбранной тумбы или приложите крупный вид её ящиков и основания.'};
          layout=stack;
        } catch(error){
          if(!isProviderError(error)||error.code!=='MODEL_INVALID')throw error;
          return {kind:'clarify',text:bodyOnly?'Пришлите крупный вид выбранного ряда, чтобы различить края ящиков и их захваты.':
            'Уточните границы ящиков и опоры выбранной тумбы отдельным крупным видом.'};
        }
      }
      if(!caseworkEvidence.views.length && needsOpenShelfReading(layout) && observation.overview) {
        layout=await readOpenShelfStructure({...input,text:brief},layout,ctx,observation.overview.quad,
          caseworkEvidence.sizes[observation.overview.image-1]);
      }
      layout=authoritativeLayout(layout.blocks.some(block=>block.drawerBank || block.shelfGrid)?layout:
        await refineFacadeLayout(layout,Buffer.from(visual.data,'base64'),caseworkEvidence.views,caseworkEvidence.notes,brief),caseworkEvidence);
    }
  }
  if(layout)return checkedCaseworkReview(input,brief,caseworkEvidence,layout,ctx,observation.kind==='cabinet'?observation:undefined,undefined,
    !explicit&&allBlocksDimensioned(layout,brief,caseworkEvidence));
  if(observation.kind==='other'&&observation.unresolved){
    if(!input.current&&!explicit&&completeOuterSize(brief,evidence)&&
       !(observation.recognizedKind==='cabinet'&&selectsLowerDrawerBank(brief)))return planWebTurn(input);
    return {kind:'clarify',text:observation.unresolved==='layout'
      ? 'На исходном виде не удалось уверенно разделить детали. Приложите более чёткий общий вид или перечислите видимые секции слева направо.'
      : 'На исходном фото изделие не видно целиком. Приложите общий вид, чтобы оценить габариты и взаимное положение деталей.'};
  }
  if((observation.kind==='cabinet'||namedCabinet)&&!specialty(brief,true))
    return {kind:'clarify',text:'Не удалось надёжно разделить фасады и открытые секции. Приложите более чёткий общий вид шкафа или перечислите секции слева направо.'};
  const recipe=await prepareDimensionRecipe(input,evidence,observation.subject,observation);
  if(recipe)return dimensionQuestion(recipe);
  if(!input.current&&!explicit&&completeOuterSize(brief,evidence))return planWebTurn(input);
  if(!input.current&&(observation.overview||Object.keys(explicitEnvelope(brief)).length)){
    const result=await prepareGeneralDimensionReview(input,evidence,observation);
    return result.draft?dimensionQuestion(result.draft,result.text):{kind:'clarify',text:result.text};
  }
  return {kind:'clarify',text:'Уточните, какую деталь на общем виде нужно оценить. Исходные фотографии сохранены.'};
}

async function designProfiledCasework(input: WebTurnInput, brief: string, sources: FastSources, ctx: StepContext,
  reviewing: boolean): Promise<WebTurnResult> {
  const declaredRoles = sources.roles.map(visualRole);
  const singleUnassignedView = declaredRoles.filter(role => role === undefined).length === 1 &&
    declaredRoles.every(role => !role || role === 'specification' || role === 'detail');
  const candidateRoles = declaredRoles.map(role => role ?? (singleUnassignedView ? 'appearance' : undefined));
  const known = candidateRoles.every(role => role !== undefined) && candidateRoles.includes('appearance') ?
    candidateRoles.map((role, i): RoleDeclaration => ({ image: i + 1, role: role! })) : undefined;
  const requiredSize = explicitEnvelope(brief);
  const authored = [brief, ...sources.notes.filter(note => note.role==='specification' && note.transcribed && !note.needsOriginal)
    .flatMap(note => note.requirements)].join('\n');
  const mounting = readConstructionInstructions(authored).mounting;
  const datum = readCaseworkMountDatum(authored);
  if (datum?.axis === 'hardware') return { kind: 'clarify',
    text: 'На какой отметке должен находиться низ корпуса? Для высоты крепежа можно указать также расстояние от низа до оси крепежа.',
    dimensionPrompt: { missing: ['elevation'], canEstimate: false } };
  const missing: ('width'|'height'|'depth'|'elevation')[] = completeOuterSize(brief,sources) ? [] :
    (['width','height','depth'] as const).filter(axis=>requiredSize[axis]===undefined);
  if (mounting?.support === 'wall' && !datum && mounting.floorElevationMm === undefined) missing.push('elevation');
  if (missing.length && !reviewing) {
    const names = { width:'ширину', height:'высоту', depth:'глубину с фасадом', elevation:'отметку низа от пола' };
    return { kind:'clarify', text:'Укажите ' + missing.map(axis=>names[axis]).join(', ') + ' или выберите оценку по фото.',
      dimensionPrompt:{missing,canEstimate:true} };
  }
  const overviewKey = checkpointKey('profiled_casework_overview', input.modelId ?? DEFAULT_WEB_MODEL, brief, candidateRoles,
    input.images.map(image=>[image.contentHash ?? createHash('sha256').update(image.data).digest('hex'), image.sourceImageNumber]),
    sources.sizes, notesText(sources.notes));
  let layout = readTurnCheckpoint(overviewKey, fastPerceptionSchema), evidence = sources;
  const measured = !reviewing && !missing.length ? await readMeasuredProfiledCasework({ ...input, text:brief }, sources, ctx,
    {roles:known,prior:layout,authored}) : undefined;
  if(measured)layout=measured.layout;
  if (!layout) {
    try {
      const packet = await perceivePacket({ ...input, text: brief }, sources, ctx, true, undefined, known);
      layout = packet.layout;
      evidence = { ...sources, notes: packet.notes };
    } catch (error) {
      if (error instanceof UnsupportedCaseworkError) return planWebTurn(input);
      if (isProviderError(error) && error.code==='MODEL_INVALID') return { kind:'clarify',
        text:'Из общего вида не удалось надёжно выделить корпус. Укажите целевой снимок или приложите общий вид изделия.' };
      throw error;
    }
    const selected=selectProfiledCaseworkTarget(layout,brief,authored,input.text);
    if(!selected)return {kind:'clarify',text:profiledCaseworkTargetQuestion(layout)};
    layout=selected;
    await saveTurnCheckpoint(overviewKey, layout);
  }
  const observation:Awaited<ReturnType<typeof readProfiledFrontDetails>> = measured ??
    await readProfiledFrontDetails({ ...input, text: brief }, layout, evidence.sizes, evidence.notes, ctx);
  if (!observation.details) return {kind:'clarify',text:observation.question ?? 'Уточните расположение рельефа на фасаде.'};
  const { features } = observation.details, [block] = layout.blocks;
  const constructionKey = checkpointKey('profiled_casework_construction', overviewKey, observation.details, 'profiled-source-ownership-v8');
  let shape = readTurnCheckpoint(constructionKey, fastPerceptionSchema);
  if (!shape) {
    shape = structuredClone(layout);
    shape.blocks[0].profiledFront = observation.details;
    const proposedCorner=shape.blocks[0].frontCorners, plane=observation.details.facadeQuad;
    const sourceImage=observation.details.image-1;
    if (proposedCorner?.kind==='front-to-side' && proposedCorner.evidence!=='brief' && proposedCorner.radiusMm===undefined &&
      !readConstructionInstructions(authored).frontCorners && plane && evidence.sizes[sourceImage] && input.images[sourceImage]) {
      const straight=await squareProfiledReturns(Buffer.from(input.images[sourceImage].data,'base64'),block.bbox,plane,evidence.sizes[sourceImage]);
      if(straight.length){
        const remaining=proposedCorner.sides?.filter(side=>!straight.includes(side));
        if(remaining?.length)proposedCorner.sides=remaining;
        else delete shape.blocks[0].frontCorners;
      }
    }
    if(!shape.blocks[0].name)shape.blocks[0].name=/тумб/iu.test(brief)?'Тумба':/консол/iu.test(brief)?'Консоль':
      /комод/iu.test(brief)?'Комод':/шкаф/iu.test(brief)?'Шкаф':'Изделие';
    const family=features.kind==='drawers'?'drawer':'door';
    const verified=[brief,...evidence.notes.filter(note=>note.role==='specification'&&note.transcribed&&!note.needsOriginal)
      .flatMap(note=>note.requirements)].join('\n');
    shape.blocks[0]=frontalProfileFields(shape.blocks[0],evidence.sizes[sourceImage],verified);
    const mixed=hasOtherFrontFields(shape.blocks[0],family)&&!completesProfiledDrawerRow(shape.blocks[0],evidence.sizes[sourceImage],verified);
    if(!mixed)
      shape.blocks[0].faces = [{kind:family,count:features.count,repeat:features.arrangement,bbox:block.bbox}];
    const [left,top,right,bottom]=block.bbox, gapX=(right-left)*.12,gapY=(bottom-top)*.12;
    const accessoryTerms={light:/подсветк|светильник|ламп/iu,shelf:/полк|полок/iu,panel:/панел|облицовк/iu,slats:/рейк|реечн/iu,
      mirror:/зеркал/iu,hooks:/крюч/iu,seat:/сидень|седушк/iu};
    // The declared item owns its shell and hardware. Remote fixtures in the same room are separate observations.
    const byId=new Map(shape.accessories.map(a=>[a.id,a]));
    const requestedParts=new Set<string>();
    for(const part of shape.accessories)if(accessoryTerms[part.kind].test(authored)){
      let id:string|undefined=part.id;
      while(id&&byId.has(id)&&!requestedParts.has(id)){requestedParts.add(id);id=byId.get(id)?.parentId;}
    }
    const attached=new Set([block.id]);
    const candidates=shape.accessories.filter(part=>{
      const [x0,y0,x1,y1]=part.bbox;
      if(requestedParts.has(part.id))return true;
      const w=x1-x0,h=y1-y0, intersection=Math.max(0,Math.min(x1,right)-Math.max(x0,left))*
        Math.max(0,Math.min(y1,bottom)-Math.max(y0,top));
      const roomSurface=(h>2*(bottom-top)||w>2*(right-left)) && intersection<w*h*.45;
      // Proximity and a guessed parent cannot mount a separate piece of furniture to the case.
      // Parts called for in the brief were retained above, including separate wall-mounted pieces.
      const attributed=intersection>=Math.min(w*h,(right-left)*(bottom-top))*.08 ||
        !!part.pocketId && !!block.pockets?.some(pocket=>pocket.id===part.pocketId) ||
        /(?:прикрепл[её]н|закрепл[её]н|крепится|примыкает|соедин[её]н)\p{L}*\s+(?:к|с|на)\s+(?:корпус|боковин|фасад)/iu.test(part.basis??'');
      return attributed && !roomSurface && !(x1<left-gapX||x0>right+gapX||y1<top-gapY||y0>bottom+gapY);
    });
    for(let depth=0;depth<candidates.length;depth++){
      const n=attached.size;
      for(const part of candidates)if(attached.has(part.parentId))attached.add(part.id);
      if(attached.size===n)break;
    }
    shape.accessories=candidates.filter(part=>attached.has(part.id));
    if (!mixed && shape.inventory) shape.inventory = { ...shape.inventory, drawers: features.kind==='drawers' ? features.count : 0 };
    // Confirmed construction features are persisted independently of any final size approval.
    await saveTurnCheckpoint(constructionKey, shape);
  }
  if (reviewing || missing.length) return checkedCaseworkReview(input,brief,evidence,shape,ctx,undefined,
    'Проверьте размеры корпуса и монтажную отметку. Фасадные пояса и ручки перенесены с крупных фрагментов.');
  const caseworkSource = { layout:applyConstructionInstructions(authoritativeLayout(shape,evidence),brief),
    brief, requestText:input.text, notes:evidence.notes, views:evidence.views,depthDatum:'closed-panels' as const };
  try {
    const result=compileFastCasework(caseworkSource);
    const model=compileScene(result.spec), body=result.spec.modules[0], overall=model.bounds.max[2]-model.bounds.min[2];
    const mm=(value:number)=>Number(value.toFixed(1)).toLocaleString('ru-RU');
    const moving=features.kind==='drawers'?'Выдвижных ящиков':'Распашных створок';
    const runnerNote=result.spec.assumptions.find(note=>note.startsWith('По ТЗ')&&note.includes('комплект')&&note.includes('направляющих BLUM.'));
    const notes=[body.name+' · '+[body.width,body.height,body.depth].map(mm).join(' × ')+' мм.',
      ...(body.y>0?['Низ корпуса — '+mm(body.y)+' мм от пола.']:[]),
      moving+' с фрезеровкой — '+features.count+'. Поясов на каждом выбранном фасаде — '+features.relief.rings+'.',
      ...(overall>body.depth+.1?['Полная глубина с фурнитурой — '+mm(overall)+' мм.']:[]),
      ...(runnerNote?[runnerNote]:[])];
    return { kind:'propose',execution:'fast-casework',caseworkSource,spec:result.spec,
      text:notes.join('\n') };
  } catch (error) {
    if (isProviderError(error) && error.code==='MODEL_INVALID') return {kind:'clarify',text:error.message};
    throw error;
  }
}

async function changeConstruction(input:WebTurnInput){
  return editCaseworkConstruction(input,async()=>{
    const sizes=await fastPerceptionImageSizes(input);
    const source=input.caseworkSource!;
    const sources={...emptyDimensionSources(),sizes,notes:[...(source.notes??[])]};
    const deadline=(input.modelId??DEFAULT_WEB_MODEL)===DEFAULT_WEB_MODEL?Infinity:Date.now()+90_000;
    const ctx=createStepContext(input.modelId,input.sessionId??randomUUID(),deadline,input.onActivity);
    const text='Сверь конструкцию с исходными фотографиями. Наружные габариты уже приняты. Исследуй монтаж, участки контакта, края, профиль и плоскости глубины в запрошенных местах.\n'+
      'Текущая мебель: '+input.current!.name+'. Изменение: '+input.text;
    const named=readConstructionInstructions(input.text);
    const unresolved=!(named.pulls.length||named.frontCorners||named.mounting||named.pocket);
    const found=await recognizeDimensions({...input,text,history:[]},sources,ctx,'construction',unresolved);
    return asCaseworkPhotoObservation(found.observation,found.sources.sizes,input.text,found.sources.notes);
  });
}

async function reviseDraftConstruction(input:WebTurnInput,draft:DimensionReviewDraft):Promise<WebTurnResult|undefined>{
  const s=draft.snapshot;
  if(s.kind!=='casework'||s.measuredHandle||!requestsCaseworkConstruction(input.text))return;
  const source=reviewedCaseworkInput(draft);
  const result=await changeConstruction({...input,current:compileFastCasework(source).spec,caseworkSource:source});
  if(!result)return;
  if(result.kind!=='propose'||!result.caseworkSource)return result;
  const layout=result.caseworkSource.layout;
  const keepBindings=s.bindings.filter(b=>b.kind==='block'||layout.accessories.some(p=>p.id===b.id));
  const removed=new Set(s.bindings.filter(b=>!keepBindings.includes(b)).map(b=>b.row));
  const retained=draft.groups.map(g=>({...g,dimensions:g.dimensions.filter(row=>!removed.has(row.id))})).filter(g=>g.dimensions.length);
  const newSize=explicitEnvelope(result.caseworkSource.requestText??'');
  const product=retained.find(group=>group.id==='product');
  const changes=(['width','height','depth'] as const).flatMap(axis=>{
    const row=product?.dimensions.find(d=>d.id===axis),mm=newSize[axis];
    return row&&mm!==undefined&&Math.abs(mm-row.valueMm)>.1?[{id:axis,valueMm:mm,source:'user' as const,basis:'Новый наружный размер указан в поправке.'}]:[];
  });
  const updated={...draft,groups:applyDimensionCorrections(retained,changes),snapshot:{...s,layout,bindings:keepBindings,brief:result.caseworkSource.brief}};
  buildReviewedCasework(updated);
  return dimensionQuestion(updated,result.text+'\nПодходят ли конструкция и размеры для построения?',result.execution==='local-parameters');
}

async function repairReferenceAssembly(input: WebTurnInput): Promise<WebTurnResult | undefined> {
  if (!input.current || !requestsReferenceRepair(input.text) || asksForInformation(input.text)) return;
  const brief = input.caseworkSource?.brief ?? userBrief(input);
  const target = [input.current.name, brief, input.text].join('\n');
  const saved = input.revisionCompound;
  if ((!saved && !(mentionsCompoundDesk(target) || legacyCompoundCandidate(target))) || describesKitchen(target)) return;
  if (!input.images.length) return { kind: 'clarify', text:
    'Прикрепите общий вид изделия, чтобы сверить отсутствующий узел и его положение.' };
  const priorImage = saved ? input.images[saved.evidence.image - 1] : undefined;
  if (saved && priorImage?.contentHash === saved.sourceHash &&
      input.images.every(image => image.source === 'project') && !/\d+(?:[.,]\d+)?\s*(?:мм|см|mm|cm)/iu.test(input.text)) {
    return buildCompoundPhoto({
      groups: compoundDimensions(saved),
      snapshot: { kind: 'compound', plan: saved, brief, notes: [], imageSizes: [] },
    }, input.previousScene ?? compileScene(input.current));
  }
  const sources = await collectFastSources(input);
  const ctx = createStepContext(input.modelId, input.sessionId ?? randomUUID(), Infinity, input.onActivity);
  const description = [brief, 'Замечание к текущей редакции. ' + input.text].join('\n');
  const found = await recognizeDimensions({ ...input, text: description }, sources, ctx, 'dimensions', false, 'required');
  if (found.observation.kind !== 'compound') return { kind: 'clarify', text:
    'На этом кадре не удалось разделить нужные узлы. Покажите общий вид, где видны их границы и место соединения.' };
  return designCompound(input, description, found.sources, found.observation, true);
}

/** Public web entry point. Dimension approval resumes from the server's frozen observation. */
export async function designWebFurniture(requested: WebTurnInput): Promise<WebTurnResult> {
  if(requested.dimensionReview && requested.dimensionReview.action!=='prepare'){
    const {action,draft}=requested.dimensionReview;
    if(action==='revise'&&draft){
      const structural=await reviseDraftConstruction(requested,draft);
      if(structural)return structural;
    }
    return answerDimensionReview(requested,async input=>{
      const sources=await collectFastSources(input);
      const ctx=createStepContext(input.modelId,input.sessionId??randomUUID(),Infinity,input.onActivity);
      return recognizeDimensions(input,sources,ctx);
    });
  }
  const input = resolveRetry(requested);
  if (input.current && input.revisionId && !input.dimensionReview) {
    const decision = await planSemanticRevision(input);
    if (decision.kind !== 'new-product') return decision;
    const submitted = input.images.filter(image => image.source === 'current');
    const built = await designWebFurniture({
      text: decision.text, current: null, history: [], images: submitted.length ? submitted : input.images,
      modelId: input.modelId, sessionId: input.sessionId, resume: input.resume, onActivity: input.onActivity,
    });
    return { ...built, newProduct: true };
  }
  if (!input.current && input.previousCompoundReading && input.images.length) return resolveSavedCompoundScale(input, userBrief(input));
  if (input.current && input.revisionCompound && hasWrittenDeskUnderframe(input.text)) {
    const saved = input.revisionCompound;
    const image = input.images.findIndex(item => item.contentHash === saved.sourceHash);
    if (image < 0) return { kind:'clarify', text:'Для правки подстолья нужен исходный вид, по которому были посчитаны ножки и ребро.' };
    const repaired = repairStoredDeskUnderframe(saved, image + 1);
    if (!repaired) return { kind:'clarify', text:'Покажите торцевой вид опоры: нужны две отдельные точки на полу и место, где ножки входят в ребро.' };
    const draft: DimensionReviewDraft = { groups: compoundDimensions(repaired),
      snapshot: { kind:'compound', plan:repaired, brief:input.text, notes:[], imageSizes:input.images.map(() => repaired.evidence.imageSize) } };
    const checked = buildCompoundPhoto(draft, input.previousScene ?? compileScene(input.current));
    return checked.kind === 'propose' ? { ...checked,
      text:'Пересобрал подстолье. Ребро проходит по середине глубины. Две нижние ножки опираются в ребро. Отдельные верхние опоры примыкают к столешнице.' } : checked;
  }
  // A named catalogue assembly already supplies dimensions, mechanisms and manufacturing geometry.
  // A custom dimension or construction request still goes through the normal planner.
  if(!input.current && !input.images.length && /\bround-drawer-430\b/u.test(input.text) && /библиотечн|эталон|по\s+инженерному\s+рецепту/iu.test(input.text) &&
    !/измен|вместо|добав|замени|перекрас|скругли|передвин|увелич|уменьши/iu.test(input.text) &&
    [...input.text.replaceAll('round-drawer-430','').matchAll(/\d+(?:[.,]\d+)?/gu)].every(m=>[430,440].includes(Number(m[0])))){
    const spec=webSpecSchema.parse({version:1,name:'Круглая тумба PERO',modules:[],panels:[],assemblies:[{
      id:'round-cabinet',template:'round-drawer-430',name:'Круглая тумба PERO',configuration:/открыт|выдвинут/iu.test(input.text)?'open':'closed',
    }]});
    return {kind:'propose',spec,execution:'local-parameters',text:'Круглая тумба Ø430 × 440 мм собрана по библиотечному рецепту. Гнутый фасад и стальной лоток открываются одним ящиком.'};
  }
  if (input.current && requestsReferenceRepair(input.text) && !asksForInformation(input.text)) {
    const images = input.images.some(image => image.source === 'current') ? input.images.filter(image => image.source === 'current') : input.images;
    const edit = { ...input, images };
    const repair = await repairReferenceAssembly(edit);
    if (repair) return repair;
    return planWebTurn(edit);
  }
  const scopedEdit=applyCurrentEdit(input);
  if(scopedEdit)return scopedEdit;
  const casterEdit=await editPhotoCasters(input);
  if(casterEdit)return casterEdit;
  const structural=await changeConstruction(input);
  if(structural)return structural;
  const componentRequest=!!input.current && isExistingComponentDimensionRequest(input);
  const reviewing=input.dimensionReview?.action==='prepare' || requestsDimensionEstimate(input.text) || componentRequest;
  if(componentRequest){
    const draft=reviewExistingComponent(input);
    return draft?dimensionQuestion(draft,undefined,true):{kind:'clarify',text:'Уточните элемент в текущей модели: укажите его название или секцию и нужный размер.'};
  }
  const local = !reviewing && applyFastCabinetEdit(input);
  if (local) {
    input.onActivity?.({ stage: 'validation', title: 'Проверил параметры и детали текущей редакции' });
    return { ...local, execution: 'local-parameters' };
  }
  const brief = userBrief(input);
  if(reviewing && input.current && !input.images.some(im=>im.source==='current')){
    const existing=await prepareDimensionRecipe(input,emptyDimensionSources(),input.current.name);
    if(existing)return dimensionQuestion(existing,undefined,true);
  }
  if (!reviewing && (input.current || asksForInformation(input.text))) return planWebTurn(requested);
  if (!reviewing && describesKitchen(brief)) return planWebTurn(requested);
  if(reviewing&&!input.current&&!input.dimensionReview&&input.images.length&&
    input.images.every(image=>image.source==='project')&&describesKitchen(brief)&&!asksForInformation(input.text))
    return planWebTurn({...input,text:brief,history:[]});
  const numeric = parameterCabinet(input);
  if (numeric && !reviewing) return numeric;
  if (!input.images.length && !reviewing && (completeOuterSize(brief,emptyDimensionSources()) ||
      !casework.test(brief) && !specialty(brief) && !furnitureRecipe.test(brief))) return planWebTurn(requested);

  input.onActivity?.({ stage: 'reference', title: 'Читаю размеры и комплектование из исходных файлов' });
  const sources = input.images.length?await collectFastSources(input):emptyDimensionSources();
  const ctx = createStepContext(input.modelId, input.sessionId ?? randomUUID(), Infinity, input.onActivity);
  const compoundRequested = input.images.length > 0 && !input.current && !sources.views.length &&
    !describesKitchen(brief) && requestsCompoundPhotoLayout(brief);
  if(!reviewing && !compoundRequested){
    const elevation=await flatCabinetElevation(input,sources,ctx);
    if(elevation)return elevation;
    const shelving=await designNamedOpenShelf(input,sources,ctx);
    if(shelving)return shelving;
  }
  for(const [i,role] of sources.roles.entries()){
    if(role!=='specification'||sources.notes.some(n=>n.image===i+1&&n.transcribed&&!n.needsOriginal))continue;
    if(!/материал|фурнитур|технич|спецификац|наполнени|ведомост|характеристик|specification/iu.test(brief+' '+(input.images[i].name??'')))continue;
    const lines=await readTechnicalCard(input.images[i],i+1,ctx);
    if(!lines?.length)continue;
    const requirements=cleanCardLines(lines);
    sources.notes=sources.notes.filter(n=>n.image!==i+1);
    sources.notes.push({image:i+1,role,subject:'Карточка изделия',requirements,measured:[],layout:[],uncertainty:[],transcribed:true,
      ...(lines.some(s=>/\[(?:\.{3}|неразборчиво)\]/iu.test(s))&&{needsOriginal:true})});
    sources.hints.push({image:i+1,text:requirements.join('\n')});
  }
  if (compoundRequested) return estimateDimensions(input, brief, sources, ctx, reviewing);
  const literal = [brief, ...sources.notes.flatMap(note => [note.subject, ...note.requirements]), ...input.images.map(image => image.name ?? '')].join('\n');
  if(!input.current && input.images.length && !describesKitchen(literal) && (casework.test(literal) || furnitureRecipe.test(literal)) &&
    decorativeFacadeRequested([brief,...sources.notes.filter(note=>note.role==='specification'&&note.transcribed&&!note.needsOriginal)
      .flatMap(note=>note.requirements)].join('\n')))
    return designProfiledCasework(input,brief,sources,ctx,reviewing);
  const measured=completeOuterSize(brief,sources);
  const pureCabinetPhoto=(!input.modelId||input.modelId===DEFAULT_WEB_MODEL)&&input.images.length>0&&casework.test(literal)&&
    (sources.roles.includes('appearance') || /фото|референс|визуализаци|рендер/iu.test(brief)&&!/черт[её]ж|размерн\p{L}*\s+(?:вид|эскиз)/iu.test(brief))&&
    !sources.roles.includes('layout')&&!sources.views.length&&
    (!specialty(literal)||supportedCabinetDetails(brief));
  if(reviewing || isSlatPartition(literal,sources.notes) ||
    measured && pureCabinetPhoto ||
    (!measured && (!input.images.length || !sources.views.length && !sources.roles.includes('layout')))){
    return estimateDimensions(input,brief,sources,ctx,reviewing);
  }
  if (specialty(literal)&&!supportedCabinetDetails(literal)) return planWebTurn(requested);
  const drawingFacades = casework.test(literal) ? await readDrawingFacadeEvidence(input, sources, brief) : undefined;
  const refine = async (observation: FastPerception, notes: SourceNote[], photoViews = sources.views, preserveUnlocatedPulls=false) => {
    const perception = drawingFacades ? reconcileDrawingFacades(observation, drawingFacades, brief) : observation;
    const original = input.images[perception.visualImage - 1];
    if (!original) throw modelError('MODEL_INVALID', 'Не удалось привязать фасадную разметку к исходному изображению.');
    input.onActivity?.({ stage: 'validation', title: 'Сверяю грани шкафа с исходным видом и подписями' });
    const explicit = structuredClone(perception);
    reconcileNamedMirrorFacades(explicit,brief,notes,preserveUnlocatedPulls);
    return authoritativeLayout(await refineFacadeLayout(explicit, Buffer.from(original.data, 'base64'), photoViews, notes,brief), sources);
  };
  const sourceFor = (layout: FastPerception, notes: SourceNote[], views = sources.views, closurePlacement?: 'measured-slots') => ({
    layout:applyConstructionInstructions(layout,brief,{checkPhotographedDoorPulls:true}), views, brief, requestText:input.text, notes,
    ...(closurePlacement && {closurePlacement}),
    depthDatum:resolveCaseworkDepthDatum(brief,input.text,explicitEnvelope(input.text).depth!==undefined?'closed-panels':undefined),
  });
  const compile = (layout: FastPerception, notes: SourceNote[], views = sources.views, closurePlacement?: 'measured-slots') => {
    const caseworkSource = sourceFor(layout, notes, views, closurePlacement);
    const result = compileFastCasework(caseworkSource);
    if (drawingFacades) result.checks.push(verifyDrawingFacades(compileScene(result.spec), drawingFacades, brief));
    return {...result,caseworkSource};
  };
  const finish = (result: ReturnType<typeof compile>): WebTurnResult => {
    const allUnitsMeasured = result.caseworkSource.layout.blocks.length > 1 && result.caseworkSource.layout.blocks.length === sources.views.length &&
      sources.views.every(view => view.depthMm !== undefined);
    const dimensions = allUnitsMeasured ? 'Размеры отдельных изделий по чертежу — ' + sources.views.map(view =>
      [view.widthMm, view.heightMm, view.depthMm].join(' × ') + ' мм').join(' и ') + '.' : undefined;
    return { kind: 'propose', execution: 'fast-casework', spec: result.spec, caseworkSource:result.caseworkSource, text: [dimensions,
      builtCaseworkMessage(result.spec, !allUnitsMeasured),
      ...(drawingFacades ? ['Распашных створок на чертеже №' + drawingFacades.image + ' и в модели — ' + drawingFacades.leaves.length + '.'] : []),
      ...(result.checks.length ? ['Проверено размеров и количеств — '+result.checks.length+'.'] : []),
      ...result.unresolved,
    ].filter(Boolean).join('\n') };
  };
  const turn = { ...input, text: brief };
  const focused = !drawingFacades && casework.test(literal) ? await readMeasuredCaseworkPhoto(turn, sources, ctx) : undefined;
  if (focused) {
    const notes = localDrawingNotes(sources);
    try {
      const shaped = await refine(focused.layout, notes, focused.views, !!focused.pendingPulls);
      const { layout, candidates } = photoAccessoryMembership(shaped, brief, notes);
      if (!candidates.length && allBlocksDimensioned(layout, brief, sources)) {
        if (!focused.pendingPulls) return finish(compile(layout, notes, focused.views, 'measured-slots'));
        const draft = prepareMeasuredHandleReview(sourceFor(layout, notes, focused.views, 'measured-slots'), sources, focused.pendingPulls);
        if (draft?.snapshot.kind === 'casework' && draft.snapshot.measuredHandle)
          return dimensionQuestion(draft, measuredHandleQuestion(draft.snapshot.measuredHandle));
      }
    } catch (error) {
      if (isMeasuredBoardConflict(error)) return { kind: 'clarify', execution: 'fast-casework', text: error.message };
      if (!(isProviderError(error) && error.code === 'MODEL_INVALID') && !cadSchemaDiagnostic(error)) throw error;
    }
    if (focused.pendingPulls)
      return { kind: 'clarify', execution: 'fast-casework', text: 'Пришлите крупный план стыка, на котором видны обе кромки створок и места крепления ручек.' };
  }
  let packet;
  try {
    packet = await perceivePacket(turn, sources, ctx, !casework.test(literal) && !sources.views.length, drawingFacades);
  } catch (error) {
    if (error instanceof UnsupportedCaseworkError) return measured?planWebTurn(requested):estimateDimensions(input,brief,sources,ctx,false);
    if(error instanceof Error&&'unitOwnershipQuestion' in error)return {kind:'clarify',execution:'fast-casework',text:error.message};
    throw error;
  }
  if (packet.layout.blocks.some(block => specialty(block.name ?? ''))&&!supportedCabinetDetails(literal)) return planWebTurn(requested);
  const shaped = await refine(packet.layout, packet.notes);
  if(!allBlocksDimensioned(shaped,brief,sources))
    return estimateDimensions(input,brief,{...sources,notes:packet.notes},ctx,false,shaped);
  const membership=await reviewAccessoryPlacement(input,brief,{...sources,notes:packet.notes},shaped,ctx);
  const layout=membership.layout;
  let result;
  try {
    result = compile(layout, packet.notes);
  } catch (error) {
    if (isMeasuredBoardConflict(error)) return { kind: 'clarify', execution: 'fast-casework', text: error.message };
    if (!isProviderError(error) || error.code !== 'MODEL_INVALID') throw error;
    input.onActivity?.({ stage: 'validation', title: 'Проверяю недостающие размеры и комплектацию', detail: error.message.slice(0, 240) });
    if (!sources.views.length && /укажите наружные ширину и высоту/u.test(error.message))
      return estimateDimensions(input,brief,{...sources,notes:packet.notes},ctx,false,layout);
    try {
      if (membership.reviewed || !packet.correctAppearance || !correctableAppearance(error.message)) throw error;
      input.onActivity?.({ stage: 'review', title: 'Уточняю обнаруженное расхождение по исходному виду' });
      result = compile(await refine(await packet.correctAppearance(error.message, layout), packet.notes), packet.notes);
    } catch (failure) {
      if (isMeasuredBoardConflict(failure)) return { kind: 'clarify', execution: 'fast-casework', text: failure.message };
      const text = unresolvedFacadeRow(failure) ?? (isProviderError(failure) && failure.code==='MODEL_INVALID' &&
        'observationIssue' in failure ? unresolvedFacadeRow(error) : undefined);
      if (text) return { kind: 'clarify', execution: 'fast-casework', text };
      throw failure;
    }
  }
  return finish(result);
}
