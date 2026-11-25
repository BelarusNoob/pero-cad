import type { DimensionGroup, DimensionValue } from './dimension-review-types.js';
import { explicitEnvelope, type Envelope } from './dimensions.js';
import { approximateDimension } from './dimension-certainty.js';
import type { FastImageSize } from './fast-perception.js';
import { isPhotoQuad, type PhotoDimensionPerception, type PhotoQuad, type PhotoScaleAnchor, type PhotoView } from './photo-dimension-perception.js';
import type { SourceNote } from './reference-context.js';

export type PhotoDimensionSolveOptions = { brief: string; notes: readonly SourceNote[]; imageSizes: readonly FastImageSize[] };
type Axis = keyof Envelope;
type Point = readonly [number, number];
const labels: Record<Axis, string> = { width: 'Ширина', height: 'Высота', depth: 'Глубина' };
const names: Record<Axis, RegExp> = { width: /ширин|по горизонтали/u, height: /высот|по вертикали/u, depth: /глубин/u };
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е');
const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const near = (a: number, b: number, tolerance: number) => Math.abs(a - b) <= tolerance;
const valid = (n: number) => Number.isFinite(n) && n > 0 && n <= 12000;
const approximate = (n: number) => Math.max(5, Math.round(n / 5) * 5);

/** Image-to-unit-plane homography from the photographed corners of a rectangular object. */
export function rectifyPhotoQuad(quad: PhotoQuad): ((point: Point) => [number, number] | undefined) | undefined {
  if (!isPhotoQuad(quad)) return;
  const origin = quad[0], unit = Math.max(...quad.map(point => distance(point, origin)));
  if (unit < 8) return;
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = quad.map(([x, y]) => [(x - origin[0]) / unit, (y - origin[1]) / unit]);
  const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
  const d = dx1 * dy2 - dx2 * dy1;
  if (Math.abs(d) < .0001) return;
  const g = (dx3 * dy2 - dx2 * dy3) / d, h = (dx1 * dy3 - dx3 * dy1) / d;
  const a = x1 - x0 + g * x1, b = x3 - x0 + h * x3;
  const e = y1 - y0 + g * y1, f = y3 - y0 + h * y3;
  return point => {
    const x = (point[0] - origin[0]) / unit, y = (point[1] - origin[1]) / unit;
    const p = a - x * g, q = b - x * h, r = e - y * g, s = f - y * h;
    const det = p * s - q * r;
    if (Math.abs(det) < .00001) return;
    const u = ((x - x0) * s - (y - y0) * q) / det, v = (p * (y - y0) - r * (x - x0)) / det;
    return 1 + g * u + h * v > .1 && Math.abs(u) <= 7 && Math.abs(v) <= 7 ? [u, v] : undefined;
  };
}

function matchingPlaneSize(anchor: PhotoScaleAnchor, view: PhotoView) {
  if (anchor.image !== view.image || anchor.plane !== 'coplanar' || view.framing !== 'full' ||
      !['door', 'panel'].includes(anchor.kind)) return;
  const rectify = rectifyPhotoQuad(anchor.quad);
  const points = rectify && view.quad.map(rectify);
  if (!points?.every((p): p is [number, number] => p !== undefined)) return;
  const [a, b, c, d] = points;
  const w = ((b[0] - a[0]) + (c[0] - d[0])) / 2, h = ((d[1] - a[1]) + (c[1] - b[1])) / 2;
  if (w <= .04 || h <= .04 || w > 6 || h > 6 || !near(a[0], d[0], w * .12) || !near(b[0], c[0], w * .12) ||
      !near(a[1], b[1], h * .09) || !near(c[1], d[1], h * .09)) return;
  return { width: w, height: h };
}

export function frontalPhotoSize(view: PhotoView) {
  if (view.pose !== 'front' || !isPhotoQuad(view.quad)) return;
  const [a, b, c, d] = view.quad;
  const top = distance(a, b), floor = distance(d, c), left = distance(a, d), right = distance(b, c);
  const width = (top + floor) / 2, height = (left + right) / 2;
  if (width < 12 || height < 12 || !near(top, floor, width * .16) || !near(left, right, height * .15) ||
      !near(a[0], d[0], height * .15) || !near(b[0], c[0], height * .15)) return;
  return { width, height };
}

function literalEnvelope(text: string) {
  const relative = /двер|диван|розетк|выключател|потолк|рейк|вставк|профил|ламп|радиус/u;
  const parts = normalize(text).split(/[;\n!?]|\.(?=\s+\p{L})|,(?!\d)/u).filter(row => {
    const head = row.split(/[:=]|(?<!\p{L})\d/u)[0];
    return !relative.test(head.replace(/реечн\p{L}*\s+перегородк\p{L}*/u, 'перегородка'));
  });
  return explicitEnvelope(parts.join(', ').replace(/(ширин\p{L}*|высот\p{L}*|глубин\p{L}*)\s+(?:реечн\p{L}*\s+)?(?:перегородк\p{L}*|панел\p{L}*)/gu, '$1'));
}

export function verifiedPrintedPhotoValue(notes: readonly SourceNote[], token: RegExp, axis: 'width' | 'height') {
  const facts = notes.flatMap(note => note.transcribed && ['layout', 'specification', 'mixed'].includes(note.role) ? note.measured : [])
    .filter(fact => token.test(normalize(fact.label)) && names[axis].test(normalize(fact.label))).map(fact => fact.mm);
  return facts.length && facts.every(value => valid(value) && near(value, facts[0], .001)) ? facts[0] : undefined;
}

function signedProduct(options: PhotoDimensionSolveOptions, axis: Axis): DimensionValue | undefined {
  const requested = literalEnvelope(options.brief)[axis];
  if (requested) return { id: axis, label: labels[axis], valueMm: requested, source: approximateDimension(options.brief,axis)?'estimated':'user',
    basis: approximateDimension(options.brief,axis)?'В запросе указан приблизительный размер.':'Размер явно указан в запросе.' };
  const facts = options.notes.filter(note => note.transcribed && ['specification', 'layout', 'mixed'].includes(note.role));
  const raw = facts.flatMap(note => [
    literalEnvelope(note.requirements.join('\n'))[axis],
    ...note.measured.filter(({ label }) => {
      const text = normalize(label);
      return names[axis].test(text) && !/двер|диван|проем|слат|рейк|вставк|профил|полк|ящик|потолк/u.test(text.replace(/реечн\p{L}*\s+перегородк\p{L}*/u, 'перегородка'));
    }).map(item => item.mm),
  ]).filter((value): value is number => value !== undefined && valid(value));
  if (raw.length && raw.every(value => near(value, raw[0], .001)))
    return { id: axis, label: labels[axis], valueMm: raw[0], source: 'measured', basis: 'Подписанный размер из приложенного источника.' };
}

function anchorDimension(anchor: PhotoScaleAnchor, axis: 'width' | 'height', options: PhotoDimensionSolveOptions): DimensionValue | undefined {
  const door = anchor.kind === 'door';
  const keyword = door ? /двер/u : /панел/u;
  const identifier = door ? (axis === 'height' ? 'anchorDoorHeight' : 'anchorDoorWidth') : `anchor-${anchor.id}-${axis}`;
  const example = door ? 'двери' : 'панели';
  const dimension = labels[axis] + ' ' + example;
  const axisWord = axis === 'height' ? 'высот' : 'ширин';
  const request = door && normalize(options.brief).split(/[;!?\n]|\.(?=\s+\p{L})|,(?!\d)/u).flatMap(line => {
    const measure = new RegExp('(?:двер\\p{L}*[^\\d]{0,34}' + axisWord + '\\p{L}*|' + axisWord +
      '\\p{L}*\\s+двер\\p{L}*)\\s*(?:[:=–—]|равн\\p{L}*)?\\s*(\\d+(?:[.,]\\d+)?)\\s*(мм|см|м)?(?![\\d\\p{L}])', 'u').exec(line);
    return measure ? [Number(measure[1].replace(',', '.')) * (measure[2] === 'м' ? 1000 : measure[2] === 'см' ? 10 : 1)] : [];
  });
  if (request && request.length && request.every(value => valid(value) && near(value, request[0], .001)))
    return { id: identifier, label: dimension, valueMm: request[0], source: 'user', basis: 'Размер двери явно указан в запросе.' };
  const signed = verifiedPrintedPhotoValue(options.notes, keyword, axis);
  const given = axis === 'height' ? anchor.size?.heightMm : anchor.size?.widthMm;
  const bounds = axis === 'height' ? [1800, 2450] : [550, 1250];
  const typical = door ? given && given >= bounds[0] && given <= bounds[1] ? given : axis === 'height' ? 2000 : 800 :
    anchor.size?.source === 'typical' && given;
  const value = signed ?? typical;
  if (!value || !valid(value)) return;
  return { id: identifier, label: dimension, valueMm: value, source: signed ? 'measured' : 'assumed',
    basis: signed ? 'Размер ориентира указан в приложении.' : 'Типовой ориентир по фото №' + anchor.image + '. Точное значение можно задать после обмера.' };
}

export function proposePhotoEnvelope(perception: PhotoDimensionPerception, options: PhotoDimensionSolveOptions): DimensionGroup[] {
  const proposed = new Map<Axis, DimensionValue>(), anchors = new Map<string, DimensionValue>();
  for (const axis of ['width', 'height', 'depth'] as const) {
    const fact = signedProduct(options, axis);
    if (fact) proposed.set(axis, fact);
  }
  const views = [perception.overview, perception.detail].flatMap(view => view && options.imageSizes[view.image - 1] ? [view] : []);
  const candidates = views.flatMap(view => (perception.anchors ?? []).flatMap(anchor => {
    const size = matchingPlaneSize(anchor, view);
    return size ? [{ anchor, size }] : [];
  }));
  for (const axis of ['width', 'height'] as const) {
    if (proposed.has(axis)) continue;
    const usable = candidates.flatMap(({ anchor, size }) => {
      const ref = anchorDimension(anchor, axis, options);
      const amount = ref && size[axis] * ref.valueMm;
      return ref && amount && valid(amount) ? [{ anchor, ref, value: approximate(amount) }] : [];
    });
    const user = usable.filter(item => item.ref.source === 'user');
    const measured = usable.filter(item => item.ref.source === 'measured');
    const ranked = user.length ? user : measured.length ? measured : usable;
    const selected = ranked[0];
    if (!selected || ranked.some(item => !near(item.value, selected.value, selected.value * .1))) continue;
    const { anchor, ref, value } = selected;
    anchors.set(ref.id, ref);
    proposed.set(axis, { id: axis, label: labels[axis], valueMm: value, source: 'estimated',
      basis: 'Проекция в общей плоскости по фото №' + anchor.image + '. ' + anchor.basis,
      scale: { anchorId: ref.id, factor: value / ref.valueMm } });
  }
  const front = [...views].reverse().flatMap(view => {
    const size = view.framing === 'full' && frontalPhotoSize(view);
    return size ? [{ image: view.image, ratio: size.width / size.height }] : [];
  })[0];
  const subject = normalize(perception.subject);
  const tallCabinet = perception.kind === 'cabinet' && /шкаф|пенал|гардероб/u.test(subject) && !!front && front.ratio < .75;
  const defaults: Record<Axis, number> = perception.kind === 'partition' ? { width: 900, height: 2600, depth: 80 } :
    { width: tallCabinet ? 900 : 650, height: tallCabinet ? 2200 : 740, depth: tallCabinet ? 550 : 400 };
  if (!proposed.has('height') && !proposed.has('width')) proposed.set('height', { id: 'height', label: labels.height,
    valueMm: defaults.height, source: 'assumed', basis: perception.kind === 'partition'
      ? 'Принята типовая отметка пола и потолка для предварительного размера. Дверь и предметы на других планах не задают масштаб перегородки.'
      : 'Принят исходный габарит для видимого типа изделия.' });
  if (front) for (const axis of ['width', 'height'] as const) {
    const other = proposed.get(axis === 'width' ? 'height' : 'width');
    if (!other || proposed.has(axis)) continue;
    const amount = other.valueMm * (axis === 'width' ? front.ratio : 1 / front.ratio);
    if (!valid(amount)) continue;
    const valueMm = approximate(amount);
    proposed.set(axis, { id: axis, label: labels[axis], valueMm, source: 'estimated',
      basis: 'Пропорция полного фронтального вида №' + front.image + ' при принятом смежном габарите.',
      scale: { anchorId: other.id, factor: valueMm / other.valueMm } });
  }
  for (const axis of ['width', 'height', 'depth'] as const) if (!proposed.has(axis)) proposed.set(axis, {
    id: axis, label: labels[axis], valueMm: defaults[axis], source: 'assumed', basis: axis === 'depth'
      ? 'Глубина не определяется по фронтальному снимку. Принята для эскизной сборки.' :
      'Полный фронтальный размер не читается. Принято предварительное значение для этого типа изделия.',
  });
  if (!anchors.has('anchorDoorHeight')) {
    const door = (perception.anchors ?? []).find(item => item.kind === 'door' && options.imageSizes[item.image - 1]);
    const height = door && anchorDimension(door, 'height', options);
    if (height && door) anchors.set(height.id, { ...height,
      basis: height.basis + ' Дверь на фото №' + door.image + ' показана как отдельный ориентир. Перенос её масштаба на изделие не подтверждён.' });
  }
  return [{ id: 'product', label: perception.kind==='partition'?'Габариты перегородки':perception.subject, dimensions: ['width', 'height', 'depth'].map(axis => proposed.get(axis as Axis)!) },
    ...(anchors.size ? [{ id: 'scale-reference', label: 'Ориентир масштаба', dimensions: [...anchors.values()] }] : [])];
}
