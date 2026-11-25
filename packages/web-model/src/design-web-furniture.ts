import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { explicitEnvelope } from './dimensions.js';
import { refineFacadeLayout } from './fast-appearance.js';
import { applyFastCabinetEdit } from './fast-cabinet-edit.js';
import { compileFastCasework } from './fast-casework.js';
import { perceiveCasework, UnsupportedCaseworkError, type FastPerception, type FastPerceptionOptions } from './fast-perception.js';
import { collectFastSources, type FastSources } from './fast-sources.js';
import { DEFAULT_WEB_MODEL } from './model-catalog.js';
import { isProviderError, isProviderInputLimit } from './model-limit.js';
import { createStepContext, type StepContext } from './model-steps.js';
import { planWebTurn, type WebTurnInput, type WebTurnResult } from './planner.js';
import { asksForInformation, describesKitchen, notesText, resolveRetry, userBrief, type SourceNote } from './reference-context.js';
import { compileScene } from './scene.js';
import { completeSourceNotes, referencesFitInline } from './source-delivery.js';
import { modelError, webSpecSchema } from './spec.js';
import { specifiedStorageInventory } from './storage-inventory.js';
import { storageOrder } from './storage-order.js';

const casework = /(?<![\p{L}\p{N}])(?:шкаф|тумб|комод|прихож|гардероб|стеллаж|пенал|casework|cabinet|wardrobe|sideboard|bookcase)\p{L}*/iu;
const specialObject = /(?:кругл|овальн|цилиндрическ|радиусн|криволинейн|гнут|полукругл)\p{L}*\s+(?:тумб|шкаф|стеллаж|консол|комод|корпус|фасад|панел|издели)\p{L}*|фрезеров|фрезерован|токарн|скошенн\p{L}*\s+(?:панел|корпус)|arched|curved|round (?:cabinet|wardrobe)|\bmilling\b/iu;
const specialty = (text: string) => describesKitchen(text) || specialObject.test(text);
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

function correctableAppearance(message: string) {
  if (/^По карточке требуется (?:реечная панель|настенная полка)\./u.test(message)) return true;
  return /^Комплектация · (?:Выдвижные ящики|Откидные фасады|Зеркальные двери|Настенные зеркала|Крючки|Створки) по заданию/u.test(message) ||
    /видимый фасад не сопоставлен|для разных фасадов в одном ряду|распознанный горизонтальный ряд не помещается|настенная полка выходит|зеркало выходит за границу опорной панели|ряд крючков выходит за заданную область/iu.test(message);
}

async function rereadAppearance(input: WebTurnInput, sources: FastSources, ctx: StepContext, notes: SourceNote[],
  previous: FastPerception, problem: string) {
  const number = previous.visualImage;
  const corrected = { ...input, images: [input.images[number - 1]] };
  const role = previous.sources.find(source => source.image === number)?.role;
  const scoped: PacketOptions = { requestFormat: 'json', responseFormat: 'json', imageSizes: [sources.sizes[number - 1]],
    ...(role === 'appearance' && { purpose: 'appearance-only', knownSources: [{ image: 1, role: 'appearance' }], knownUnitCount: previous.blocks.length }) };
  const observations = {
    blocks: previous.blocks.map(({ id, kind, bbox, faces }) => ({ id, kind, bbox,
      faces: faces.map(({ kind, bbox, count, repeat, pull }) => ({ kind, bbox, count, repeat, pull })) })),
    accessories: previous.accessories.map(({ id, parentId, kind, bbox, count }) => ({ id, parentId, kind, bbox, count })),
  };
  const fix: StepContext = { ...ctx, call: (request, stage, policy) => ctx.call({ ...request, messages: [...request.messages, {
    role: 'user', content: 'Целевой кадр — исходное изображение №' + number + '. Уточни только видимую разметку по этому кадру. ' +
      'Сохрани правильные участки, идентификаторы блоков, подтверждённые размеры, материалы и остальные требования. ' +
      'Один bbox с count должен охватывать все повторения, а не одну створку. Не угадывай скрытое открывание.\n' +
      'Замечание проверки: ' + problem + '\nПодтверждающие источники:\n' + notesText(notes) +
      '\nПредыдущие видимые поля:\n' + JSON.stringify(observations),
  }] }, stage, policy) };
  const answer = await perceiveCasework(corrected, fix, scoped);
  const blocks = answer.blocks.map(block => {
    const base = previous.blocks.find(other => other.id === block.id);
    const dimensions = base?.dimensions ?? (block.dimensions?.sourceImage !== undefined
      ? { ...block.dimensions, sourceImage: number } : block.dimensions);
    return { ...block, dimensions };
  });
  return { ...answer, blocks, visualImage: number, sources: previous.sources, finishes: previous.finishes, inventory: previous.inventory };
}

async function perceivePacket(input: WebTurnInput, sources: FastSources, ctx: StepContext, neutral: boolean): Promise<PerceivedPacket> {
  const local = localDrawingNotes(sources);
  const opts = { ...providerOptions(input, sources, locallyReadPacket(sources, input)), allowUnsupported: neutral };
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
      const layout = await send(input, opts);
      const correctAppearance: PerceivedPacket['correctAppearance'] = !repaired && opts.responseFormat === 'json'
        ? (problem, previous) => rereadAppearance(input, sources, ctx, local, previous, problem) : undefined;
      return { layout, notes: local, correctAppearance };
    }
    catch (error) { if (!isProviderInputLimit(error)) throw error; }
  }
  const compact = await smallerImages(input, sources, active);
  if (compact) {
    try { return { layout: await send(compact.input, { ...opts, imageSizes: compact.imageSizes }), notes: local }; }
    catch (error) { if (!isProviderInputLimit(error)) throw error; }
  }
  // Every additional payload is still read with its original ordinal before narrowing the CAD coordinate frame.
  const notes = await completeSourceNotes(input, local, ctx);
  const visual = notes.find(note => note.role === 'appearance' || note.role === 'mixed') ?? notes.find(note => note.role === 'layout');
  if (!visual) throw modelError('MODEL_INVALID', 'Среди проверенных вложений нет общего вида для построения корпуса.');
  const image = visual.image, compactFacts = notes.map(note => ({ ...note, layout: note.layout.slice(0, 2),
    requirements: note.role === 'specification' ? note.requirements : note.requirements.slice(0, 2), uncertainty: note.uncertainty.slice(0, 1) }));
  const final = { ...input, images: [input.images[image - 1]], text: input.text + '\nКадр для координат — исходное изображение №' +
    image + '. Остальные исходники прочитаны отдельно.\n' + notesText(compactFacts) };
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

/** Public web entry point. Only unambiguous ordinary casework takes the compact solver. */
export async function designWebFurniture(requested: WebTurnInput): Promise<WebTurnResult> {
  const input = resolveRetry(requested);
  const local = applyFastCabinetEdit(input);
  if (local) {
    input.onActivity?.({ stage: 'validation', title: 'Проверил параметры и детали текущей редакции' });
    return { ...local, execution: 'local-parameters' };
  }
  const brief = userBrief(input);
  if (input.current || asksForInformation(input.text) || specialty(brief)) return planWebTurn(requested);
  const numeric = parameterCabinet(input);
  if (numeric) return numeric;
  if (!input.images.length) return planWebTurn(requested);

  input.onActivity?.({ stage: 'reference', title: 'Читаю размеры и комплектование из исходных файлов' });
  const sources = await collectFastSources(input);
  const literal = [brief, ...sources.notes.flatMap(note => [note.subject, ...note.requirements]), ...input.images.map(image => image.name ?? '')].join('\n');
  if (specialty(literal)) return planWebTurn(requested);
  const ctx = createStepContext(input.modelId, input.sessionId ?? randomUUID(), Infinity, input.onActivity);
  let packet;
  try {
    packet = await perceivePacket({ ...input, text: brief }, sources, ctx, !casework.test(literal) && !sources.views.length);
  } catch (error) {
    if (error instanceof UnsupportedCaseworkError) return planWebTurn(requested);
    throw error;
  }
  if (packet.layout.blocks.some(block => specialty(block.name ?? ''))) return planWebTurn(requested);
  const refine = async (perception: FastPerception) => {
    const original = input.images[perception.visualImage - 1];
    if (!original) throw modelError('MODEL_INVALID', 'Не удалось привязать фасадную разметку к исходному изображению.');
    input.onActivity?.({ stage: 'validation', title: 'Сверяю грани шкафа с исходным видом и подписями' });
    return authoritativeLayout(await refineFacadeLayout(perception, Buffer.from(original.data, 'base64'), sources.views, packet.notes), sources);
  };
  const compile = (layout: FastPerception) => compileFastCasework({ layout, views: sources.views, brief, notes: packet.notes });
  const layout = await refine(packet.layout);
  let result;
  try {
    result = compile(layout);
  } catch (error) {
    if (!isProviderError(error) || error.code !== 'MODEL_INVALID') throw error;
    input.onActivity?.({ stage: 'validation', title: 'Проверяю недостающие размеры и комплектацию', detail: error.message.slice(0, 240) });
    if (!sources.views.length && /укажите наружные ширину и высоту/u.test(error.message))
      return { kind: 'clarify', execution: 'fast-casework', text: 'Укажите наружные ширину, высоту и глубину корпуса в миллиметрах или приложите размерный вид.' };
    if (!packet.correctAppearance || !correctableAppearance(error.message)) throw error;
    input.onActivity?.({ stage: 'review', title: 'Уточняю обнаруженное расхождение по исходному виду' });
    result = compile(await refine(await packet.correctAppearance(error.message, layout)));
  }
  return { kind: 'propose', execution: 'fast-casework', spec: result.spec, text: [result.text,
    'Проверено размеров и количеств по готовой модели — ' + result.checks.length + '.',
    ...result.unresolved,
  ].join('\n') };
}
