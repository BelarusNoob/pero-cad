import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { explicitEnvelope } from './dimensions.js';
import { refineFacadeLayout } from './fast-appearance.js';
import { repairAppearanceOnOriginal } from './fast-appearance-repair.js';
import { applyFastCabinetEdit } from './fast-cabinet-edit.js';
import { editCaseworkConstruction, requestsCaseworkConstruction } from './casework-construction-edit.js';
import { applyConstructionInstructions, bodyReturnSketchNote, bodyReturnUnknownNote, drawerTopSketchNote, readConstructionInstructions } from './construction-evidence.js';
import { photoMountingQuestion } from './fast-appearance-mount.js';
import { partlyConfirmedPocket, unconfirmedPocket } from './fast-casework-niche-opening.js';
import { compileFastCasework, reconcilePhotoCaseworkLayout } from './fast-casework.js';
import { underSeatDrawerAssumptions } from './fast-casework-observation.js';
import { drawingFacadeInstructions, readDrawingFacadeEvidence, reconcileDrawingFacades, verifyDrawingFacades,
  type DrawingFacadeEvidence } from './fast-drawing-facades.js';
import { compactDrawingSources, perceiveDrawingCasework } from './fast-drawing-perception.js';
import { fastPerceptionImageSizes, perceiveCasework, UnsupportedCaseworkError, type FastPerception, type FastPerceptionOptions } from './fast-perception.js';
import { cleanCardLines, collectFastSources, type FastSources } from './fast-sources.js';
import { readTechnicalCard } from './reference-card.js';
import { DEFAULT_WEB_MODEL } from './model-catalog.js';
import { isProviderError, isProviderInputLimit } from './model-limit.js';
import { createStepContext, type StepContext } from './model-steps.js';
import { planWebTurn, type WebTurnInput, type WebTurnResult } from './planner.js';
import { asksForInformation, describesKitchen, notesText, resolveRetry, userBrief, type SourceNote } from './reference-context.js';
import { compileScene } from './scene.js';
import { builtCaseworkMessage } from './casework-chat.js';
import { calibrateCabinetPhoto } from './photo-cabinet-frame.js';
import { requestedProductDimensions } from './reference-measurements.js';
import { completeSourceNotes, referencesFitInline } from './source-delivery.js';
import { modelError, webSpecSchema } from './spec.js';
import { specifiedStorageInventory } from './storage-inventory.js';
import { storageOrder } from './storage-order.js';
import { requestsDimensionEstimate, completeOuterSize, allBlocksDimensioned, isSlatPartition, prepareCaseworkDimensions, buildReviewedCasework, reviewedCaseworkInput, caseworkObservationNotes, textCaseworkLayout, emptyDimensionSources } from './dimension-casework.js';
import { applyDimensionCorrections } from './dimension-review-edits.js';
import type { DimensionReviewDraft } from './dimension-review-types.js';
import { answerDimensionReview, dimensionQuestion } from './dimension-review.js';
import { reviewExistingComponent, isExistingComponentDimensionRequest } from './dimension-existing.js';
import { prepareGeneralDimensionReview } from './dimension-general.js';
import { prepareDimensionRecipe } from './dimension-recipe.js';
import { asCaseworkPhotoObservation, perceivePhotoDimensions, type PhotoDimensionPerception } from './photo-dimension-perception.js';
import { proposeSlatPartitionDimensions, compileSlatPartition } from './slat-partition.js';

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
    if (role === 'drawing') return sources.views.some(view => view.image === image && view.widthMm > 0 && view.heightMm > 0 && view.columns.length);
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
    requestFormat: go ? 'json' : 'text', responseFormat: go ? 'json' : 'tool',
    ...(useKnown && { purpose: 'appearance-only', knownSources: known,
      ...(distinctSheet && { knownUnitCount: sources.views.length }) }) };
}

type PerceivedPacket = { layout: FastPerception; notes: SourceNote[];
  correctAppearance?: (problem: string, previous: FastPerception) => Promise<FastPerception> };

function ambiguousFacadeLayout(message:string) {
  return /количество и положение фасадов|для разных фасадов в одном ряду|горизонтальный ряд не помещается|ось повторения открытых/iu.test(message);
}
function correctableAppearance(message: string) {
  if (/^Нужна локальная сверка фасадов\.|^По карточке требуется (?:реечная панель|настенная полка)\./u.test(message)) return true;
  return /^Комплектация · (?:Выдвижные ящики|Откидные фасады|Зеркальные двери|Настенные зеркала|Крючки|Створки) по заданию/u.test(message) ||
    ambiguousFacadeLayout(message) || /видимый фасад не сопоставлен|настенная полка выходит|зеркало выходит за границу опорной панели|ряд крючков выходит за заданную область/iu.test(message);
}

async function rereadAppearance(input: WebTurnInput, sources: FastSources, ctx: StepContext, notes: SourceNote[],
  previous: FastPerception, problem: string) {
  return repairAppearanceOnOriginal(input, sources.sizes[previous.visualImage - 1], ctx, notes, previous, problem);
}

async function perceivePacket(input: WebTurnInput, sources: FastSources, ctx: StepContext, neutral: boolean,
  drawingFacades?: DrawingFacadeEvidence): Promise<PerceivedPacket> {
  const local = localDrawingNotes(sources);
  if (drawingFacades && completeOuterSize(input.text, sources) && referencesFitInline(input, [drawingFacades.image])) {
    const roles = compactDrawingSources(input, sources, drawingFacades);
    if (roles) return { layout: await perceiveDrawingCasework(input, sources, drawingFacades, roles, ctx), notes: local };
  }
  const opts = { ...providerOptions(input, sources, drawingFacades ? undefined : locallyReadPacket(sources, input)), allowUnsupported: neutral };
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
      return perceiveCasework(request, validationRetry, options);
    }
  };
  if (referencesFitInline(input, active)) {
    try {
      const layout = await send(directed, opts);
      const correctAppearance: PerceivedPacket['correctAppearance'] = !repaired && opts.responseFormat === 'json'
        ? (problem, previous) => rereadAppearance(input, sources, ctx, local, previous, problem) : undefined;
      return { layout, notes: local, correctAppearance };
    }
    catch (error) { if (!isProviderInputLimit(error)) throw error; }
  }
  const compact = await smallerImages(directed, sources, active);
  if (compact) {
    try { return { layout: await send(compact.input, { ...opts, imageSizes: compact.imageSizes }), notes: local }; }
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
  const settings: PacketOptions = { ...providerOptions(final, sources), ocr: [], imageSizes: [sources.sizes[image - 1]], allowUnsupported: neutral };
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

async function recognizeDimensions(input:WebTurnInput,sources:FastSources,ctx:StepContext,purpose:'dimensions'|'construction'='dimensions',reviewConstruction=true) {
  const positions=allPositions(input);
  const options = { ocr:sources.hints,responseFormat:(purpose==='construction'?'tool':!input.modelId||input.modelId===DEFAULT_WEB_MODEL?'json':'tool') as 'json'|'tool',
    purpose,constructionNotes:sources.notes,reviewConstruction,...(purpose==='construction'&&{retryInvalid:false,scaleCloseup:false}) };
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
  const observation:PhotoDimensionPerception={...result,sources:notes.map(note=>({image:note.image,role:sourcesByImage.get(note.image)??visualRole(note.role)??'other'})),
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

async function checkedCaseworkReview(input: WebTurnInput, brief: string, sources: FastSources, layout: FastPerception, ctx: StepContext,
  observation?: Extract<PhotoDimensionPerception, { kind: 'cabinet' }>, wording?: string, publishMeasured=false):Promise<WebTurnResult> {
  const proof = input.images.length ? await readDrawingFacadeEvidence(input, sources, brief) : undefined;
  const verify = (shape: FastPerception): { draft: DimensionReviewDraft; built:ReturnType<typeof buildReviewedCasework>; message?:string; confirmLayout:boolean } | { problem: string } => {
    try {
      const corrected = proof ? reconcileDrawingFacades(shape, proof, brief) : shape;
      const observed = input.images.length ? reconcilePhotoCaseworkLayout(
        applyConstructionInstructions(corrected,brief,{checkPhotographedDoorPulls:true}), brief, sources.notes,{views:sources.views}) : corrected;
      const draft = prepareCaseworkDimensions(observed, brief, sources, observation);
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
        if(b?.mounting?.support==='wall')notes.push('Корпус подвесной. Крепление к стене требует данных об основании.');
        if(built.spec.panels.some(panel=>panel.name==='Задняя стенка кармана'))notes.push('В облицовке предусмотрен карман с углублённой задней стенкой.');
        notes.push(...built.spec.assumptions.filter(note=>note===unconfirmedPocket||note===partlyConfirmedPocket));
        const offeredDrawer = observed.blocks.some(block=>block.faces.some(face=>face.pull?.basis===drawerTopSketchNote));
        const offeredRadius = built.spec.assumptions.includes(bodyReturnSketchNote);
        const height = draft.groups.find(group=>group.id==='product')?.dimensions.find(row=>row.id==='height')?.valueMm;
        const mounting = photoMountingQuestion(observed,height);
        if(offeredDrawer)notes.push(drawerTopSketchNote);
        if(offeredRadius)notes.push(bodyReturnSketchNote);
        if(mounting)notes.push(mounting);
        notes.push(...caseworkObservationNotes(observed,observation).filter(note=>
          !(offeredRadius && note===bodyReturnUnknownNote) && !(mounting && /тип опоры|уточните монтаж/iu.test(note))));
      }
      return { draft,built,confirmLayout:unmarked.length>0,message:notes.length ? [...new Set(notes),wording??'Подходят ли конструкция и размеры для построения?'].join('\n') : wording };
    } catch (error) {
      if (isProviderError(error) && error.code !== 'MODEL_INVALID') throw error;
      return { problem: error instanceof Error ? error.message : 'Габариты и наполнение корпуса несовместимы.' };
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
  if (original && (!observation?.visualRecheckUsed || ambiguousFacadeLayout(problem)) &&
      (!input.modelId || input.modelId === DEFAULT_WEB_MODEL) && correctableAppearance(problem)) {
    input.onActivity?.({ stage: 'review', title: 'Сверяю комплектование эскиза с исходным видом' });
    try {
      const corrected = await rereadAppearance(input, sources, ctx, sources.notes, layout, problem + '\nТребования задания: ' + brief);
      const refined = authoritativeLayout(await refineFacadeLayout(corrected, Buffer.from(original.data, 'base64'), sources.views, sources.notes,brief), sources);
      const second = verify(refined);
      if ('draft' in second) return deliver(second);
      problem = second.problem;
    } catch (error) {
      if (!isProviderError(error) || error.code !== 'MODEL_INVALID') throw error;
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
  const analysis=await recognizeDimensions({...input,text:brief},sources,ctx);
  const evidence=analysis.sources;
  let observation=analysis.observation;
  if(!input.current&&!existingLayout&&!evidence.views.length&&observation.kind==='cabinet'&&
      requestedProductDimensions(brief,observation.subject).envelope.height!==undefined){
    const i=observation.overview.image-1, original=input.images[i], size=evidence.sizes[i];
    const support=readConstructionInstructions(brief).mounting?.support;
    if(original&&size)observation=await calibrateCabinetPhoto(observation,Buffer.from(original.data,'base64'),size,!support||support==='floor');
  }
  const options={brief,notes:evidence.notes,imageSizes:evidence.sizes};
  if(observation.kind==='partition' && !input.current){
    const groups=proposeSlatPartitionDimensions(observation,options);
    if(!explicit && groups.every(g=>g.dimensions.every(d=>d.source==='measured'||d.source==='user'))){
      const result=compileSlatPartition(observation,groups,options);
      return {kind:'propose',execution:'fast-casework',...result};
    }
    return dimensionQuestion({groups,snapshot:{kind:'partition',perception:observation,...options}});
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
      layout=authoritativeLayout(await refineFacadeLayout(layout,Buffer.from(visual.data,'base64'),caseworkEvidence.views,caseworkEvidence.notes,brief),caseworkEvidence);
    }
  }
  if(layout)return checkedCaseworkReview(input,brief,caseworkEvidence,layout,ctx,observation.kind==='cabinet'?observation:undefined,undefined,
    !explicit&&allBlocksDimensioned(layout,brief,caseworkEvidence));
  if(observation.kind==='other'&&observation.unresolved){
    if(!input.current&&!explicit&&completeOuterSize(brief,evidence))return planWebTurn(input);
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

async function changeConstruction(input:WebTurnInput){
  return editCaseworkConstruction(input,async()=>{
    const sizes=await fastPerceptionImageSizes(input);
    const source=input.caseworkSource!;
    const sources={...emptyDimensionSources(),sizes,notes:[...(source.notes??[])]};
    const ctx=createStepContext(input.modelId,input.sessionId??randomUUID(),Date.now()+90_000,input.onActivity);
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
  if(s.kind!=='casework'||!requestsCaseworkConstruction(input.text))return;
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
  const numeric = parameterCabinet(input);
  if (numeric && !reviewing) return numeric;
  if (!input.images.length && !reviewing && (completeOuterSize(brief,emptyDimensionSources()) ||
      !casework.test(brief) && !specialty(brief) && !furnitureRecipe.test(brief))) return planWebTurn(requested);

  input.onActivity?.({ stage: 'reference', title: 'Читаю размеры и комплектование из исходных файлов' });
  const sources = input.images.length?await collectFastSources(input):emptyDimensionSources();
  const ctx = createStepContext(input.modelId, input.sessionId ?? randomUUID(), Infinity, input.onActivity);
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
  const literal = [brief, ...sources.notes.flatMap(note => [note.subject, ...note.requirements]), ...input.images.map(image => image.name ?? '')].join('\n');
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
  let packet;
  try {
    packet = await perceivePacket({ ...input, text: brief }, sources, ctx, !casework.test(literal) && !sources.views.length, drawingFacades);
  } catch (error) {
    if (error instanceof UnsupportedCaseworkError) return measured?planWebTurn(requested):estimateDimensions(input,brief,sources,ctx,false);
    throw error;
  }
  if (packet.layout.blocks.some(block => specialty(block.name ?? ''))&&!supportedCabinetDetails(literal)) return planWebTurn(requested);
  const refine = async (observation: FastPerception) => {
    const perception = drawingFacades ? reconcileDrawingFacades(observation, drawingFacades, brief) : observation;
    const original = input.images[perception.visualImage - 1];
    if (!original) throw modelError('MODEL_INVALID', 'Не удалось привязать фасадную разметку к исходному изображению.');
    input.onActivity?.({ stage: 'validation', title: 'Сверяю грани шкафа с исходным видом и подписями' });
    return authoritativeLayout(await refineFacadeLayout(perception, Buffer.from(original.data, 'base64'), sources.views, packet.notes,brief), sources);
  };
  const compile = (layout: FastPerception) => {
    const caseworkSource={ layout:applyConstructionInstructions(layout,brief,{checkPhotographedDoorPulls:true}),
      views:sources.views, brief, requestText:input.text, notes:packet.notes };
    const result = compileFastCasework(caseworkSource);
    if (drawingFacades) result.checks.push(verifyDrawingFacades(compileScene(result.spec), drawingFacades, brief));
    return {...result,caseworkSource};
  };
  const layout = await refine(packet.layout);
  if(!allBlocksDimensioned(layout,brief,sources))
    return estimateDimensions(input,brief,{...sources,notes:packet.notes},ctx,false,layout);
  let result;
  try {
    result = compile(layout);
  } catch (error) {
    if (!isProviderError(error) || error.code !== 'MODEL_INVALID') throw error;
    input.onActivity?.({ stage: 'validation', title: 'Проверяю недостающие размеры и комплектацию', detail: error.message.slice(0, 240) });
    if (!sources.views.length && /укажите наружные ширину и высоту/u.test(error.message))
      return estimateDimensions(input,brief,{...sources,notes:packet.notes},ctx,false,layout);
    if (!packet.correctAppearance || !correctableAppearance(error.message)) throw error;
    input.onActivity?.({ stage: 'review', title: 'Уточняю обнаруженное расхождение по исходному виду' });
    result = compile(await refine(await packet.correctAppearance(error.message, layout)));
  }
  return { kind: 'propose', execution: 'fast-casework', spec: result.spec, caseworkSource:result.caseworkSource, text: [builtCaseworkMessage(result.spec),
    ...(drawingFacades ? ['Распашных створок на чертеже №' + drawingFacades.image + ' и в модели — ' + drawingFacades.leaves.length + '.'] : []),
    ...(result.checks.length ? ['Проверено размеров и количеств — '+result.checks.length+'.'] : []),
    ...result.unresolved,
  ].join('\n') };
}
