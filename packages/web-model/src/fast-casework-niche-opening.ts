import type { NicheBox } from './fast-casework-niche-pocket.js';
import { modelError } from './spec.js';

type OpeningMarker = { kind: 'light' | 'shelf'; bounds: NicheBox; pocketId?: string; projecting?: boolean };
type OpeningSeat = { bounds: NicheBox; observed: NicheBox };
const tolerance = .05;
const minimumOpening = 20;
const width = (box: NicheBox) => box.right - box.left;
const overlapX = (a: NicheBox, b: NicheBox) => Math.min(a.right, b.right) - Math.max(a.left, b.left);
const sharesWidth = (a: NicheBox, b: NicheBox) => overlapX(a, b) >= .65 * Math.min(width(a), width(b));
const bottom = String.raw`(?:низ|низа|нижн\p{L}*\s+(?:границ\p{L}*|кромк\p{L}*|откос\p{L}*))\s+(?:про[её]ма\s+)?(?:карман|ниш)\p{L}*`;
const length = String.raw`(\d+(?:[.,]\d+)?)\s*(см|мм|м)(?!\p{L})`;
const fromFloor = new RegExp(String.raw`${bottom}\s*(?:(?:на\s+высоте|от\s+пола)\s*)?[:=—–]?\s*${length}(?:\s+(?:от|над)\s+пол\p{L}*)`, 'iu');
const namedFloor = new RegExp(String.raw`${bottom}\s+от\s+пола\s*[:=—–]?\s*${length}`, 'iu');
const fromSeat = new RegExp(String.raw`${bottom}\s*(?:[:=—–]\s*)?${length}\s+над\s+(?:верхом\s+)?сидень\p{L}*`, 'iu');
const openingHeight = new RegExp(String.raw`(?:чистая\s+)?высот\p{L}*\s+(?:про[её]ма\s+(?:карман|ниш)\p{L}*|(?:карман|ниш)\p{L}*)\s*[:=—–]?\s*${length}`, 'iu');

function authoredVertical(brief: string) {
  const matches = [...brief.split(/[;\n?!]|\.(?!\d)/u)].reverse().filter(clause=>!/[≈~]|примерн|ориентировочн|около/u.test(clause.toLowerCase()));
  const read = (pattern: RegExp) => {
    for (const clause of matches) {
      const m = pattern.exec(clause);
      if (m) return Number(m[1].replace(',', '.')) * (m[2].toLowerCase() === 'см' ? 10 : m[2].toLowerCase() === 'м' ? 1000 : 1);
    }
  };
  const aboveSeat = read(fromSeat);
  const aboveFloor = read(namedFloor) ?? read(fromFloor);
  const height = read(openingHeight);
  return { aboveSeat, aboveFloor, height };
}

export function fitPocketAboveSeat(input: { id: string; bounds: NicheBox; cover: NicheBox; seats: OpeningSeat[]; markers: OpeningMarker[];
  wallThickness: number; elevation: number; brief: string; assumptions: Set<string> }): NicheBox {
  const { id, bounds, cover, seats, markers, wallThickness, elevation, brief, assumptions } = input;
  const linked = seats.filter(seat=>overlapX(seat.bounds,bounds)>tolerance && seat.bounds.bottom<bounds.top);
  const cushionTop = Math.max(...linked.map(seat=>seat.bounds.top));
  const visibleTop = Math.max(...linked.map(seat=>seat.observed.top));
  const exact = authoredVertical(brief);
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
    if (chosenBottom < cover.bottom - tolerance || top > cover.top + tolerance || top - chosenBottom < minimumOpening)
      fail('заданный проём не помещается по высоте в передней стенке.');
    return { ...bounds, bottom: chosenBottom, top };
  }
  // An old general opening often runs down to the cushion. That bottom is not a separate observed sill.
  if (!linked.length || bounds.bottom > Math.max(cushionTop,visibleTop) + tolerance) return bounds;

  const onPane = markers.filter(marker=>(!marker.pocketId || marker.pocketId === id) && sharesWidth(marker.bounds,bounds));
  const minimumBottom = Math.max(cover.bottom + wallThickness, cushionTop + wallThickness);
  const nearHeader = onPane.filter(marker=>marker.kind==='light' && marker.bounds.top >= minimumBottom + minimumOpening &&
    marker.bounds.bottom <= bounds.top + wallThickness);
  const top = nearHeader.length === 1 ? Math.min(bounds.top,nearHeader[0].bounds.top) : bounds.top;
  const candidates = onPane.filter(marker=>marker.kind==='shelf' && !marker.projecting && marker.bounds.bottom > visibleTop + tolerance &&
    marker.bounds.top >= minimumBottom &&
    marker.bounds.top <= top - minimumOpening);
  const anchored = candidates.filter(marker=>marker.pocketId === id);
  const sill = anchored.length ? anchored : candidates;
  if (sill.length === 1) {
    assumptions.add('Нижний откос кармана поставлен по отдельной видимой линии между подсветкой и сиденьем.');
    return { ...bounds, top, bottom: sill[0].bounds.top };
  }
  if (top - minimumBottom < minimumOpening)
    fail('между верхом сиденья и верхним откосом не помещается проём. Укажите чистую высоту отдельного кармана.');
  const midpoint = (cushionTop + top) / 2;
  const chosenBottom = Math.max(minimumBottom,Math.min(top - minimumOpening,midpoint));
  assumptions.add('Нижний откос кармана принят для эскиза между линией подсветки и верхом сиденья. Нужен обмер.');
  return { ...bounds, top, bottom: chosenBottom };
}
