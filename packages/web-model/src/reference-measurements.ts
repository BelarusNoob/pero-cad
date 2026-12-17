import type { Envelope } from './dimensions.js';

const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е');
const magnitude = String.raw`\d+(?:[ \u00a0]\d{3})*(?:[.,]\d+)?`;
const unitsWord = String.raw`(?:мм|см|mm|cm|м|m)(?!\p{L})`;
const number = String.raw`(?<![\p{L}\d])(` + magnitude + ')';
const unit = String.raw`\s*(` + unitsWord + String.raw`)?(?![\p{L}\d])`;
const axisTerms = String.raw`высот[ауыоеий]*|ширин[ауыоеий]*|глубин[ауыоеий]*|длинн?[ауыоеий]*|толщин[ауыоеий]*|width|height|depth|length|thickness`;
const instrumentalTerms = 'высотой|шириной|глубиной|длиной|толщиной';
const axisWord = `(${axisTerms})`, instrumentalAxis = `(${instrumentalTerms})`;
export type ReferenceDimensionAxis = keyof Envelope | 'length' | 'thickness';
const axisOf = (word: string): ReferenceDimensionAxis => /^(выс|height)/u.test(word) ? 'height' : /^(шир|width)/u.test(word) ? 'width' :
  /^(длин|length)/u.test(word) ? 'length' : /^(толщ|thickness)/u.test(word) ? 'thickness' : 'depth';
const unitFactor = (value: string) => /^(см|cm)$/u.test(value) ? 10 : /^(м|m)$/u.test(value) ? 1000 : 1;
const numeric = (value: string) => Number(value.replace(/[ \u00a0]/gu, '').replace(',', '.'));

function referenceAxisMeasurements(clause: string) {
  const spans: { start: number; end: number; axis: ReferenceDimensionAxis; value: number; unit?: string }[] = [];
  for (const match of clause.matchAll(new RegExp(number + unit + String.raw`\s+(?:(?:в|по)\s+` + axisWord + '|' + instrumentalAxis + String.raw`)(?!\p{L})`, 'gu'))) {
    spans.push({ start: match.index, end: match.index + match[0].length, axis: axisOf(match[3] ?? match[4]), value: numeric(match[1]), unit: match[2] });
  }
  for (const match of clause.matchAll(new RegExp(String.raw`(?<!\p{L})` + axisWord +
    String.raw`(?:\s+[\p{L}-]+){0,3}?\s*(?:[=:–—-]\s*)?` + number + unit, 'gu'))) {
    const end = match.index + match[0].length;
    if (axisOf(match[1]) === 'height' && /(?<!\p{L})на\s*$/u.test(clause.slice(0, match.index))) continue;
    if (spans.some(span => match.index < span.end && span.start < end)) continue;
    spans.push({ start: match.index, end, axis: axisOf(match[1]), value: numeric(match[2]), unit: match[3] });
  }
  const units = new Set(spans.flatMap(span => span.unit ? [unitFactor(span.unit)] : []));
  const shared = units.size === 1 ? [...units][0] : 1;
  return spans.map(span => ({...span, mm: span.value * (span.unit ? unitFactor(span.unit) : shared)}));
}

/** Read dimensions within one noun's clause. “30 см в высоту и 15 в ширину” shares the unit. */
export function literalReferenceAxes(text: string): Partial<Record<ReferenceDimensionAxis, number>> {
  const dimensions: Partial<Record<ReferenceDimensionAxis, number>> = {};
  for (const { axis, mm } of referenceAxisMeasurements(normalize(text))) {
    if (mm > 0 && mm <= 12000) dimensions[axis] = mm;
  }
  return dimensions;
}

const uncertainReferenceLength = /(?<!\p{L})(?:не|около|примерн\p{L}*|приблизительн\p{L}*|ориентировочн\p{L}*|порядка|предположительно|разн\p{L}*|или|about|approx\p{L}*|roughly|different|or)(?!\p{L})|(?<!\p{L})(?:от|до|up to|at least)\s+\d|[≈~±<>≤≥]\s*\d|\d\s*[-–…]\s*\d/u;

/** An authored height must be a single positive quantity, with other numbers assigned to their own axes. */
export function unambiguousReferenceHeight(text: string) {
  const clause = normalize(text);
  if (uncertainReferenceLength.test(clause)) return;
  const measurements = referenceAxisMeasurements(clause);
  const heights = measurements.filter(span => span.axis === 'height');
  if (heights.length !== 1 || [...clause.matchAll(/\d/gu)].some(({ index }) =>
    !measurements.some(span => index >= span.start && index < span.end))) return;
  const { mm } = heights[0];
  return mm > 0 && mm <= 12000 ? mm : undefined;
}

/** Read one authored length when the axis is stated by a description of its endpoints. */
export function unambiguousReferenceLength(text: string) {
  const clause = normalize(text);
  if (uncertainReferenceLength.test(clause)) return;
  const measures = [...clause.matchAll(new RegExp(number + unit, 'gu'))];
  if (measures.length !== 1 || /\d/u.test(clause.slice(0, measures[0].index) + clause.slice(measures[0].index + measures[0][0].length))) return;
  const [,value, units] = measures[0];
  const mm = numeric(value) * unitFactor(units ?? '');
  return mm > 0 && mm <= 12000 ? mm : undefined;
}

function readAxes(clause: string): Envelope {
  const {width, height, depth} = literalReferenceAxes(clause);
  return { ...(width !== undefined && {width}), ...(height !== undefined && {height}), ...(depth !== undefined && {depth}) };
}

export type PanelReferenceAxis = 'length' | 'depth' | 'thickness';

/** Read a plate's ordered measurements. A written axis order overrides the length-depth-thickness convention. */
export function literalPanelDimensions(text: string): Partial<Record<PanelReferenceAxis, number>> {
  const clause = normalize(text);
  if (/(?:^|\s)(?:не|от|до|около|примерно|приблизительно|ориентировочно|порядка|предположительно)\s+\d|[≈~]\s*\d|\d\s*[-–…]\s*\d|\b(?:about|approx\.?|approximately)\s+\d/iu.test(clause)) return {};
  const named = literalReferenceAxes(clause);
  const across = named.depth ?? (named.length !== undefined ? named.width : undefined);
  const dims: Partial<Record<PanelReferenceAxis, number>> = {
    ...(named.length !== undefined || named.width !== undefined ? { length: named.length ?? named.width } : {}),
    ...(across !== undefined && { depth: across }),
    ...(named.thickness !== undefined && { thickness: named.thickness }),
  };
  const designation = String.raw`(?:длинн?[ауыоеий]*|ширин[ауыоеий]*|глубин[ауыоеий]*|толщин[ауыоеий]*|высот[ауыоеий]*|length|width|depth|thickness|height|[дшгтвlwdth])`;
  const token = `(${magnitude})\\s*(${unitsWord})?`, titled = `(${designation})\\s*[:=]?\\s*${token}`;
  const pattern = (term: string) => new RegExp(`(?<![\\p{L}\\d])${term}\\s*[xх×]\\s*${term}(?:\\s*[xх×]\\s*${term})?(?![\\p{L}\\d]|\\s*[xх×])`, 'gu');
  const inline = [...clause.matchAll(pattern(titled))], sequence = [...clause.matchAll(pattern(token))];
  if (inline.length > 1 || !inline.length && sequence.length !== 1) return dims;
  const match = inline[0] ?? sequence[0];
  const values = (inline.length ? [match[2], match[5], match[8]] : [match[1], match[3], match[5]]).filter(Boolean);
  const units = inline.length ? [match[3], match[6], match[9]] : [match[2], match[4], match[6]];
  const sharedUnits = new Set(units.slice(0, values.length).filter(Boolean).map(unitFactor));
  const shared = sharedUnits.size === 1 ? [...sharedUnits][0] : 1;
  if (!values.length || sharedUnits.size > 1 && units.slice(0, values.length).some(value => !value)) return dims;
  const orderPattern = `${designation}\\s*[xх×]\\s*${designation}${values.length === 3 ? `\\s*[xх×]\\s*${designation}` : ''}`;
  const before = clause.slice(0, match.index), after = clause.slice(match.index + match[0].length);
  const plainOrder = new RegExp(`(?<!\\p{L})(${orderPattern})\\s*[):=—-]*\\s*$`, 'u').exec(before)?.[1] ??
    new RegExp(`^\\s*[(\\[]\\s*(${orderPattern})\\s*[)\\]]`, 'u').exec(after)?.[1];
  const words = inline.length ? [match[1], match[4], match[7]].filter(Boolean) : plainOrder?.split(/\s*[xх×]\s*/u);
  const directLength = words?.some(word => /^(?:д|l|длин\p{L}*|length)$/u.test(word));
  const order: PanelReferenceAxis[] = words?.map(word => {
    if (/^(?:г|d|глубин\p{L}*|depth)$/u.test(word)) return 'depth';
    if (/^(?:т|в|t|h|толщин\p{L}*|высот\p{L}*|thickness|height)$/u.test(word)) return 'thickness';
    return /^(?:ш|w|ширин\p{L}*|width)$/u.test(word) && directLength ? 'depth' : 'length';
  }) ?? ['length', 'depth', 'thickness'].slice(0, values.length) as PanelReferenceAxis[];
  if (order.length !== values.length || new Set(order).size !== order.length) return dims;
  for (const [i, key] of order.entries()) {
    const mm = numeric(values[i]) * (units[i] ? unitFactor(units[i]) : shared);
    if (mm > 0 && mm <= 12000 && (key !== 'thickness' || mm <= 150)) dims[key] ??= mm;
  }
  return dims;
}

export function mentionsPhotoReference(fragment: string, name: string) {
  const identity=normalize(name).split(/\s+(?:на|под|перед|над|рядом с|возле|со?)\s+/u,1)[0];
  const words = identity.match(/[\p{L}]{3,}/gu) ?? [];
  // Match the same Russian noun in its inflected form. Adjectives and location words
  // are insufficient to transfer a measurement to a different object.
  return words.filter(word => !/^(?:ширин|высот|глубин|толщин|диаметр|габарит|длин)\p{L}*$/u.test(word)
    && !/(?:ый|ий|ая|ое|ые|ный|ная)$/u.test(word)).some(word => {
    const stem = word.replace(/(?:ами|ями|ом|ем|ой|ей|а|я|ы|и|у|ю|е|ь)$/u, '');
    return stem.length >= 3 && new RegExp(String.raw`(?<!\p{L})` + stem + String.raw`(?:[а-я]{0,3})(?!\p{L})`, 'u').test(normalize(fragment));
  });
}

export function referenceMeasurementClauses(text: string) {
  const continuation = `\\s*(?:и\\s+)?(?:${magnitude}\\s*(?:${unitsWord})?\\s+(?:(?:в|по)\\s+(?:${axisTerms})|${instrumentalTerms})` +
    `|(?:${axisTerms})\\s*[-–—:=]?\\s*\\d)`;
  return text.split(new RegExp(String.raw`[\n;!?]|\.(?!\d)|,(?!\d)(?!` + continuation + String.raw`)|\s+(?:а|но)\s+|\s+и\s+(?!(?:высот|ширин|глубин|длин|толщин|около|примерно|\d))(?=\p{L}+\s+[^.!?\n,]*?\d)`, 'iu'));
}

const clauses = (text: string) => referenceMeasurementClauses(normalize(text));

function describes(clause: string, label: string) {
  const head = clause.replace(/(?:фото|кадр[ае]?|сним(?:ок|ке)|изображени[иея])\s*№?\s*\d+/gu,'').split(/\d/u, 1)[0]
    // В начале фразы «на столе предмет …» место не является владельцем размера.
    .replace(/^\s*(?:на|около|под|возле|перед|над)\s+\p{L}+\s+(?!(?:ширин|высот|глубин|размер|длин|толщин))(?=\p{L})/u,'');
  // In “чайник на тумбе 30 см” the first noun owns the measurement.
  return mentionsPhotoReference(head.split(/\s+(?:на|под|около|рядом с|возле|перед|над)\s+/u, 1)[0], label);
}

export function namedReferenceDimensions(text: string, label: string): Envelope {
  const result: Envelope = {};
  for (const clause of clauses(text)) {
    if (!describes(clause, label) || /(?:^|\s)(?:не|от|до)\s+\d|\d\s*[-–…]\s*\d|\d[^,;]*\b(?:or)\b/iu.test(clause)) continue;
    Object.assign(result, readAxes(clause));
  }
  return result;
}

/** Recover the object named in the design request, even when the vision model
 * describes a cabinet by its room function or calls its own height an anchor. */
export function requestedProductDimensions(brief:string,subject:string) {
  const names:string[]=[normalize(subject).split(/[(:,;]|\s+(?:с|со|для|из|на)\s+/u,1)[0]];
  const target=/(?:^|[.!?\n]\s*)(?:пожалуйста[, ]+)?(?:сделай(?:те)?|создай(?:те)?|построй(?:те)?|спроектируй(?:те)?|изготовь(?:те)?|нарисуй(?:те)?|нуж(?:ен|на|но))\s+(?:(?:мне|нам|этот|эту|это|такой|такую|такое|один|одну)\s+)*([^\n,.!?:;]{2,90})/gu;
  for(const m of normalize(brief).matchAll(target)){
    const name=m[1].split(/\d|\s+(?:как|в|по|с|со|для|из|на|под|высот\p{L}*|ширин\p{L}*|глубин\p{L}*)\s+/u,1)[0].trim();
    if(name.length>=3 && mentionsPhotoReference(subject,name))names.push(name);
  }
  const envelope:Envelope={};
  for(const name of new Set(names))Object.assign(envelope,namedReferenceDimensions(brief,name));
  return {envelope,names:names.filter(Boolean)};
}

/** Preserve product dimensions in mixed briefs without interpreting a sized prop as furniture. */
export function withoutReferenceMeasurements(text: string, labels: readonly string[]) {
  return clauses(text).filter(clause => !labels.some(label => describes(clause, label) && Object.keys(readAxes(clause)).length)).join('\n');
}

export function requestsReferenceScale(text: string) {
  const value=normalize(text);
  return /(?:ориентир(?:а|ом|ы)?(?!\p{L})|ориентируйся\s+(?:(?:только|именно)\s+)?на|масштаб|за\s+основу|исход[ия]\s+из\s+(?:длин|ширин|высот|глубин|диаметр|расстоян|размер|габарит)|по\s+(?:размер|габарит)[^.!?]{0,45}(?:фото|кадр)|(?:на\s+(?:фото|снимке)|в\s+кадре)[^.!?]{0,45}\d)/u.test(value) ||
    /(?:оцен|прикин|определ|рассчит|посчитай)\p{L}*[^.!?\n]{0,45}\sпо\s+(?!ral\b|каталог|смет|цен|прайс|чертеж|фото|референс|пропорци|изображени|рисунк|снимк)\p{L}/u.test(value) ||
    /^\s*(?:а\s+)?по\s+(?!ral\b|умолчани|каталог|смет|цен|прайс|прежне|фото|референс|пропорци|изображени|рисунк|снимк)\p{L}+(?:\s+\p{L}+){0,4}[.!]?\s*$/u.test(value);
}

/** Verify a model-associated physical length against the user's own words.
 * The object and the direction are selected visually; the quantity and unit
 * conversion are checked here, independently of its name or category. */
export function quotedLengthMm(text: string, quote: string | undefined, expected: number) {
  const canonical=(value:string)=>normalize(value).replace(/[\s\u00a0]+/gu,' ').trim();
  if(!quote || !canonical(text).includes(canonical(quote)) || !Number.isFinite(expected))return false;
  const measures=canonical(quote).matchAll(/(?<![\p{L}\d])(\d+(?: \d{3})*(?:[.,]\d+)?)\s*(миллиметр\p{L}*|сантиметр\p{L}*|метр\p{L}*|дюйм\p{L}*|inches|inch|мм|см|mm|cm|in(?!\p{L})|м(?!\p{L})|m(?!\p{L})|["″])?(?![\p{L}\d])/gu);
  for(const [,raw,units=''] of measures){
    const factor=/^(?:дюйм|in|["″])/u.test(units)?25.4:/^(?:см|cm|сантиметр)/u.test(units)?10:/^(?:м$|m$|метр)/u.test(units)?1000:1;
    if(Math.abs(Number(raw.replaceAll(' ','').replace(',','.'))*factor-expected)<.1)return true;
  }
  return false;
}
