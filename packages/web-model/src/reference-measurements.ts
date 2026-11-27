import type { Envelope } from './dimensions.js';

const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е');
const number = String.raw`(?<![\p{L}\d])(\d+(?:[.,]\d+)?)`;
const unit = String.raw`\s*(мм|см|mm|cm|м(?!\p{L}))?(?![\p{L}\d])`;
const axisWord = String.raw`(высот[ауыоеий]*|ширин[ауыоеий]*|глубин[ауыоеий]*)`;
const axisOf = (word: string): keyof Envelope => word.startsWith('выс') ? 'height' : word.startsWith('шир') ? 'width' : 'depth';
const unitFactor = (value: string) => /^(см|cm)$/u.test(value) ? 10 : value === 'м' ? 1000 : 1;

/** Read dimensions within one noun's clause. “30 см в высоту и 15 в ширину” shares the unit. */
function readAxes(clause: string): Envelope {
  const spans: { start: number; end: number; axis: keyof Envelope; value: number; unit?: string }[] = [];
  for (const match of clause.matchAll(new RegExp(number + unit + String.raw`\s+(?:в|по)\s+` + axisWord, 'gu'))) {
    spans.push({ start: match.index, end: match.index + match[0].length, axis: axisOf(match[3]), value: Number(match[1].replace(',', '.')), unit: match[2] });
  }
  for (const match of clause.matchAll(new RegExp(String.raw`(?<!\p{L})` + axisWord +
    String.raw`(?:\s+[\p{L}-]+){0,3}?\s*(?:[=:–—-]\s*)?` + number + unit, 'gu'))) {
    const end = match.index + match[0].length;
    if (axisOf(match[1]) === 'height' && /(?<!\p{L})на\s*$/u.test(clause.slice(0, match.index))) continue;
    if (spans.some(span => match.index < span.end && span.start < end)) continue;
    spans.push({ start: match.index, end, axis: axisOf(match[1]), value: Number(match[2].replace(',', '.')), unit: match[3] });
  }
  const units = new Set(spans.flatMap(span => span.unit ? [unitFactor(span.unit)] : []));
  const shared = units.size === 1 ? [...units][0] : 1;
  const dimensions: Envelope = {};
  for (const span of spans) {
    const mm = span.value * (span.unit ? unitFactor(span.unit) : shared);
    if (mm > 0 && mm <= 12000) dimensions[span.axis] = mm;
  }
  return dimensions;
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

function clauses(text: string) {
  return normalize(text).split(/[\n;!?]|\.(?!\d)|,(?!\d)|\s+(?:а|но)\s+|\s+и\s+(?!(?:высот|ширин|глубин|около|примерно|\d))(?=\p{L}+\s+[^.!?\n,]*?\d)/u);
}

function describes(clause: string, label: string) {
  const head = clause.replace(/(?:фото|кадр[ае]?|сним(?:ок|ке)|изображени[иея])\s*№?\s*\d+/gu,'').split(/\d/u, 1)[0];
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
