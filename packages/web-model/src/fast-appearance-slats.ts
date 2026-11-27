import type { FastPerception } from './fast-perception.js';
import type { DimensionedView } from './fast-drawing.js';
import type { SourceNote } from './reference-context.js';
import { materialOptions } from './spec.js';
import { storageOrder } from './storage-order.js';

type Box = [number, number, number, number];
type Span = [number, number];
type Raster = { data: Buffer; width: number; height: number };
type View = Pick<DimensionedView, 'bounds' | 'widthMm' | 'heightMm'> & { image?: number };
type SlatGeometry = { slatPitchMm: number; slatWidthMm: number };
type SlatMeasurement = SlatGeometry & { pitchPx: number; widthPx: number; bands: number; minimumCount:number };
type Strip = { x: number; y: number; profile: number[]; pitch: number; correlation: number };
type Fold = { fraction: number; phase: number; cycles:number };
type Accessory = FastPerception['accessories'][number];
type Block = FastPerception['blocks'][number];
type Chroma = [number, number];
type FinishEvidence = { bodyCards: Set<number>; declared: boolean; material?: string };

const round = (value: number) => Math.round(value * 10) / 10;
export const visibleSlatMountAssumption = 'Длина реек принята по видимой облицовке и верхам закрытых тумб на чертеже. Продолжение за фасадами не задано.';
const slatLabel = /(?:\bslats?\b|реечн\p{L}*\s+панел\p{L}*|(?<!\p{L})(?:реек|рейк\p{L}*|ламел\p{L}*))/iu;
const shelfLabel = /(?<!\p{L})пол(?:к\p{L}*|ок)(?!\p{L})/iu;
const wallShelfLabel = /(?:настенн|навесн)\p{L}*\s+пол(?:к\p{L}*|ок)(?!\p{L})/iu;
const boardHeading = /^(?:\s*\d+[.)]\s*)?\s*(?:материал\s+)?корпус\p{L}*\s*[:—–-]/iu;
const fromBody = /(?:в\s+(?:декоре|цвете)|из\s+материала|как\s+у)\s+корпус\p{L}*/iu;
const fromFront = /(?:в\s+(?:декоре|цвете)|из\s+материала|как\s+у)\s+фасад\p{L}*/iu;
const finishCue = /ЛДСП|МДФ|шпон|EGGER|\bRAL\b|\bNCS\b|\b(?:board|front)-|дуб\p{L}*|орех\p{L}*|эмал|краш|сер(?:ый|ая|ое|ые|ого|ой|ым|ую|ых)|бел\p{L}*|черн\p{L}*|декор|отделка|цвет/iu;
function percentile(values: number[], fraction: number) {
  const sorted = [...values].sort((left, right) => left - right);
  const index = (sorted.length - 1) * fraction, lower = Math.floor(index);
  return sorted[lower] + (index - lower) * (sorted[Math.ceil(index)] - sorted[lower]);
}

function freeIntervals(area: Box, occluders: Box[], y: number, bandRadius: number): Span[] {
  const margin = Math.max(3, Math.round((area[2] - area[0]) * .025));
  let free: Span[] = [[area[0] + margin, area[2] - margin]];
  for (const [left, top, right, bottom] of occluders) {
    if (y + bandRadius + margin < top || y - bandRadius - margin >= bottom) continue;
    free = free.flatMap(([start, end]): Span[] => {
      if (right + margin <= start || left - margin >= end) return [[start, end]];
      return [[start, Math.min(end, left - margin)], [Math.max(start, right + margin), end]];
    });
  }
  return free.filter(([start, end]) => end - start >= 32);
}

function explicitMaterial(clause: string) {
  const tokens: string[] = clause.toLowerCase().match(/[a-z][a-z0-9-]+/gu) ?? [];
  const ids = materialOptions().filter(item => (item.kind === 'board' || item.kind === 'front') && tokens.includes(item.id));
  if (ids.length) return ids.length === 1 ? ids[0].id : undefined;
  return storageOrder('Фасад: ' + clause, []).frontMaterial;
}

function finishEvidence(rows: { image: number; text: string }[], kind: 'slats' | 'shelf', board: string | undefined, front: string | undefined): FinishEvidence {
  const mentioned = new Set<string>();
  const bodyCards = new Set<number>();
  let unresolved = false;
  for (const { image, text: row } of rows) {
    for (const clause of row.split(/[;\n]|\.(?!\d)/u)) {
      const label = kind === 'slats' ? slatLabel : slatLabel.test(row) || boardHeading.test(row) ? shelfLabel : wallShelfLabel;
      const at = clause.search(label);
      if (at < 0 || (kind === 'shelf' && /внутренн\p{L}*\s+пол/iu.test(clause) && !wallShelfLabel.test(clause))) continue;
      if (boardHeading.test(row)) bodyCards.add(image);
      // A component mentioned after a separate board-material sentence has contextual, not direct evidence.
      const description = clause.slice(at);
      const bodyFinish = fromBody.test(description), frontFinish = fromFront.test(description);
      const id = bodyFinish ? board : frontFinish ? front : finishCue.test(description) ? explicitMaterial(description) : undefined;
      if (id) mentioned.add(id);
      else if (bodyFinish || frontFinish || finishCue.test(description)) unresolved = true;
    }
  }
  return { bodyCards, declared: unresolved || mentioned.size !== 0,
    ...(!unresolved && mentioned.size === 1 && { material: [...mentioned][0] }) };
}

const chroma = ([red, green, blue]: number[]): Chroma => [Math.log(red / green), Math.log(blue / green)];
const distance = (left: Chroma, right: Chroma) => Math.hypot(left[0] - right[0], left[1] - right[1]);
const middleChroma = (values: Chroma[]): Chroma => [percentile(values.map(x => x[0]), .5), percentile(values.map(x => x[1]), .5)];

function samples(raster: Raster, area: Box) {
  const [left, top, right, bottom] = area;
  const values: { light: number; color: Chroma }[] = [];
  for (let y = Math.max(0, top); y < Math.min(bottom, raster.height); y += Math.max(1, Math.floor((bottom - top) / 18))) {
    for (let x = Math.max(0, left); x < Math.min(right, raster.width); x += Math.max(1, Math.floor((right - left) / 85))) {
      const at = (y * raster.width + x) * 3;
      const rgb = [raster.data[at], raster.data[at + 1], raster.data[at + 2]];
      if (Math.min(...rgb) < 28 || Math.max(...rgb) > 247) continue;
      values.push({ light: .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2], color: chroma(rgb) });
    }
  }
  return values;
}

function woodFromImage(blocks: Block[], raster: Raster, pixels: (box: Box) => Box, front: string | undefined) {
  const patches = blocks.flatMap(block => block.faces.filter(face => face.kind === 'door' &&
    (!face.finish || face.finish === front || explicitMaterial(face.finish) === front))
    .flatMap(face => {
      const [left, top, right, bottom] = pixels(face.bbox);
      const width = right - left, height = bottom - top;
      if (width < 22 || height < 37) return [];
      const x1 = Math.round(left + width * .20), x2 = Math.round(right - width * .20);
      return [.24, .46, .68].flatMap(fraction => {
        const y = Math.round(top + fraction * height), radius = Math.max(2, Math.round(height * .045));
        const patch = samples(raster, [x1, y - radius, x2, y + radius]);
        return patch.length >= 22 ? [middleChroma(patch.map(item => item.color))] : [];
      });
    }));
  if (patches.length < 3) return;
  const colours = middleChroma(patches);
  if (patches.filter(patch => distance(patch, colours) <= .065).length < patches.length * .70) return;
  return colours;
}

function agreesWithBody(raster: Raster, wall: Box, masks: Box[], wood: Chroma, stockFront: Chroma, stockBody: Chroma) {
  const separation = distance(stockBody, stockFront);
  if (separation < .09 || distance(wood, stockFront) > .16) return false;
  // Use the actual fronts to calibrate the relative channel balance under this photo's lighting.
  const body = wood.map((value, axis) => value + stockBody[axis] - stockFront[axis]) as Chroma;
  const height = wall[3] - wall[1];
  const measures = [.11, .21, .31, .41, .51, .61, .71, .81, .90].flatMap(fraction => {
    const y = Math.round(wall[1] + fraction * height);
    const patch = freeIntervals(wall, masks, y, 3).flatMap(([left, right]) => samples(raster, [left, y - 3, right, y + 4]));
    if (patch.length < 40) return [];
    const exposures = patch.map(item => item.light);
    const minimum = percentile(exposures, .58), maximum = percentile(exposures, .92);
    const lightFaces = patch.filter(item => item.light >= minimum && item.light <= maximum).map(item => item.color);
    if (lightFaces.length < 12) return [];
    const seen = middleChroma(lightFaces);
    const byBody = distance(seen, body), byFront = distance(seen, wood);
    return [{ y, supports: byBody < separation * .56 && byFront - byBody > Math.max(.032, separation * .16) }];
  });
  const support = measures.filter(item => item.supports);
  return support.length >= 3 && support.length >= measures.length * .66 &&
    support.at(-1)!.y - support[0].y >= height * .28;
}

function stripProfile(raster: Raster, start: number, end: number, y: number, radius: number) {
  const values: number[] = [];
  for (let x = start; x < end; x++) {
    const samples: number[] = [];
    for (let row = y - radius; row <= y + radius; row++) {
      const at = (row * raster.width + x) * 3;
      samples.push(.2126 * raster.data[at] + .7152 * raster.data[at + 1] + .0722 * raster.data[at + 2]);
    }
    values.push(percentile(samples, .5));
  }
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const centre = (values.length - 1) / 2;
  const spread = values.length * (values.length ** 2 - 1) / 12;
  const slope = values.reduce((sum, value, index) => sum + (index - centre) * (value - mean), 0) / spread;
  return values.map((value, index) => value - mean - slope * (index - centre));
}

function correlation(profile: number[], lag: number) {
  let a = 0, b = 0, ab = 0, aa = 0, bb = 0;
  const n = profile.length - lag;
  for (let i = 0; i < n; i++) {
    const before = profile[i], after = profile[i + lag];
    a += before; b += after; ab += before * after; aa += before * before; bb += after * after;
  }
  const norm = Math.sqrt((aa - a * a / n) * (bb - b * b / n));
  return norm > 0 ? (ab - a * b / n) / norm : 0;
}

function repeatedPeriod(profile: number[], mmPerPixel: number) {
  if (percentile(profile, .9) - percentile(profile, .1) < 16) return;
  const min = Math.max(4, Math.ceil(12 / mmPerPixel));
  const max = Math.min(Math.floor(140 / mmPerPixel), Math.floor(profile.length / 5));
  if (min > max) return;
  const lag: number[] = [];
  for (let step = min - 1; step <= max + 1; step++) lag[step] = correlation(profile, step);
  const peaks = Array.from({ length: max - min + 1 }, (_, i) => min + i)
    .filter(step => lag[step] >= .6 && lag[step] >= lag[step - 1] && lag[step] >= lag[step + 1]);
  const strongest = Math.max(...peaks.map(step => lag[step]));
  // The second and third repeat can correlate slightly better than the first.
  const first = peaks.find(step => lag[step] >= strongest - .09);
  if (first === undefined) return;
  const [left, center, right] = [lag[first - 1], lag[first], lag[first + 1]];
  const curve = 2 * (left - 2 * center + right);
  const subpixel = curve < 0 ? Math.max(-.5, Math.min(.5, (left - right) / curve)) : 0;
  return { pitch: first + subpixel, correlation: center };
}

function foldedFace(strip: Strip, pitch: number): Fold | undefined {
  const bins = 40, phaseValues = new Array<number>(bins).fill(0);
  const first = Math.ceil(strip.x / pitch) * pitch, limit = strip.x + strip.profile.length - 1;
  let cycles = 0;
  for (let x = first; x + pitch <= limit; x += pitch) {
    cycles++;
    for (let phase = 0; phase < bins; phase++) {
      const at = x - strip.x + phase * pitch / bins, i = Math.floor(at);
      phaseValues[phase] += strip.profile[i] + (at - i) * (strip.profile[i + 1] - strip.profile[i]);
    }
  }
  if (cycles < 4) return;
  const values = phaseValues.map(value => value / cycles);
  const low = percentile(values, .12), high = percentile(values, .88);
  if (high - low < 14) return;
  const threshold = (low + high) / 2;
  const bright = values.map(value => value > threshold);
  const dark = bright.indexOf(false);
  let best: Span = [0, 0], start = dark + 1;
  for (let at = dark + 1; at <= dark + bins; at++) {
    if (bright[at % bins]) continue;
    if (at - start > best[1] - best[0]) best = [start, at];
    start = at + 1;
  }
  const [from, to] = best;
  const width = to - from;
  if (width < bins * .23 || width > bins * .77 || width < bright.filter(Boolean).length * .85) return;
  const cross = (outside: number, inside: number) => {
    const a = values[outside % bins], b = values[inside % bins];
    return (threshold - a) / (b - a);
  };
  const rise = from - 1 + cross(from - 1, from), fall = to - cross(to, to - 1);
  return { fraction: (fall - rise) / bins, phase: ((rise + fall) / 2) % bins / bins * 2 * Math.PI, cycles };
}

/** Measures the visible light face of recurring ribs, without a projection/depth estimate. */
export function measureSlatAppearance(raster: Raster, area: Box, occluders: Box[], mmPerPixel: number): SlatMeasurement | undefined {
  const [left, top, right, bottom] = area;
  if (!(Number.isFinite(mmPerPixel) && mmPerPixel > 0) || left < 0 || top < 0 || right > raster.width || bottom > raster.height ||
      right - left < 48 || bottom - top < 55 || raster.data.length !== raster.width * raster.height * 3) return;
  const height = bottom - top, radius = Math.max(2, Math.min(5, Math.round(height * .013)));
  const strips: Strip[] = [];
  for (const fraction of [.09, .18, .27, .36, .45, .54, .63, .72, .81, .90]) {
    const y = Math.round(top + height * fraction);
    const candidates = freeIntervals(area, occluders, y, radius).flatMap(([x, end]) => {
      const profile = stripProfile(raster, x, end, y, radius);
      const result = repeatedPeriod(profile, mmPerPixel);
      return result ? [{ ...result, x, y, profile }] : [];
    });
    if (candidates.length) strips.push(candidates.sort((a, b) => b.correlation - a.correlation || b.profile.length - a.profile.length)[0]);
  }
  const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(.55, a * .08);
  const consensus = strips.map(strip => strips.filter(observation => near(strip.pitch, observation.pitch)))
    .sort((left, right) => right.length - left.length)[0];
  if (!consensus || consensus.length < Math.max(3, Math.ceil(strips.length * .67))) return;
  const pitch = percentile(consensus.map(strip => strip.pitch), .5);
  const folded = consensus.flatMap(strip => {
    const face = foldedFace(strip, pitch);
    return face ? [{ ...face, y: strip.y }] : [];
  });
  if (folded.length < Math.max(3, Math.ceil(consensus.length * .66)) || folded.at(-1)!.y - folded[0].y < height * .30) return;
  const fractions = folded.map(item => item.fraction);
  if (percentile(fractions, .85) - percentile(fractions, .15) > .16) return;
  const coherence = Math.hypot(folded.reduce((sum, item) => sum + Math.cos(item.phase), 0),
    folded.reduce((sum, item) => sum + Math.sin(item.phase), 0)) / folded.length;
  if (coherence < .76) return;
  const width = pitch * percentile(fractions, .5);
  if (width < 1.5 || pitch - width < 1.5) return;
  return { slatPitchMm: round(pitch * mmPerPixel), slatWidthMm: round(width * mmPerPixel),
    pitchPx: pitch, widthPx: width, bands: folded.length, minimumCount:Math.max(...folded.map(strip=>strip.cycles)) };
}

/** Locate a sustained transition of the already measured rib pattern within one visible span. */
export function visibleSlatBoundary(raster: Raster, x: Span, search: Span, pitch: number, slats: 'above' | 'below') {
  const width=x[1]-x[0], left=Math.ceil(x[0]+width*.10), right=Math.floor(x[1]-width*.10);
  const length=Math.max(6,Math.ceil(pitch*1.25));
  if(left<0||right>raster.width||right-left<pitch*7||!(pitch>=4)||raster.data.length!==raster.width*raster.height*3)return;
  const first=Math.max(1,Math.ceil(search[0])-length), last=Math.min(raster.height-2,Math.floor(search[1])+length);
  const presence = Array.from({length:Math.max(0,last-first+1)},(_,i)=>{
    const y=first+i, profile=stripProfile(raster,left,right,y,1);
    if(percentile(profile,.9)-percentile(profile,.1)<16)return false;
    const lag=Math.round(pitch), confidence=Math.max(...[lag-1,lag,lag+1].map(step=>correlation(profile,step)));
    return confidence>=.60&&!!foldedFace({x:left,y,profile,pitch,correlation:confidence},pitch);
  });
  const boundaries:number[]=[];
  for(let i=length;i+length<=presence.length;i++){
    const y=first+i;
    if(y<search[0]||y>search[1])continue;
    if(presence[i-1]===presence[i])continue;
    const before=presence.slice(i-length,i).filter(Boolean).length, after=presence.slice(i,i+length).filter(Boolean).length;
    const [seen,blank]=slats==='above'?[before,after]:[after,before];
    if(seen>=length*.80&&blank<=length*.15)boundaries.push(y);
  }
  return boundaries.length===1?boundaries[0]:undefined;
}

function stockChroma(id: string | undefined) {
  const hex = materialOptions().find(item => item.id === id)?.color;
  if (!hex || !/^#[\da-f]{6}$/iu.test(hex)) return;
  const rgb = [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16));
  if (rgb.some(value => value < 15)) return;
  return chroma(rgb);
}

function wallSupportsShelf(wall: Accessory, shelf: Accessory) {
  if (shelf.parentId === wall.id) return true;
  const [left, top, right, bottom] = wall.bbox;
  const [sLeft, sTop, sRight, sBottom] = shelf.bbox;
  return Math.min(right, sRight) - Math.max(left, sLeft) >= (sRight - sLeft) * .80 &&
    sTop >= top - 12 && sBottom <= bottom + 12;
}

export function refineSlatAppearance(layout: FastPerception, raster: Raster, views: readonly View[], notes: readonly SourceNote[] = [],
  roofOcclusions: readonly Pick<Accessory, 'parentId' | 'bbox'>[] = []): FastPerception {
  if (!layout.accessories.some(part => part.kind === 'slats')) return layout;
  const blocks = [...layout.blocks].sort((a, b) => a.bbox[0] - b.bbox[0]);
  const orderedViews = [...views].sort((a, b) => a.bounds.left - b.bounds.left);
  const canPair = views.length === blocks.length && views.every(view => view.image === views[0].image);
  const accessories = new Map(layout.accessories.map(part => [part.id, part]));
  function blockOf(id: string) {
    const seen = new Set<string>();
    while (accessories.has(id) && !seen.has(id)) { seen.add(id); id = accessories.get(id)!.parentId; }
    return blocks.find(block => block.id === id);
  }
  const pixels = (bbox: Box) => bbox.map((n, index) => Math.round(n * (index % 2 === 0 ? raster.width : raster.height) / 1000)) as Box;
  const cards = notes.filter(note => note.role === 'specification' && note.transcribed && !note.needsOriginal);
  const order = storageOrder('', cards);
  const rows = cards.flatMap(card => [...card.requirements, ...card.layout].map(text => ({ image: card.image, text })));
  const slatFinish = finishEvidence(rows, 'slats', order.boardMaterial, order.frontMaterial);
  const shelfFinish = finishEvidence(rows, 'shelf', order.boardMaterial, order.frontMaterial);
  const bodyColor = stockChroma(order.boardMaterial), frontColor = stockChroma(order.frontMaterial);
  const wood = slatFinish.bodyCards.size && !slatFinish.declared && !layout.finishes?.wall && bodyColor && frontColor &&
    raster.data.length === raster.width * raster.height * 3 ? woodFromImage(blocks, raster, pixels, order.frontMaterial) : undefined;
  const result = layout.accessories.map(part => {
    if (part.kind !== 'slats') return part;
    const block = blockOf(part.parentId);
    if (!block) return part;
    const signed = block.dimensions;
    const matching = signed?.widthMm === undefined ? [] : views.filter(view => Math.abs(view.widthMm - signed.widthMm!) < .2 &&
      (signed.heightMm === undefined || Math.abs(view.heightMm - signed.heightMm) < .2));
    const view = matching.length === 1 ? matching[0] : canPair ? orderedViews[blocks.indexOf(block)] : undefined;
    const obstacles = [...layout.accessories.filter(item => item !== part && ['mirror', 'hooks', 'shelf'].includes(item.kind) &&
      blockOf(item.parentId) === block), ...roofOcclusions.filter(item=>blockOf(item.parentId)===block),
      ...block.faces.filter(face => face.kind !== 'open')].map(item => pixels(item.bbox));
    const wall = pixels(part.bbox);
    const finish = part.finish ? undefined : slatFinish.material ?? (wood && bodyColor && frontColor &&
      agreesWithBody(raster, wall, obstacles, wood, frontColor, bodyColor) ? order.boardMaterial : undefined);
    const bounds = pixels(block.bbox);
    const scale = view && view.widthMm / (bounds[2] - bounds[0]);
    const verticalScale = view && view.heightMm / (bounds[3] - bounds[1]);
    const measured = scale && verticalScale && Math.abs(scale - verticalScale) <= Math.min(scale, verticalScale) * .17
      ? measureSlatAppearance(raster, wall, obstacles, scale) : undefined;
    return finish || measured ? { ...part, ...(finish && { finish }),
      ...(measured && { slatPitchMm: measured.slatPitchMm, slatWidthMm: measured.slatWidthMm, slatMinimumCount:measured.minimumCount }) } : part;
  });
  const walls = result.filter(part => part.kind === 'slats');
  const sharedCard = [...shelfFinish.bodyCards].some(image => slatFinish.bodyCards.has(image));
  return { ...layout, accessories: result.map(part => {
    if (part.kind !== 'shelf' || part.finish) return part;
    const block = blockOf(part.parentId);
    const matching = walls.filter(wall => blockOf(wall.parentId) === block && wallSupportsShelf(wall, part));
    if (!block || matching.length !== 1) return part;
    const finish = shelfFinish.material ?? (!shelfFinish.declared && sharedCard &&
      matching[0].finish === order.boardMaterial ? order.boardMaterial : undefined);
    return finish ? { ...part, finish } : part;
  }) };
}
