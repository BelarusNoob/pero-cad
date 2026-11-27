import type { FastPerception } from './fast-perception.js';
import { minimumPocketOpening, overlapOf, pocketOpeningProblem, type NicheBox, type NicheOpening } from './fast-casework-niche-pocket.js';
import { modelError } from './spec.js';

type Pocket = NonNullable<FastPerception['blocks'][number]['pockets']>[number];
type Bounds = Pocket['opening'];
type Reading = { pocket: Pocket; aliases: string[] };
type ProjectedReading = Reading & { bounds: NicheBox; back?: NicheBox; wallFront?: NicheBox };
type OpeningMarker = { kind: 'light' | 'shelf'; bounds: NicheBox; pocketId?: string; projecting?: boolean };
type OpeningSeat = { bounds: NicheBox; observed: NicheBox };
const tolerance = .05;
const width = (box: NicheBox) => box.right - box.left;
const height = (box: NicheBox) => box.top - box.bottom;
const overlapX = (a: NicheBox, b: NicheBox) => Math.min(a.right, b.right) - Math.max(a.left, b.left);
const sharesWidth = (a: NicheBox, b: NicheBox) => overlapX(a, b) >= .65 * Math.min(width(a), width(b));
const bottom = String.raw`(?:низ|низа|нижн\p{L}*\s+(?:границ\p{L}*|кромк\p{L}*|откос\p{L}*))\s+(?:про[её]ма\s+)?(?:карман|ниш)\p{L}*`;
const length = String.raw`(\d+(?:[.,]\d+)?)\s*(см|мм|м)(?!\p{L})`;
const fromFloor = new RegExp(String.raw`${bottom}\s*(?:(?:на\s+высоте|от\s+пола)\s*)?[:=—–]?\s*${length}(?:\s+(?:от|над)\s+пол\p{L}*)`, 'iu');
const namedFloor = new RegExp(String.raw`${bottom}\s+от\s+пола\s*[:=—–]?\s*${length}`, 'iu');
const fromSeat = new RegExp(String.raw`${bottom}\s*(?:[:=—–]\s*)?${length}\s+над\s+(?:верхом\s+)?сидень\p{L}*`, 'iu');
const openingHeight = new RegExp(String.raw`(?:чистая\s+)?высот\p{L}*\s+(?:про[её]ма\s+(?:карман|ниш)\p{L}*|(?:карман|ниш)\p{L}*)\s*[:=—–]?\s*${length}`, 'iu');
const openingWidth = new RegExp(String.raw`(?:чистая\s+)?ширин\p{L}*\s+(?:про[её]ма\s+(?:карман|ниш)\p{L}*|(?:карман|ниш)\p{L}*)\s*[:=—–]?\s*${length}`, 'iu');
const pocketSetback = new RegExp(String.raw`(?<!\p{L})(?:глубин[аыу]\s+карман\p{L}*|отступ\s+задн\p{L}*\s+стенк\p{L}*\s+(?:карман\p{L}*|ниши))\s*[:=—–]?\s*${length}`, 'iu');
export const requestsDistinctPocketOpenings = (brief: string) =>
  /(?<![\p{L}\d])(?:[2-9]|[1-9]\d+|дв(?:а|е|ух)|тр(?:и|[её]х)|четыр\p{L}*|нескольк\p{L}*|разн\p{L}*|отдельны[ех]|кажд\p{L}*)\s+(?:(?:отдельн|встроенн|врезанн|соседн|светов)\p{L}*\s+){0,2}(?:про[её]м|карман|ниш|отверсти)\p{L}*/iu.test(brief);
export const unconfirmedPocket = 'Границы кармана по снимку не подтверждены. Открытая секция показана со сплошной задней стенкой.';
export const partlyConfirmedPocket = 'На фото часть границ совпадает. В эскизе сохранены проёмы, для которых удалось определить отдельные границы.';
export const pocketDepthEstimatePrefix = 'Эскизная глубина кармана ';

function sameObservedOpening(a: Bounds, b: Bounds) {
  const [aw, ah, bw, bh] = [a[2] - a[0], a[3] - a[1], b[2] - b[0], b[3] - b[1]];
  const commonX = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const commonY = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  const x = Math.max(3, Math.min(25, Math.min(aw, bw) * .09));
  const y = Math.max(3, Math.min(20, Math.min(ah, bh) * .12));
  return commonX > 0 && commonY > 0 && commonX * commonY >= .76 * Math.max(aw * ah, bw * bh) &&
    a.every((value, i) => Math.abs(value - b[i]) <= (i % 2 ? y : x));
}

/** The same photograph can contribute the same aperture as a frame and as its lit opening. */
export function consolidatePocketObservations(pockets: readonly Pocket[], brief: string): Reading[] {
  if (requestsDistinctPocketOpenings(brief)) return pockets.map(pocket => ({ pocket, aliases: [pocket.id] }));
  const groups: Pocket[][] = [];
  for (const pocket of pockets) {
    const candidates = pocket.evidence === 'brief' ? [] : groups.filter(group => group.every(item =>
      item.evidence !== 'brief' && sameObservedOpening(item.opening, pocket.opening)));
    if (candidates.length === 1) candidates[0].push(pocket);
    else groups.push([pocket]);
  }
  return groups.map(group => {
    const evidence = (pocket: Pocket) => Number(!!pocket.back) + Number(!!pocket.wallFront);
    const pocket = group.reduce((best, item) => evidence(item) > evidence(best) ? item : best);
    return { pocket, aliases: group.map(item => item.id) };
  });
}

/** Preferred observed limits can snap to the physical opening when the edge differs by only a few image units. */
function snapObservedPocket(bounds: NicheBox, cover: NicheBox, unitX: number, unitY: number, stock: number): NicheBox {
  const tolerance = (unit: number) => Math.max(stock, Math.min(12, Math.max(.05, 2.5 * unit)));
  const x = tolerance(unitX), y = tolerance(unitY);
  return {
    left: bounds.left - cover.left <= x ? cover.left : bounds.left,
    right: cover.right - bounds.right <= x ? cover.right : bounds.right,
    bottom: bounds.bottom - cover.bottom <= y ? cover.bottom : bounds.bottom,
    top: cover.top - bounds.top <= y ? cover.top : bounds.top,
  };
}

export function authoredPocketBounds(brief: string) {
  const matches = exactPocketClauses(brief);
  const read = (pattern: RegExp) => {
    for (const clause of matches) {
      const m = pattern.exec(clause);
      if (m) return Number(m[1].replace(',', '.')) * (m[2].toLowerCase() === 'см' ? 10 : m[2].toLowerCase() === 'м' ? 1000 : 1);
    }
  };
  const aboveSeat = read(fromSeat);
  const aboveFloor = read(namedFloor) ?? read(fromFloor);
  return { aboveSeat, aboveFloor, height: read(openingHeight), width: read(openingWidth) };
}

function exactPocketClauses(brief:string) {
  return brief.split(/[;\n?!]|\.(?!\d)/u).reverse().filter(clause=>!/[≈~]|примерн|ориентировочн|около/iu.test(clause));
}

/** A written setback applies to an already identified opening. It does not create a second wall. */
export function authoredPocketSetback(brief:string) {
  for(const clause of exactPocketClauses(brief)){
    if(/(?:^|\s)не\s+(?:делать|ставить|задавать|устанавливать|нужен)(?!\p{L})/iu.test(clause))continue;
    const value=pocketSetback.exec(clause);
    if(value)return Number(value[1].replace(',','.'))*(value[2].toLowerCase()==='см'?10:value[2].toLowerCase()==='м'?1000:1);
  }
}

export function fitPocketAboveSeat(input: { id: string; bounds: NicheBox; cover: NicheBox; seats: OpeningSeat[]; markers: OpeningMarker[];
  wallThickness: number; elevation: number; brief: string; assumptions: Set<string> }, allowOmission = false) {
  const { id, bounds, cover, seats, markers, wallThickness, elevation, brief, assumptions } = input;
  const linked = seats.filter(seat=>overlapX(seat.bounds,bounds)>tolerance && seat.bounds.bottom<bounds.top);
  const cushionTop = Math.max(...linked.map(seat=>seat.bounds.top));
  const visibleTop = Math.max(...linked.map(seat=>seat.observed.top));
  const exact = authoredPocketBounds(brief);
  const fail = (message: string): never => { throw modelError('MODEL_INVALID', 'Ниша — ' + message); };
  if (exact.aboveFloor !== undefined || exact.aboveSeat !== undefined || exact.height !== undefined) {
    if (exact.aboveSeat !== undefined && !linked.length) fail('не определена верхняя поверхность сиденья для заданной отметки откоса.');
    const floorBottom = exact.aboveFloor === undefined ? undefined : exact.aboveFloor - elevation;
    const seatBottom = exact.aboveSeat === undefined ? undefined : cushionTop + exact.aboveSeat;
    if (floorBottom !== undefined && seatBottom !== undefined && Math.abs(floorBottom - seatBottom) > tolerance)
      fail('заданные отметки нижнего откоса от пола и от сиденья расходятся.');
    const literalBottom = floorBottom ?? seatBottom;
    const top = literalBottom !== undefined && exact.height !== undefined ? literalBottom + exact.height : bounds.top;
    const chosenBottom = literalBottom ?? top - exact.height!;
    if (chosenBottom < cushionTop - tolerance) fail('заданный нижний откос пересекает сиденье. Уточните высоту проёма или отметку откоса.');
    if (chosenBottom < cover.bottom - tolerance || top > cover.top + tolerance || top - chosenBottom < minimumPocketOpening)
      fail('заданный проём не помещается по высоте в передней стенке.');
    return { ...bounds, bottom: chosenBottom, top };
  }
  // An old general opening often runs down to the cushion. That bottom is not a separate observed sill.
  if (!linked.length || bounds.bottom > Math.max(cushionTop,visibleTop) + tolerance) return bounds;

  const onPane = markers.filter(marker=>(!marker.pocketId || marker.pocketId === id) && sharesWidth(marker.bounds,bounds));
  const minimumBottom = Math.max(cover.bottom + wallThickness, cushionTop + wallThickness);
  const nearHeader = onPane.filter(marker=>marker.kind==='light' && marker.bounds.top >= minimumBottom + minimumPocketOpening &&
    marker.bounds.bottom <= bounds.top + wallThickness);
  const top = nearHeader.length === 1 ? Math.min(bounds.top,nearHeader[0].bounds.top) : bounds.top;
  const candidates = onPane.filter(marker=>marker.kind==='shelf' && !marker.projecting && marker.bounds.bottom > visibleTop + tolerance &&
    marker.bounds.top >= minimumBottom &&
    marker.bounds.top <= top - minimumPocketOpening);
  const anchored = candidates.filter(marker=>marker.pocketId === id);
  const sill = anchored.length ? anchored : candidates;
  if (sill.length === 1) {
    assumptions.add('Нижний откос кармана поставлен по отдельной видимой линии между подсветкой и сиденьем.');
    return { ...bounds, top, bottom: sill[0].bounds.top };
  }
  if (top - minimumBottom < minimumPocketOpening) {
    if (allowOmission) return;
    fail('между верхом сиденья и верхним откосом не помещается проём. Укажите чистую высоту отдельного кармана.');
  }
  const midpoint = (cushionTop + top) / 2;
  const chosenBottom = Math.max(minimumBottom,Math.min(top - minimumPocketOpening,midpoint));
  assumptions.add('Нижний откос кармана принят для эскиза между линией подсветки и верхом сиденья. Нужен обмер.');
  return { ...bounds, top, bottom: chosenBottom };
}

function openingSupport(reading: ProjectedReading, opening: NicheOpening, markers: OpeningMarker[], stock: number) {
  const { bounds } = opening;
  const edgeTolerance = Math.max(24, 1.5 * stock);
  const hasEdge = (kind: OpeningMarker['kind'], edge: number) => markers.some(marker =>
    marker.kind === kind && !marker.projecting && (!marker.pocketId || reading.aliases.includes(marker.pocketId)) &&
    sharesWidth(marker.bounds, bounds) && edge >= marker.bounds.bottom - edgeTolerance && edge <= marker.bounds.top + edgeTolerance);
  const back = reading.back && overlapOf(reading.back, bounds);
  const backed = back && width(back) * height(back) >= .65 * width(reading.back!) * height(reading.back!);
  const wall = reading.wallFront && height(reading.wallFront) >= height(bounds) * .4 &&
    Math.min(Math.abs(reading.wallFront.left - bounds.right), Math.abs(reading.wallFront.right - bounds.left)) < edgeTolerance;
  return 4 * Number(hasEdge('light', bounds.top)) + 3 * Number(hasEdge('shelf', bounds.bottom)) +
    Number(Boolean(backed)) + Number(Boolean(wall));
}

/** Select a feasible aperture layout before the strict fabrication builder. Only photograph estimates can be omitted. */
export function solvePocketOpenings(input: {
  readings: ProjectedReading[]; cover: NicheBox; unitX: number; unitY: number; wallThickness: number; elevation: number;
  seats: OpeningSeat[]; markers: OpeningMarker[]; brief: string; scoped: boolean; assumptions: Set<string>;
}) {
  const { readings, cover, wallThickness, seats, markers, assumptions } = input;
  const exact = authoredPocketBounds(input.brief);
  const sized = Object.values(exact).some(n => n !== undefined);
  const strict = requestsDistinctPocketOpenings(input.brief) || sized;
  const fixed: NicheOpening[] = [];
  const visual: { opening: NicheOpening; reading: ProjectedReading; score: number; notes: Set<string> }[] = [];
  const aliases = new Map<string, string>();
  let omitted = 0;
  const bind = (reading: ProjectedReading, id: string) => { for (const alias of reading.aliases) aliases.set(alias, id); };
  for (const reading of readings) {
    const { pocket } = reading;
    const authored = strict || pocket.evidence === 'brief';
    const clipped = overlapOf(reading.bounds, cover);
    if (!clipped) {
      if (authored) throw modelError('MODEL_INVALID', 'Ниша — карман находится за пределами внутренней облицовки.');
      omitted++;
      continue;
    }
    const notes = new Set<string>();
    const supplied = input.scoped && readings.length === 1;
    let bounds = authored ? clipped : snapObservedPocket(clipped, cover, input.unitX, input.unitY, wallThickness);
    if (exact.width !== undefined && supplied) {
      const center = (clipped.left + clipped.right) / 2;
      bounds = { ...bounds, left: center - exact.width / 2, right: center + exact.width / 2 };
    }
    const fitted = fitPocketAboveSeat({ id:pocket.id, bounds, cover, seats, markers, wallThickness, elevation:input.elevation,
      brief:supplied ? input.brief : '', assumptions:notes }, !authored);
    if (!fitted) { omitted++; continue; }
    if (!authored) {
      const topOfSeat = Math.max(...seats.filter(seat => overlapX(seat.bounds, fitted) > tolerance &&
        seat.bounds.bottom < fitted.top).map(seat => seat.bounds.top));
      fitted.bottom = Math.max(fitted.bottom, topOfSeat + wallThickness);
    }
    const opening = { id:pocket.id, bounds:fitted };
    if (authored) {
      fixed.push(opening);
      bind(reading, opening.id);
      for (const note of notes) assumptions.add(note);
    } else if (pocketOpeningProblem(cover, [opening], wallThickness)) omitted++;
    else visual.push({ opening, reading, score:openingSupport(reading, opening, markers, wallThickness), notes });
  }
  if (sized && readings.length && (!input.scoped || readings.length !== 1))
    throw modelError('MODEL_INVALID', 'Ниша — уточните, к какому проёму относится заданный размер.');
  const problem = fixed.length && pocketOpeningProblem(cover, fixed, wallThickness);
  if (problem) throw modelError('MODEL_INVALID', problem);
  const openings = [...fixed];
  const conflict = (a: NicheOpening, b: NicheOpening) => !!pocketOpeningProblem(cover, [a, b], wallThickness);
  const comparable = (a: NicheOpening, b: NicheOpening) => {
    const xy = ({ bounds }: NicheOpening): Bounds => [bounds.left, bounds.bottom, bounds.right, bounds.top];
    return sameObservedOpening(xy(a), xy(b));
  };
  for (const candidate of [...visual].sort((a,b) => b.score - a.score)) {
    const { opening, reading, score, notes } = candidate;
    const related = openings.find(other => comparable(other, opening));
    if (related) { bind(reading, related.id); continue; }
    if (openings.some(other => conflict(opening, other)) || score < 2 && visual.some(other =>
      other !== candidate && !comparable(opening, other.opening) && conflict(opening, other.opening))) {
      omitted++;
      continue;
    }
    openings.push(opening);
    bind(reading, opening.id);
    for (const note of notes) assumptions.add(note);
  }
  if (omitted && openings.length) assumptions.add(partlyConfirmedPocket);
  return { openings, aliases, strict:strict || fixed.length > 0 };
}
