import { z } from 'zod';
import { explicitCasterSupport } from './casework-mount-datum.js';
import { quotedLengthMm } from './reference-measurements.js';
import type { FastPerception } from './fast-perception.js';
import type { PhotoDimensionPerception } from './photo-dimension-perception.js';
import type { SourceNote } from './reference-context.js';

const origin = z.enum(['visual', 'brief']);
const quote = z.string().trim().min(1).max(180);
const mm = z.number().finite().min(0).max(12000);
const short = z.string().trim().min(1).max(150);
const id = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/u);

export const pullEdge = z.enum(['left', 'right', 'top', 'bottom', 'free']);
export const pullMilling = z.enum(['edge-open', 'face-groove', 'uncertain']);
export const accessoryProjection = z.enum(['inset', 'flush', 'projecting', 'uncertain']);
export const frontCornerEvidence = z.object({ round: z.literal(true),
  kind: z.enum(['front-to-side', 'face-only', 'uncertain']), sides: z.array(z.enum(['left', 'right'])).min(1).max(2).optional(),
  radiusMm: mm.positive().optional(), evidence: origin.optional(), basis: short.optional(), quote: quote.optional(),
}).strict();

/** The same observations use source pixels over the wire and normalized boxes in the CAD input. */
export function constructionWire<B extends z.ZodTypeAny>(box: B) {
  return {
    pull: z.object({ kind: z.enum(['edge', 'bar', 'knob', 'push', 'recessed']), bbox: box.optional(),
      milling: pullMilling.optional(), openEdge: pullEdge.optional(), throughNotch: z.literal(true).optional(),
      form: z.enum(['projecting', 'recess', 'seam', 'uncertain']).optional(),
      evidence: origin.optional(), basis: short.optional(), quote: quote.optional(), sameFinish: z.literal(true).optional(), }).strict(),
    mounting: z.object({ support: z.enum(['wall', 'floor', 'plinth', 'legs', 'unknown']), gap: box.optional(),
      casters: z.literal(true).optional(), floorElevationMm: mm.optional(), evidence: origin.optional(), basis: short.optional(), quote: quote.optional(), }).strict(),
    pocket: z.object({ id, opening: box, wallFront: box.optional(), back: box.optional(),
      shape: z.enum(['inset', 'surface', 'uncertain']), setbackMm: mm.positive().optional(),
      wallLayers: z.literal(2).optional(),
      evidence: origin.optional(), basis: short.optional(), quote: quote.optional(), }).strict(),
    accessory: { pocketId: id.optional(), projection: accessoryProjection.optional(), depthQuote: quote.optional(),
      fixture: z.literal('round-flush').optional(), lightPattern: z.literal('ring').optional(),
      use: z.literal('shoe').optional(), basis: short.optional() },
  };
}

export type ConstructionInstructions = {
  pulls: { target: 'doors' | 'drawers' | 'faces'; milling: z.infer<typeof pullMilling>; openEdge?: z.infer<typeof pullEdge> }[];
  frontCorners?: { kind: 'front-to-side' | 'face-only'; radiusMm?: number; sides?: ('left' | 'right')[]; separateStock?: true };
  mounting?: { support: 'wall' | 'floor' | 'plinth' | 'legs'; casters?: true; floorElevationMm?: number };
  pocket?: { shape: 'inset'; wallLayers?: 2; forbidProjectingShelf?: true; seatWithinOpening?: true; seatProjection?: 'flush' | 'inset';
    setbackMm?: number; seatDepthMm?: number };
};

function dimension(text: string, label: string) {
  const match = new RegExp(label + '\\s*(?:[:=–—-]\\s*)?(\\d+(?:[.,]\\d+)?)\\s*(мм|см|м)?(?![\\d\\p{L}])', 'iu').exec(text);
  if (!match) return;
  const value = Number(match[1].replace(',', '.')) * (match[2] === 'см' ? 10 : match[2] === 'м' ? 1000 : 1);
  return value >= 0 && value <= 12000 ? value : undefined;
}

const noMilling = (text: string) => /без\s+фрезеровк|не\s+фрезеру|no\s+milling/iu.test(text);

/** Commands have precedence where the user names the operation and the part it applies to. */
export function readConstructionInstructions(text: string): ConstructionInstructions {
  const source = text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е');
  const clauses = source.split(/[;!?\n]|\.(?!\d)|,\s+(?:а|но)\s+/u).filter(clause => clause.trim());
  const outcome: ConstructionInstructions = { pulls: [] };
  const supports = new Set<NonNullable<ConstructionInstructions['mounting']>['support']>();
  let casters=false;
  for (const [index, line] of clauses.entries()) {
    const scope = line.trim();
    if (/^не\s+(?:делай|надо|нуж|добавляй|подвешивай)/u.test(scope)) continue;
    const addressed = /ящик|двер|створк|\b(?:drawers?|doors?)\b/u.test(scope);
    const unassignedMixed = (!addressed || /(?:или|либо)\s/u.test(scope)) && /нажати|push[- ]?to[- ]?open|tip[- ]?on/u.test(scope);
    if (/ручк|захват|\bpull\b/u.test(scope) && /фрезер|высверл|проточ|выборк\p{L}*\s+материал|выреза\p{L}*\s+в\s+материал|milled|recessed/u.test(scope) &&
        !unassignedMixed && !noMilling(scope) && !/и\s+без\s+них|часть[^.!?]{0,24}нажати|не\s+высверли/u.test(scope)) {
      const prior = clauses[index - 1]?.trim() ?? '';
      const context = addressed || !/^(?:у|для|на)\s/u.test(prior) ? scope : prior;
      const drawer = /ящик|\bdrawers?\b/u.test(context), door = /двер|створк|\bdoors?\b/u.test(context);
      const face = /внутри\s+(?:лицев\p{L}*|плоскост)|лицев\p{L}*\s+паз|не\s+доход\p{L}*\s+до\s+кромк/u.test(scope);
      const edge = /открыт\p{L}*\s+(?:на|к)\s+(?:краю|кромк)|(?:у|по|на|с)\s+(?:смежн\p{L}*\s+|вертикальн\p{L}*\s+|верхн\p{L}*\s+|нижн\p{L}*\s+)?(?:кра[яюем]|кромк)|open\s+edge/u.test(scope);
      const openEdge = /верхн\p{L}*\s+(?:кра|кромк)|сверху\s+по\s+кромк/u.test(scope) ? 'top' :
        /нижн\p{L}*\s+(?:кра|кромк)/u.test(scope) ? 'bottom' : /лев\p{L}*\s+(?:кра|кромк)/u.test(scope) ? 'left' :
          /прав\p{L}*\s+(?:кра|кромк)/u.test(scope) ? 'right' : /смежн\p{L}*|внутренн\p{L}*\s+кра/u.test(scope) ? 'free' : undefined;
      outcome.pulls.push({ target: drawer === door ? 'faces' : drawer ? 'drawers' : 'doors',
        milling: face ? 'face-groove' : edge || openEdge ? 'edge-open' : 'uncertain',
        ...(!face && openEdge && { openEdge }) });
    }
    if (/радиус|скругл|округл|\b(?:arcs?|curved|radius)\b|дуг[аи]/u.test(scope) && !/не\s+(?:скругл|радиус)/u.test(scope)) {
      const continuity = /(?:от|между)\s+фасад\p{L}*[^.!?]{0,40}(?:до|к|и)\s+бок|(?:фасад|передн\p{L}*)[^.!?]{0,35}переход\p{L}*[^.!?]{0,24}бок|front[- ]to[- ]side/u.test(scope);
      const onlyFace = /угл\p{L}*\s+фасад|угл\p{L}*\s+двер|только\s+фасад/u.test(scope);
      const separate = !onlyFace && /фасад|\bfront\b/u.test(scope) && /боковин|торцев|\bside\b/u.test(scope) &&
        /(?<!не\s)(?:раздельн|отдельн)\p{L}*\s+(?:детал|элемент)|\bseparate\s+(?:parts|pieces)\b/u.test(scope);
      if (continuity || onlyFace || separate) {
        const radiusMm = dimension(scope, '(?:радиус(?:ом)?|(?<!\\p{L})r)(?!\\p{L})');
        outcome.frontCorners = { kind: continuity || separate ? 'front-to-side' : 'face-only', ...(radiusMm && { radiusMm }),
          ...(separate && { separateStock: true }),
          ...(/обо(?:их|им)|двух\s+передн/u.test(scope) && { sides: ['left', 'right'] }) };
      }
    }
    if (!/^не\s/u.test(scope)) {
      if (/подвесн\p{L}*|навесн\p{L}*|закреп\p{L}*\s+(?:к|на)\s+стен|опора\s*[:—-]\s*подвес|wall[- ]mounted/u.test(scope)) supports.add('wall');
      if (/напольн\p{L}*|(?:стоит|ставить)\s+на\s+пол/u.test(scope)) supports.add('floor');
      if (/опира\p{L}*\s+на\s+цокол|(?:сделай|оставь)\p{L}*[^.!?]{0,25}\s+на\s+цокол|опора\s*[:—-]\s*цокол/u.test(scope) &&
          !/без\s+цокол|убер\p{L}*\s+цокол/u.test(scope)) supports.add('plinth');
      if (/опира\p{L}*\s+на\s+ножк|(?:сделай|оставь)\p{L}*[^.!?]{0,25}\s+на\s+ножк|опора\s*[:—-]\s*ножк/u.test(scope) &&
          !/без\s+ножк|убер\p{L}*\s+ножк/u.test(scope)) supports.add('legs');
      if (explicitCasterSupport(scope)) {
        supports.add('legs');casters=true;
      }
    }
  }
  if (supports.size === 2 && supports.has('floor') && (supports.has('plinth') || supports.has('legs'))) supports.delete('floor');
  if (supports.size === 1) {
    const support = [...supports][0];
    const floorElevationMm = dimension(source, String.raw`(?:зазор\s+от\s+пола|отметка\s+низа\s+от\s+пола|над\s+полом(?:\s+на)?)`);
    outcome.mounting = { support, ...(support==='legs'&&casters&&{casters:true}), ...(floorElevationMm !== undefined && { floorElevationMm }) };
  }
  const doubleWall = /двойн\p{L}*\s+(?:стенк|панел)|две\s+(?:наружн\p{L}*\s+)?стенк/u.test(source);
  const inset = /(?:ниш|карман|углублен)\p{L}*[^.!?]{0,45}(?:внутри|утоплен|врезан)|(?:внутри|утоплен|врезан)\p{L}*[^.!?]{0,45}(?:ниш|карман|углублен)/u.test(source);
  if ((doubleWall && /ниш|карман|углублен/u.test(source)) || inset) {
    const seatLine = clauses.find(line => /седушк|сидень|банкетк|\bseat\b/u.test(line));
    const setbackMm = dimension(source, String.raw`(?:глубин[аыу]\s+(?:карман\p{L}*|ниш\p{L}*)|отступ\s+задн\p{L}*\s+стенк\p{L}*\s+ниши)`);
    const seatDepthMm = dimension(source, String.raw`глубин[аыу]\s+(?:сидень\p{L}*|седушк\p{L}*)`);
    outcome.pocket = { shape: 'inset', ...(doubleWall && { wallLayers: 2 }),
      ...(setbackMm && { setbackMm }), ...(seatDepthMm && { seatDepthMm }),
      ...(/лишн\p{L}*\s+полк|(?:без|убери\p{L}*)\s+выступающ\p{L}*\s+полк|полк\p{L}*\s+не\s+выступа/u.test(source) && { forbidProjectingShelf: true }),
      ...(seatLine && { seatWithinOpening: true,
        ...(/передн\p{L}*\s+плоскост|заподлицо/u.test(seatLine) ? { seatProjection: 'flush' as const } :
          /утопл|внутри\s+проем/u.test(seatLine) ? { seatProjection: 'inset' as const } : {}) }) };
  }
  return outcome;
}

export function groundedConstructionLength(brief: string, valueMm: number | undefined, literal: string | undefined) {
  return valueMm !== undefined && quotedLengthMm(brief, literal, valueMm) ? valueMm : undefined;
}

/** A colored band under the facade does not establish a load-bearing plinth. */
export function visiblePlinthJoint(basis = '') {
  const plinth = String.raw`(?:(?:передн|боков|заглубл)\p{L}*\s+)?(?:цокольн\p{L}*\s+планк\p{L}*|цокол\p{L}*)`;
  const fixed = String.raw`(?:(?:лев|прав|нижн)\p{L}*\s+)?(?:корпус\p{L}*|боковин\p{L}*|боков\p{L}*\s+стенк\p{L}*|днищ\p{L}*|дн[оаеу]|дном|пол(?:ом|а|у|е)?)(?!\p{L})`;
  const touches = String.raw`(?:примыка\p{L}*\s+к|стыку\p{L}*\s+с|сопряга\p{L}*\s+с|упира\p{L}*\s+в|опира\p{L}*\s+на|соедин\p{L}*\s+с|соприкаса\p{L}*\s+с|образу\p{L}*\s+угол\s+с|каса\p{L}*)`;
  const contact = new RegExp(String.raw`(?:стык|шов|контакт|сопряжени|соединени)\p{L}*\s+(?:между\s+${plinth}\s+и\s+${fixed}|${plinth}\s+с\s+${fixed}|${fixed}\s+с\s+${plinth})|${plinth}(?:,\s+котор\p{L}*)?(?:\s+(?:плотно|вплотную|слева|справа|непосредственно|боковым\s+торцом)){0,3}\s+${touches}\s+${fixed}|${fixed}\s+${touches}\s+${plinth}`, 'iu');
  const english = /\b(?:plinth|toe[- ]kick|kickboard)\s+(?:meets|touches|abuts|joins|rests\s+on)\s+(?:the\s+)?(?:floor|side panel|bottom panel|cabinet)\b/iu;
  return basis.split(/[;.!?\n]/u).some(line => !/не\s+(?:вид|чита|различ|подтверж|ясн|каса|примыка|упира|стыку)|скрыт|похож|возможн|вероятн|\b(?:unclear|hidden|perhaps)\b/iu.test(line) &&
    (contact.test(line) || english.test(line)));
}

type Block = FastPerception['blocks'][number];
type Face = Block['faces'][number];
type Accessory = FastPerception['accessories'][number];
type Box = Block['bbox'];
type Pull = NonNullable<Face['pull']>;
type CabinetPhoto = Extract<PhotoDimensionPerception, { kind: 'cabinet' }>;
type BodyCorners = z.infer<typeof frontCornerEvidence> & { separateStock?: true };
const overlapsX = (left: Box, right: Box) => Math.max(0, Math.min(left[2], right[2]) - Math.max(left[0], right[0]));
const centerY = (box: Box) => (box[1] + box[3]) / 2;
const ownsWidth = (left: Box, right: Box) => overlapsX(left, right) >= .65 * Math.min(left[2] - left[0], right[2] - right[0]);

export const drawerTopSketchNote = 'Верхний захват ящиков принят для эскиза. Профиль и глубину нужно подтвердить. Варианты при уточнении — лицевой паз или открывание нажатием.';
export const bodyReturnSketchNote = 'Скругление выполнено на неподвижной обвязке по видимому профилю. Радиус и сопряжение приняты для эскиза.';
export const bodyReturnUnknownNote = 'Переход лицевой поверхности в боковину не подтверждён. Для радиуса нужен боковой вид или размер перехода.';

function repeatedDrawerRow(faces: readonly Face[], vertical = false) {
  if (faces.length === 1) return (faces[0].count ?? 1) >= 2 && (vertical ? faces[0].repeat === 'y' : !!faces[0].repeat);
  if (faces.length < 2 || faces.some(face => (face.count ?? 1) !== 1)) return false;
  const axes: readonly (0 | 1)[] = vertical ? [1] : [0, 1];
  return axes.some(axis => {
    const other = 1 - axis;
    const ordered = [...faces].sort((a, b) => a.bbox[axis] - b.bbox[axis]);
    const [first] = ordered;
    const tolerance = (first.bbox[other + 2] - first.bbox[other]) * .07;
    return ordered.every(({ bbox }, index) => {
      if (Math.abs(bbox[other] - first.bbox[other]) > tolerance || Math.abs(bbox[other + 2] - first.bbox[other + 2]) > tolerance) return false;
      if (!index) return true;
      const previous = ordered[index - 1].bbox;
      const span = Math.min(bbox[axis + 2] - bbox[axis], previous[axis + 2] - previous[axis]);
      const gap = bbox[axis] - previous[axis + 2];
      return gap >= -.055 * span && gap <= .15 * span;
    });
  });
}

const cabinetBody = /корпус|боковин|боков\p{L}*\s+стенк|обвязк|\b(?:carcass|cabinet body|stationary frame)\b/iu;
const curvature = /скругл|закругл|округл|радиус|\b(?:round(?:ed|ing)?|radius|curved)\b/iu;

function squareBody(text: string) {
  return cabinetBody.test(text) && /прям\p{L}*\s+(?:стык|угол|торец|боковин)|(?:стык|угол|торец|боковин)\p{L}*\s+прям|\b90\s*°|без\s+(?:радиус|скругл|закругл)|не\s+скругл|\bsquare (?:corner|edge|joint)|\bunrounded\b/iu.test(text);
}

function isolatedLeafRadius(text: string) {
  return curvature.test(text) && /фасад|наклад|\b(?:front|leaf|drawer face)\b/iu.test(text) &&
    /только|лишь|в пределах|\bonly\b/iu.test(text);
}

function turningShell(text: string) {
  const roundedSide = /(?:скругл|закругл|радиусн|округл)\p{L}*\s+(?:обе\s+)?боковин|боковин\p{L}*\s+(?:скругл|закругл|радиусн|округл)|\b(?:round(?:ed)?|curved)\s+(?:side panels?|cabinet sides?)\b/iu.test(text) &&
    !/(?:верх|нижн)\p{L}*\s+(?:кромк|угл)|только\s+сверху|только\s+снизу/iu.test(text);
  return cabinetBody.test(text) && curvature.test(text) &&
    (roundedSide || /передн\p{L}*\s+(?:торц|кромк|угл)|боков\p{L}*\s+обвязк|переход|непрерывн|поворачива|\b(?:front edge|return|continuous|wrap)\b/iu.test(text)) &&
    !/не\s+(?:вид|различ|чита|подтверж)|неясн|возможн|предполож|сделай|добавь|скругли\s|\b(?:uncertain|maybe|add)\b/iu.test(text) && !squareBody(text);
}

function stationaryDrawerSides(photo: CabinetPhoto) {
  const faces = photo.cabinet?.faces ?? [];
  if (!faces.every(face => face.kind === 'drawer') || !repeatedDrawerRow(faces, true) ||
      (photo.overview.framing !== 'full' && photo.overview.framing !== 'bottom-obscured')) return [];
  const xs = photo.overview.quad.map(([x]) => x), ys = photo.overview.quad.map(([, y]) => y);
  const left = Math.min(...xs), right = Math.max(...xs), width = right - left;
  const bodyHeight = Math.max(...ys) - Math.min(...ys);
  const covered = Math.max(...faces.map(face => face.bbox[3])) - Math.min(...faces.map(face => face.bbox[1]));
  if (width <= 0 || bodyHeight <= 0 || covered < bodyHeight * .65) return [];
  return (['left', 'right'] as const).filter(side => faces.every(({ bbox }) => {
    const reveal = side === 'left' ? bbox[0] - left : right - bbox[2];
    return reveal >= width * .025 && reveal <= width * .22;
  }));
}

function signedConstructionText(brief: string, notes: readonly SourceNote[]) {
  return [brief, ...notes.filter(note => note.role === 'specification' && note.transcribed && !note.needsOriginal)
    .flatMap(note => note.requirements)].join('\n');
}

/** Combine a description of the visible outer turn with a separate moving bank in the same view. */
export function resolveObservedBodyCorners(photo: CabinetPhoto, brief: string, notes: readonly SourceNote[] = [],
  current = photo.cabinet?.frontCorners): { corners?: BodyCorners; settled: boolean } {
  if (!photo.sources.some(source => source.image === photo.overview.image && source.role === 'appearance')) return { corners: current, settled: false };
  const signed = signedConstructionText(brief, notes);
  const stated = readConstructionInstructions(signed).frontCorners;
  if (signed.split(/[;!?\n]|\.(?!\d)/u).some(squareBody)) {
    return { corners: stated?.kind === 'face-only' ? { ...stated, round: true, evidence: 'brief' } :
      current?.kind === 'face-only' ? current : undefined, settled: true };
  }
  if (stated) {
    return { corners: { ...(current?.kind === stated.kind ? current : undefined), ...stated, round: true, evidence: 'brief' }, settled: true };
  }
  if (current?.kind === 'front-to-side' || current?.evidence === 'brief') return { corners: current, settled: true };
  const observed = [current?.basis ?? '', ...(photo.observations ?? [])].flatMap(line => line.split(/[;!?\n]|\.(?!\d)/u));
  if (observed.some(squareBody) || current?.kind === 'face-only' && observed.some(isolatedLeafRadius))
    return { corners: current, settled: true };
  const sides = stationaryDrawerSides(photo);
  if (sides.length && observed.some(turningShell))
    return { corners: { round: true, kind: 'front-to-side', sides, basis: bodyReturnSketchNote }, settled: true };
  return { corners: current, settled: false };
}

export function applyObservedBodyCorners(layout: FastPerception, photo: CabinetPhoto, brief: string, notes: readonly SourceNote[]) {
  if (!photo.cabinet || layout.visualImage !== photo.overview.image || layout.blocks.length !== 1 ||
      !layout.sources.some(source => source.image === layout.visualImage && source.role === 'appearance')) return layout;
  const [block] = layout.blocks;
  const { corners, settled } = resolveObservedBodyCorners(photo, brief, notes, block.frontCorners);
  if (!settled || corners === block.frontCorners) return layout;
  return { ...layout, blocks: [{ ...block, frontCorners: corners }] };
}

function localizedTopChannel(face: Face, box: Box | undefined): Box | undefined {
  if (!box) return;
  const [left, top, right, bottom] = face.bbox;
  const band = box[3] - box[1];
  const tolerance = Math.max(2, (bottom - top) * .075);
  if (band <= 0 || band > (bottom - top) * .19 || box[2] - box[0] < 2.8 * band ||
      Math.min(Math.abs(box[1] - top), Math.abs(box[3] - top)) > tolerance || overlapsX(face.bbox, box) < (right - left) * .22) return;
  return [Math.max(left, box[0]), top, Math.min(right, box[2]), top + band];
}

export function contradictsTopGrip(brief: string, notes: readonly SourceNote[]) {
  return signedConstructionText(brief, notes).split(/[;!?\n]|\.(?!\d)/u).some(part => {
    if (/двер|створк|откидн|\b(?:doors?|flaps?)\b/iu.test(part) && !/ящик|\bdrawers?\b/iu.test(part)) return false;
    return noMilling(part) || /(?:гладк\p{L}*\s+фасад|фасад\p{L}*\s+(?:ящик\p{L}*\s+)?гладк)|\bsmooth\s+(?:drawer )?fronts?\b/iu.test(part) ||
      /(?:от|при)\s+нажати|откры\p{L}*\s+нажати|push[- ]to[- ]open|tip[- ]on|лицев\p{L}*\s+паз|не\s+доход\p{L}*\s+до\s+кромк/iu.test(part) ||
      /(?:выступающ|накладн|наружн)\p{L}*\s+ручк|ручк\p{L}*[- ]скоб/iu.test(part) &&
      !/(?:^|[^\p{L}])(?:без|нет|отсутств\p{L}*|убрать|снять|не\s+добавляй)(?!\p{L})/iu.test(part);
  });
}

function recessedDrawerCandidate(face: Face) {
  const p = face.pull;
  return p?.kind === 'recessed' && (p.form === undefined || p.form === 'recess') && p.milling !== 'face-groove' &&
    (p.openEdge === undefined || p.openEdge === 'top') && (p.milling === 'edge-open' || p.evidence !== 'brief');
}

/** A consistent bank with visible recesses gets a provisional grip when the section cannot be read. */
export function sketchObservedDrawerTopEdges<F extends Face>(faces: F[], brief: string, notes: readonly SourceNote[] = []) {
  return drawerTopSketch(faces, brief, notes, false);
}

function drawerTopSketch<F extends Face>(faces: F[], brief: string, notes: readonly SourceNote[], observedGaps: boolean) {
  const drawers = faces.filter(face => face.kind === 'drawer');
  if (!repeatedDrawerRow(drawers, observedGaps) || contradictsTopGrip(brief, notes) ||
    !drawers.every(face => (observedGaps && !face.pull) || recessedDrawerCandidate(face))) return faces;
  if (!drawers.some(face => face.pull?.milling !== 'edge-open')) return faces;
  return faces.map(face => {
    if (face.kind !== 'drawer' || face.pull?.milling === 'edge-open') return face;
    const own = localizedTopChannel(face, face.pull?.bbox);
    // An opening may be drawn on either side of a shared seam. Its visible
    // span can still be used for the proposed upper grip of the lower drawer.
    const shared = own ? [] : drawers.flatMap(other => {
      if (other === face || other.pull?.milling === 'edge-open' || other.bbox[1] >= face.bbox[1]) return [];
      const band = localizedTopChannel(face, other.pull?.bbox);
      return band ? [band] : [];
    });
    const bbox = own ?? (shared.length === 1 ? shared[0] : undefined);
    const pull: Pull = { kind: 'recessed', milling: 'edge-open', openEdge: 'top', form: 'recess', basis: drawerTopSketchNote,
      ...(bbox && { bbox }) };
    return { ...face, pull };
  });
}

export function applyObservedDrawerSketch(layout: FastPerception, photo: CabinetPhoto, brief = '', notes: readonly SourceNote[] = []): FastPerception {
  if (!photo.cabinet || layout.visualImage !== photo.overview.image || layout.blocks.length !== 1 ||
      !layout.sources.some(source => source.image === layout.visualImage && source.role === 'appearance')) return layout;
  const [block] = layout.blocks;
  const count = (faces: readonly Face[]) => faces.reduce((sum, face) => sum + (face.kind === 'drawer' ? face.count ?? 1 : 0), 0);
  const observed = photo.cabinet.faces.filter(face => face.kind === 'drawer');
  const countDrawers = count(observed);
  if (count(block.faces) !== countDrawers) return layout;
  const verifiedGaps = block.frontCorners?.photoProfile?.image === layout.visualImage &&
    !!block.drawerPhotoDatums?.elevation && block.drawerPhotoDatums.aboveBottomPx.length === countDrawers && observed.some(recessedDrawerCandidate);
  if (!observed.every(face => (verifiedGaps && !face.pull) || recessedDrawerCandidate(face))) return layout;
  const faces = drawerTopSketch(block.faces, brief, notes, verifiedGaps);
  return faces === block.faces ? layout : { ...layout, blocks: [{ ...block, faces }] };
}

function singlePocketOpening(block: Block, accessories: Accessory[]) {
  const open = block.faces.filter(face => face.kind === 'open');
  const lit = open.filter(face => accessories.some(item => item.kind === 'light' && ownsWidth(face.bbox, item.bbox) &&
    centerY(item.bbox) >= face.bbox[1] - 8 && centerY(item.bbox) <= face.bbox[1] + .35 * (face.bbox[3] - face.bbox[1])));
  if (lit.length === 1) return lit[0].bbox;
  const named = open.filter(face => /углубл|карман|освещенн\p{L}*\s+ниш|ниш\p{L}*\s+с\s+подсветк/iu.test(face.finish ?? ''));
  return named.length === 1 ? named[0].bbox : undefined;
}

function openingAboveSeat(opening: Box, accessories: Accessory[]) {
  const seat = accessories.filter(item => item.kind === 'seat' && ownsWidth(item.bbox, opening) && item.bbox[1] > opening[1])
    .sort((a, b) => a.bbox[1] - b.bbox[1])[0];
  if (!seat || opening[3] < seat.bbox[1] - 4) return opening;
  const light = accessories.filter(item => item.kind === 'light' && ownsWidth(item.bbox, opening) && Math.abs(centerY(item.bbox) - opening[1]) < 26)
    .sort((a, b) => centerY(a.bbox) - centerY(b.bbox))[0];
  const top = light ? centerY(light.bbox) : opening[1];
  const sills = accessories.filter(item => item.kind === 'shelf' && item.projection !== 'projecting' && ownsWidth(item.bbox, opening) &&
    item.bbox[1] >= top + Math.max(16, (seat.bbox[1] - top) * .14) && item.bbox[3] < seat.bbox[1] - 6);
  return sills.length === 1 ? [opening[0], opening[1], opening[2], sills[0].bbox[1]] as Box : undefined;
}

function checkMilledEdge(face: Face, pull: Pull | undefined) {
  if (!pull?.bbox || !pull.openEdge || pull.openEdge === 'free' || pull.milling !== 'edge-open') return pull;
  const edge = { left: 0, top: 1, right: 2, bottom: 3 }[pull.openEdge];
  const axis = edge % 2;
  const tolerance = Math.max(8, (face.bbox[axis + 2] - face.bbox[axis]) * .065);
  if (Math.abs(face.bbox[edge] - pull.bbox[edge]) <= tolerance) return pull;
  return { ...pull, milling: 'uncertain' as const, openEdge: undefined };
}

export function safeObservedPull(pull: Pull | undefined, strict: boolean, brief: string): Pull | undefined {
  if (!pull || pull.form === 'seam' || pull.form === 'uncertain') return;
  if (pull.kind === 'recessed') {
    const milling = pull.milling ?? (pull.openEdge ? 'edge-open' : undefined);
    if (pull.form === 'projecting' && (!milling || milling === 'uncertain')) return;
    return { ...pull, milling, ...(milling && milling !== 'uncertain' && { form: 'recess' }),
      openEdge: milling && milling !== 'edge-open' ? undefined : pull.openEdge };
  }
  if (pull.kind === 'push') return !pull.form && (!strict || /нажати|push[- ]?to[- ]?open|tip[- ]?on/iu.test(brief)) ? pull : undefined;
  if (pull.milling || pull.openEdge || pull.form === 'recess') return;
  const documented = /(?:накладн|выступающ|скоб|кнопк)\p{L}*\s+ручк|ручк\p{L}*\s+(?:скоб|кнопк)|protruding\s+handle/iu.test(brief) &&
    !/без\s+(?:наружн\p{L}*\s+)?(?:накладн|выступающ)\p{L}*\s+ручк|не\s+добавляй[^.!?]{0,35}ручк/iu.test(brief);
  return !strict || (pull.bbox && pull.form === 'projecting') || documented ? pull : undefined;
}

export function documentedDoorPushSides(brief: string) {
  const sides = new Set<'left' | 'right'>();
  for (const clause of brief.split(/[;.!?\n]|,\s*(?:а\s+)?(?=(?:лев|прав|left|right))/iu)) {
    if (!/нажати|нажим|\bpush(?:[- ]?to[- ]?open)?\b|tip[- ]?on/iu.test(clause) ||
        /(?:^|\s)не\s|(?:или|либо|и\s+без\s+них)/iu.test(clause)) continue;
    if (/лев\p{L}*\s+(?:двер|створк|фасад)|\bleft(?:[- ]hand)?\s+(?:door|leaf)/iu.test(clause)) sides.add('left');
    if (/прав\p{L}*\s+(?:двер|створк|фасад)|\bright(?:[- ]hand)?\s+(?:door|leaf)/iu.test(clause)) sides.add('right');
    if (/(?:обе|две|все)\s+(?:двер|створк)|\b(?:both|all)\s+doors/iu.test(clause)) {
      sides.add('left');
      sides.add('right');
    }
  }
  return sides;
}

/** Publish only visibly supported geometry or a specific command scoped to this part. */
export function applyConstructionInstructions(layout: FastPerception, brief: string,
  options: { strictProjection?: boolean; checkPhotographedDoorPulls?: boolean } = {}): FastPerception {
  const corrected = structuredClone(layout);
  const requirements = readConstructionInstructions(brief);
  const singleBlock = corrected.blocks.length === 1;
  const readFromProvider = options.strictProjection === true;
  const opticalDoors = (readFromProvider || options.checkPhotographedDoorPulls) &&
    corrected.sources.some(source => source.image === corrected.visualImage && source.role === 'appearance');
  const pushSides = opticalDoors ? documentedDoorPushSides(brief) : undefined;
  for (const block of corrected.blocks) {
    const owned = corrected.accessories.filter(item => item.parentId === block.id);
    for (const face of block.faces) {
      if (face.kind === 'fixed' || face.kind === 'open') { delete face.pull; continue; }
      const pull = face.pull;
      const visible = safeObservedPull(pull, readFromProvider, brief);
      face.pull = readFromProvider ? checkMilledEdge(face, visible) : visible;
      if (face.kind === 'flap') continue;
      const target = face.kind === 'drawer' ? 'drawers' : 'doors';
      const demand = [...requirements.pulls].reverse().find(item => item.target === target || item.target === 'faces');
      if (!demand || !singleBlock && demand.target === 'faces') continue;
      // A general milling request does not define which photographed leaf has a cut, or the shape of that cut.
      if (opticalDoors && target === 'doors' && (demand.milling === 'uncertain' ||
          face.pull?.kind === 'push' && (face.pull.evidence === 'brief' || pushSides?.size))) continue;
      const measured = face.pull?.kind === 'recessed' ? face.pull : undefined;
      const milling = demand.milling === 'uncertain' ? measured?.milling ?? demand.milling : demand.milling;
      const openEdge = milling === 'edge-open' ? demand.openEdge ?? measured?.openEdge : undefined;
      const grip = measured?.bbox ?? (pull?.form !== 'seam' ? pull?.bbox : undefined);
      face.pull = { kind: 'recessed', form: 'recess', evidence: 'brief', milling, ...(openEdge && { openEdge }), ...(grip && { bbox: grip }) };
    }
    if (readFromProvider) {
      if (block.frontCorners) block.frontCorners.radiusMm = groundedConstructionLength(brief, block.frontCorners.radiusMm, block.frontCorners.quote);
      if (block.mounting) block.mounting.floorElevationMm = groundedConstructionLength(brief, block.mounting.floorElevationMm, block.mounting.quote);
      if (block.frontCorners?.evidence === 'brief' && (!singleBlock || requirements.frontCorners?.kind !== block.frontCorners.kind))
        block.frontCorners.evidence = 'visual';
      if (block.mounting?.evidence === 'brief' && (!singleBlock || requirements.mounting?.support !== block.mounting.support))
        block.mounting.evidence = 'visual';
      if (block.mounting?.support === 'wall' && !block.mounting.gap && (!singleBlock || requirements.mounting?.support !== 'wall'))
        block.mounting.support = 'unknown';
      if (block.mounting?.support === 'plinth' && (!singleBlock || requirements.mounting?.support !== 'plinth') &&
          (block.mounting.gap || !visiblePlinthJoint(block.mounting.basis))) block.mounting.support = 'unknown';
      for (const pocket of block.pockets ?? []) {
        pocket.setbackMm = groundedConstructionLength(brief, pocket.setbackMm, pocket.quote);
        if (pocket.evidence === 'brief' && (!singleBlock || !requirements.pocket)) pocket.evidence = 'visual';
        if (pocket.shape === 'inset' && !pocket.back && !pocket.wallFront && (!singleBlock || !requirements.pocket)) pocket.shape = 'uncertain';
      }
      for (const item of owned) if (item.kind === 'seat' || item.depthQuote) item.depthMm = groundedConstructionLength(brief, item.depthMm, item.depthQuote);
    }
    if (!singleBlock) continue;
    if (requirements.frontCorners) block.frontCorners = { ...block.frontCorners, ...requirements.frontCorners, round: true, evidence: 'brief' };
    if (requirements.mounting) block.mounting = {
      ...(block.mounting?.support === requirements.mounting.support ? block.mounting : undefined),
      ...(requirements.mounting.support === 'wall' && block.mounting?.floorBand && { floorBand: block.mounting.floorBand }),
      ...requirements.mounting, evidence: 'brief',
    };
    const request = requirements.pocket;
    if (!request) continue;
    const existing = block.pockets?.length === 1 ? block.pockets[0] : undefined;
    const proposed = existing?.opening ?? (!block.pockets?.length ? singlePocketOpening(block, owned) : undefined);
    const opening = proposed && (existing?.back && existing.wallFront ? proposed : openingAboveSeat(proposed, owned));
    if (!opening) {
      if (existing) existing.shape = 'uncertain';
      continue;
    }
    const pocket = { ...existing, id: existing?.id ?? 'observed-pocket', opening, shape: 'inset' as const, wallLayers: request.wallLayers ?? existing?.wallLayers,
      setbackMm: request.setbackMm ?? existing?.setbackMm,
      evidence: 'brief' as const };
    block.pockets = [pocket];
    for (const item of owned) if (ownsWidth(item.bbox, opening) && (item.pocketId === undefined || item.pocketId === pocket.id)) {
      if (item.kind === 'seat' && request.seatWithinOpening && item.bbox[1] >= opening[1] && item.bbox[1] <= opening[3] + 30) {
        item.pocketId = pocket.id;
        item.projection = request.seatProjection ?? 'inset';
        if (request.seatDepthMm) item.depthMm = request.seatDepthMm;
      }
    }
    if (request.forbidProjectingShelf) corrected.accessories = corrected.accessories.filter(item => item.parentId !== block.id || item.kind !== 'shelf' ||
      item.projection !== 'projecting' || !(item.pocketId === pocket.id || ownsWidth(item.bbox, opening) && centerY(item.bbox) >= opening[1] && centerY(item.bbox) <= opening[3] + 12));
  }
  return corrected;
}

export const constructionVisionGuide = [
  'Название изделия или блока короткое, без догадок о марке и артикуле. Марка материала или механизма берётся только из исходного задания.',
  'У отдельной ручки ищи границу профиля, выступ или собственную тень. У подтверждённого выступающего профиля в тон фасаду укажи form=projecting и sameFinish=true. У парных ручек отметь обе области. Обычный стык без профиля оставь швом. Push указывай по явному требованию.',
  'Слово «глухой» описывает сплошное полотно. Подвижность определяй отдельно по периметру створки, продолжению ряда, примыканию к открытому отсеку и указаниям заказчика. Когда по карточке у фасадов несколько отделок, заполни finish у каждой различимой области. Отметь видимые однотонные плоскости и древесный рисунок, даже если артикул неизвестен.',
  'Фрезерованному захвату соответствует pull.kind=recessed и form=recess. milling=edge-open, если выборка доходит до кромки, укажи openEdge. Узкая выборка целиком внутри лицевой плоскости — face-groove. Свободный край двух смежных дверей — free. Простой зазор без выборки не отмечай как фрезеровку.',
  'frontCorners.kind=front-to-side только если видно непрерывное закругление от фасада в боковую поверхность корпуса. Один округлый контур лица — face-only. Если бок не читается, отметь uncertain или пропусти. Радиус в мм только из явной подписи или требования.',
  'mounting различает подвес на стене, тело до пола, цоколь и ножки. Цветная полоса внизу сама по себе не опора. Для plinth опиши в basis видимый торец, угол или стык цоколя с корпусом. Если сопряжение скрыто, support=unknown, даже если виден просвет gap. Явное требование о монтаже имеет приоритет, evidence=brief.',
  'pockets: отличи утопленный карман с входом и задней стенкой от выступающей полки на накладной панели. Для кармана отметь opening, видимую рамку wallFront и различимую плоскость back; shape=inset только при видимых откосах или явном ТЗ. Если окно и сиденье разделяет глухой участок, нижний откос окна является отдельной границей opening. Сиденье и полку привяжи pocketId и отметь projection относительно передней плоскости. По фронтальной картинке не назначай глубину; для чисел из задания повтори короткую буквальную quote (для depthMm — depthQuote).',
].join('\n');
