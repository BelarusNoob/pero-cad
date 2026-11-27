import type { DimensionGroup, DimensionValue } from './dimension-review-types.js';
import { frontalPhotoSize, proposePhotoEnvelope, rectifyPhotoQuad, type PhotoDimensionSolveOptions } from './photo-dimension-scale.js';
import { anchoredLightPositions } from './slat-light-positions.js';
import { fitPartitionPhotoAxis } from './slat-photo-layout.js';
import type { PartitionPerception, PhotoDimensionPerception, PhotoScaleAnchor, PhotoView } from './photo-dimension-perception.js';
import type { SourceNote } from './reference-context.js';
import { mentionsPhotoReference } from './reference-measurements.js';
import { compileScene } from './scene.js';
import { modelError, webSpecSchema, type WebSpec } from './spec.js';

type ProfileId = 'slatWidth' | 'slatPitch' | 'insertWidth';
type Band = PartitionPerception['partition']['bands'][number];
type PartitionOptions = { brief: string; notes: readonly SourceNote[] };
const labels: Record<ProfileId, string> = { slatWidth: 'Ширина гладкой рейки', slatPitch: 'Шаг между центрами гладких реек', insertWidth: 'Ширина вставки' };
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е');
const round = (value: number) => Math.round(value * 1000) / 1000;
const nominal = (value: number) => Math.max(5, Math.round(value / 5) * 5);
const near = (a: number, b: number, tolerance = .1) => Math.abs(a - b) <= tolerance;
const veneerProfile = 'profile-veneered-custom';
const solidProfile = 'profile-solid-wood-custom';
const laminateProfile = 'profile-laminated-custom';
const woodBlank = 'turned-wood-custom';
const diffuser = 'component-light-diffuser';
const toneColors = { light: '#aa896c', medium: '#79604b', dark: '#513b2c', unknown: '#765a45' } as const;
const root = 'slat-partition', timber = 'slat-partition-wood', hardware = 'slat-partition-mounts', light = 'slat-partition-light';

function specifiedRails(text:string) {
  const words:Record<string,number>={одна:1,две:2,два:2,три:3,четыре:4,пять:5,шесть:6,семь:7,восемь:8,девять:9,десять:10};
  const number='(\\d{1,2}|'+Object.keys(words).join('|')+')';
  const pattern=new RegExp('(?<![\\p{L}\\d])'+number+'\\s+(?:(?:прям|гладк|деревянн)\\p{L}*\\s+)?ре(?:ек|йки)(?!\\p{L})','gu');
  const values=new Set([...normalize(text).matchAll(pattern)].map(match=>words[match[1]]??Number(match[1])));
  return values.size===1?[...values][0]:undefined;
}

export function partitionLayoutIssue(perception:PartitionPerception,options:PartitionOptions) {
  const pattern=perception.partition.pixelPattern, bands=perception.partition.bands;
  const signed=specifiedRails(options.brief)??specifiedRails(options.notes.filter(note=>note.role==='specification'&&
    note.transcribed&&!note.needsOriginal).flatMap(note=>note.requirements).join('\n'));
  const rails=bands.filter(band=>band.kind==='slat').length;
  if(pattern?.widthEvidence==='fragment')
    return 'На крупном плане различимо реек — '+pattern.visibleSlats+
      ', колонок вставок — '+pattern.visibleBeadColumns+'. Полный порядок по ширине пока не подтверждён. Покажите оба края перегородки или перечислите детали слева направо.';
  if(!pattern&&perception.detail?.framing==='side-cropped'&&perception.overview.framing!=='full')
    return 'На крупном плане видна только часть ряда. Покажите оба края перегородки или перечислите детали слева направо.';
  if(signed!==undefined&&signed!==rails)
    return 'В задании указано реек — '+signed+', в видимом ряду — '+rails+'. Уточните, какой состав принять.';
}

function partName(text: string): ProfileId | undefined {
  const words = normalize(text);
  if (/шаг|межосев/u.test(words) && /ре(?:ек|йк)/u.test(words)) return 'slatPitch';
  if (/ширин|поперечник|диаметр/u.test(words) && /вставк|шар|колонк/u.test(words)) return 'insertWidth';
  if (/ширин/u.test(words) && /ре(?:ек|йк)/u.test(words)) return 'slatWidth';
}

function partFacts(text: string) {
  const words = normalize(text);
  const span = '(\\d+(?:[.,]\\d+)?)\\s*(мм|см|м)(?!\\p{L})';
  const patterns: [ProfileId, string][] = [
    ['slatWidth', '(?:рейк\\p{L}*\\s+по|ширин\\p{L}*\\s+(?:(?:гладк\\p{L}*|деревянн\\p{L}*)\\s+)?(?:рейк\\p{L}*|реек))'],
    ['slatPitch', '(?:шаг\\s+(?:гладк\\p{L}*\\s+)?(?:реек|рейк\\p{L}*)|межосев\\p{L}*\\s+расстояни\\p{L}*\\s+реек)'],
    ['insertWidth', '(?:ширин\\p{L}*\\s+(?:декоративн\\p{L}*\\s+)?вставк\\p{L}*|диаметр\\s+шар\\p{L}*)'],
  ];
  return patterns.flatMap(([id, pattern]) => [...words.matchAll(new RegExp(pattern + '\\s*(?:[=:–—-]|равн\\p{L}*)?\\s*' + span, 'gu'))]
    .map(raw => ({ id, value: Number(raw[1].replace(',', '.')) * (raw[2] === 'м' ? 1000 : raw[2] === 'см' ? 10 : 1) })));
}

function agreed(values: readonly number[]) {
  return values.length && values.every(value => Number.isFinite(value) && value > 0 && value <= 12000 && near(value, values[0], .001))
    ? values[0] : undefined;
}

function completePatternPlane(perception: PartitionPerception) {
  const pixels = perception.partition.pixelPattern;
  if (!pixels?.completeHeight || pixels.widthEvidence === 'fragment') return;
  const view = [perception.overview, perception.detail].find(item => item?.image === pixels.image);
  if (!view || !frontalPhotoSize(view) || view.framing !== 'full' &&
      !(view.framing === 'side-cropped' && pixels.widthEvidence === 'overview')) return;
  return pixels;
}

/** An inspected room object on another plane cannot calibrate a registered partition. */
export function partitionScaleWasUnresolved(perception: PartitionPerception, options: PartitionOptions, groups: readonly DimensionGroup[]) {
  if (perception.sceneScaleReviewed && perception.scaleUnresolved) return true;
  if (!completePatternPlane(perception) || partitionLayoutIssue(perception,options)) return false;
  const height=groups.find(group=>group.id==='product')?.dimensions.find(row=>row.id==='height');
  if (height?.source!=='assumed' || height.scale || groups.some(group=>group.id==='scale-reference' && group.dimensions.length)) return false;
  const room=perception.anchors?.filter(anchor=>anchor.image===perception.overview.image && anchor.relation==='adjacent')??[];
  return room.length>0 && room.every(anchor=>(anchor.quad || anchor.span) &&
    (anchor.plane==='different' || anchor.plane==='parallel-offset'));
}

function photoMeasurements(perception: PartitionPerception, envelope: { width: DimensionValue; height: DimensionValue }, id: ProfileId) {
  const channels = [perception.overview, perception.detail].filter(view => view !== undefined);
  return (perception.partition.samples ?? []).filter(sample => sample.kind === id).flatMap(sample => {
    const view = channels.find(item => item.image === sample.image);
    if (!view) return [];
    const projected = frontalPhotoSize(view);
    const horizontal = sample.to[0] - sample.from[0];
    const pattern = perception.partition.pixelPattern;
    if (!projected || view.framing === 'partial' || Math.abs(sample.to[1] - sample.from[1]) > horizontal * .32 ||
        id === 'slatWidth' && pattern?.image === sample.image && horizontal >= pattern.pitchPx) return [];
    if (view.framing === 'full') {
      const unit = rectifyPhotoQuad(view.quad);
      const a = unit?.(sample.from), b = unit?.(sample.to);
      if (!a || !b || a.some(component => component < -.03 || component > 1.03) || b.some(component => component < -.03 || component > 1.03)) return [];
      return [{ image: sample.image, size: (b[0] - a[0]) * envelope.width.valueMm, couple: envelope.width }];
    }
    const frame = view.framing === 'side-cropped' && completePatternPlane(perception);
    return frame && frame.image === view.image ? [{ image: sample.image, size: horizontal / frame.heightPx * envelope.height.valueMm,
      couple: envelope.height }] : [];
  });
}

function signedProfileDimension(id: ProfileId, options: PhotoDimensionSolveOptions): DimensionValue | undefined {
  const requested = agreed(partFacts(options.brief).filter(item => item.id === id).map(item => item.value));
  if (requested) return { id, label: labels[id], valueMm: requested, source: 'user', basis: 'Размер явно указан в запросе.' };
  const facts = options.notes.filter(note => note.transcribed && !note.needsOriginal && ['specification', 'layout', 'mixed'].includes(note.role));
  const pasted = partFacts(facts.flatMap(note => note.requirements).join('\n'));
  const signed = agreed([...pasted.filter(item => item.id === id).map(item => item.value), ...facts.flatMap(note =>
    note.measured.filter(item => partName(item.label) === id).map(item => item.mm))]);
  if (signed) return { id, label: labels[id], valueMm: signed, source: 'measured', basis: 'Буквальный размер в приложенной спецификации или чертеже.' };
}

function heightFromProfilePlane(perception: PartitionPerception, options: PhotoDimensionSolveOptions): (DimensionValue & { id: 'height' }) | undefined {
  const pixels = completePatternPlane(perception);
  if (!pixels) return;
  const estimates = (['slatWidth', 'slatPitch'] as const).flatMap(id => {
    const reference = signedProfileDimension(id, options);
    const span = id === 'slatWidth' ? pixels.slatWidthPx : pixels.pitchPx;
    if (!reference || !span) return [];
    const valueMm = reference.valueMm * pixels.heightPx / span;
    return Number.isFinite(valueMm) && valueMm > 0 && valueMm <= 12_000 ? [{ reference, valueMm }] : [];
  });
  const proposal = estimates[0];
  if (!proposal || estimates.some(item => !near(item.valueMm, proposal.valueMm, proposal.valueMm * .12))) return;
  const valueMm = nominal(proposal.valueMm);
  return { id: 'height', label: 'Высота', valueMm, source: 'estimated',
    basis: 'По двум видимым концам реек на фото №' + pixels.image + ' и подписанному размеру «' + proposal.reference.label + '».',
    scale: { anchorId: proposal.reference.id, factor: valueMm / proposal.reference.valueMm } };
}

function profileDimension(id: ProfileId, perception: PartitionPerception, options: PhotoDimensionSolveOptions,
  envelope: { width: DimensionValue; height: DimensionValue }, standard: number): DimensionValue {
  const signed = signedProfileDimension(id, options);
  if (signed) return signed;
  const pixels = completePatternPlane(perception);
  const dots = !pixels ? undefined : id === 'slatWidth' ? pixels.slatWidthPx :
    id === 'slatPitch' ? pixels.pitchPx : pixels.beadDiameterPx;
  if (pixels && dots !== undefined) {
    const valueMm = nominal(dots * envelope.height.valueMm / pixels.heightPx);
    return { id, label: labels[id], valueMm, source: 'estimated',
      basis: 'Пиксельный рисунок крупного плана №' + pixels.image + ' при принятой высоте перегородки.',
      scale: { anchorId: envelope.height.id, factor: valueMm / envelope.height.valueMm } };
  }
  const candidates = photoMeasurements(perception, envelope, id).filter(item => item.size >= 3 && item.size <= envelope.width.valueMm * .35);
  const reference = candidates[0];
  if (reference && candidates.every(item => near(item.size, reference.size, reference.size * .14))) {
    const valueMm = nominal(reference.size);
    return { id, label: labels[id], valueMm, source: 'estimated', basis: 'Пропорция детали на фото №' + reference.image + ' при принятом масштабе изделия.',
      scale: { anchorId: reference.couple.id, factor: valueMm / reference.couple.valueMm } };
  }
  return { id, label: labels[id], valueMm: nominal(standard), source: 'assumed', basis: 'Предварительный размер по расположению видимых колонок.' };
}

const needsInserts = (bands: readonly Band[]) => bands.some(band => band.kind === 'beads' || band.kind === 'flat-insert');
const spanWidth = (band: Band, datum: { slatWidth: number; insertWidth: number; ledWidth: number }) =>
  band.kind === 'slat' ? datum.slatWidth : band.kind === 'led' ? datum.ledWidth : datum.insertWidth;

function inPartitionPlane(anchor: PhotoScaleAnchor, views: readonly PhotoView[], written: readonly string[]) {
  const name = anchor.label;
  const view = views.find(item => item.image === anchor.image);
  if (!name || !view || anchor.plane === 'different' || anchor.plane === 'parallel-offset' || anchor.relation === 'unrelated') return false;
  if (!written.some(line => mentionsPhotoReference(line, name) &&
      !/(?<!\p{L})(?:не|нет|возможно|предположительно)(?!\p{L})/iu.test(line) &&
      /в\s+(?:(?:той\s+же|одной|общей|лицевой)\s+)?плоскости\s+(?:(?:самой|корпуса|фасада|лицевой\s+стороны)\s+)?перегородк/iu.test(line))) return false;
  const points = anchor.span ? [anchor.span.from, anchor.span.to] : anchor.quad;
  const map = rectifyPhotoQuad(view.quad);
  return !!points?.every(point => map?.(point)?.every(axis => axis >= -.25 && axis <= 1.25));
}

function usablePartitionScale(perception: PartitionPerception, options: PhotoDimensionSolveOptions): PartitionPerception {
  const hidden=/нижн\p{L}*\s+(?:часть|край)|(?<!\p{L})низ(?!\p{L})|конец\s+отрезка|bottom\s+(?:edge|end)/iu;
  const occlusion=/скрыт|перекрыт|не\s+вид|за\s+(?:диван|кресл|мебел)|occlud|hidden|behind\s+(?:a\s+)?sofa/iu;
  const obscured = (text: string) => hidden.test(text) && occlusion.test(text);
  const bottom = perception.overview.framing === 'bottom-obscured' || perception.anchors?.some(anchor =>
    anchor.image === perception.overview.image && anchor.relation === 'on-product' && anchor.span?.axis === 'height' &&
    obscured([anchor.span.basis, anchor.basis].join(' ')));
  const overview: PhotoView = bottom ? { ...perception.overview, framing: 'bottom-obscured', pose: 'uncertain' } : perception.overview;
  const pattern = completePatternPlane(perception);
  const detail = perception.detail?.framing === 'side-cropped' && !pattern ? { ...perception.detail, pose: 'uncertain' as const } : perception.detail;
  const views = [overview, ...(detail ? [detail] : [])];
  const written = [options.brief, ...options.notes.filter(note => note.transcribed && !note.needsOriginal &&
    ['specification', 'layout', 'mixed'].includes(note.role)).flatMap(note => note.requirements)]
    .flatMap(text => text.split(/[;.!?\n]+/u));
  const anchors=perception.anchors?.flatMap<PhotoScaleAnchor>(anchor=>{
    const description=[anchor.span?.basis,anchor.basis].join(' ');
    // A guessed dimension of this very partition supplies no independent ruler.
    // A named fitting, a signed dimension or a printed measurement can still be one.
    if(anchor.relation==='on-product'&&anchor.span?.source==='typical'&&
       (anchor.kind==='panel'||/панел|перегородк|partition|screen/iu.test(anchor.label??'')))return [];
    if (!obscured(description) && inPartitionPlane(anchor, views, written)) return [{ ...anchor, plane: 'coplanar' as const }];
    // Retain the observed item and its independent size for the card. An external
    // object does not calibrate the plane merely because its projection is parallel.
    return [{ ...anchor, plane: 'unknown' as const, relation: 'unrelated' as const }];
  });
  const productEdges = perception.productEdges?.filter(edge => {
    const view = views.find(item => item.image === edge.image);
    return view?.framing === 'full' || view?.framing === 'bottom-obscured' && edge.axis === 'width' ||
      view?.framing === 'side-cropped' && edge.axis === 'height' && pattern?.image === view.image;
  });
  return { ...perception, anchors, overview, detail, productEdges };
}

export function proposeSlatPartitionDimensions(perception: PartitionPerception, options: PhotoDimensionSolveOptions): DimensionGroup[] {
  const heightEstimate = heightFromProfilePlane(perception, options);
  const trusted = { ...options, notes: options.notes.filter(note => !note.needsOriginal) };
  const groups = proposePhotoEnvelope(usablePartitionScale(perception, trusted), trusted, heightEstimate ? [heightEstimate] : []);
  const overall = groups[0].dimensions;
  const width = overall.find(item => item.id === 'width')!, height = overall.find(item => item.id === 'height')!;
  if (height.source === 'assumed' && !height.scale) height.basis =
    'Абсолютный масштаб перегородки по снимкам не подтверждён. Высота предложена для эскиза и требует согласования.';
  const used = new Set(overall.map(row => row.scale?.anchorId));
  for (const reference of groups.find(group => group.id === 'scale-reference')?.dimensions ?? []) {
    if (!used.has(reference.id) && !reference.basis.includes('Перенос её масштаба'))
      reference.basis = (reference.basis + ' Масштаб на плоскости перегородки не подтверждён.').slice(0, 300);
  }
  const depth = overall.find(item => item.id === 'depth')!, bands = perception.partition.bands;
  const regular = width.valueMm / bands.length;
  const slatWidth = profileDimension('slatWidth', perception, options, { width, height }, regular * .58);
  const slatPitch = profileDimension('slatPitch', perception, options, { width, height }, regular * .90);
  const insertWidth = profileDimension('insertWidth', perception, options, { width, height }, regular * .64);
  const ledWidth = Math.min(12, slatWidth.valueMm);
  const widths = { slatWidth: slatWidth.valueMm, insertWidth: insertWidth.valueMm, ledWidth };
  const occupied = bands.reduce((size, band) => size + spanWidth(band, widths), 0);
  const adjacent = bands.slice(1).filter((band, i) => band.kind === 'slat' && bands[i].kind === 'slat').length;
  if (width.source !== 'user' && width.source !== 'measured' && occupied > width.valueMm) {
    const valueMm = Math.ceil((occupied + Math.max(0, bands.length - 1) * 5) / 5) * 5;
    Object.assign(width, { valueMm, source: 'assumed', scale: undefined, basis: 'По ширине видимых деталей и монтажным промежуткам между ними.' });
  }
  if (slatPitch.source !== 'measured' && slatPitch.source !== 'user') {
    const limit = adjacent ? widths.slatWidth + Math.max(0, width.valueMm - occupied) / adjacent : widths.slatWidth;
    const corrected = Math.max(widths.slatWidth, Math.min(slatPitch.valueMm, Math.floor(limit / 5) * 5));
    if (corrected !== slatPitch.valueMm) Object.assign(slatPitch, { valueMm: corrected, source: 'assumed', scale: undefined,
      basis: 'Шаг, который допускает выбранная ширина и последовательность видимых колонок.' });
  }
  if (bands.some(band => band.kind === 'beads') && depth.source === 'assumed' && depth.valueMm < insertWidth.valueMm) {
    depth.valueMm = insertWidth.valueMm;
    depth.basis = 'Закладывает наружный поперечник деревянной шаровой вставки.';
  }
  const proposed = [...groups, { id: 'partition-profile', label: 'Рейки и вставки', dimensions: [slatWidth, slatPitch,
    ...(needsInserts(bands) ? [insertWidth] : [])] }];
  reviewSlatPartitionAxis(perception, proposed);
  return proposed;
}

function confirmationValues(groups: readonly DimensionGroup[], bands: readonly Band[]) {
  const all = groups.flatMap(group => group.dimensions);
  const read = (id: string, label: string) => {
    const entries = all.filter(item => item.id === id);
    const value = entries.length === 1 ? entries[0].valueMm : undefined;
    if (value === undefined || !Number.isFinite(value) || value <= 0 || value > 12000)
      throw modelError('MODEL_INVALID', label + ' должна быть задана одним положительным размером в миллиметрах.');
    return value;
  };
  const width = read('width', 'Ширина перегородки'), height = read('height', 'Высота перегородки'), depth = read('depth', 'Глубина перегородки');
  const slatWidth = read('slatWidth', labels.slatWidth), slatPitch = read('slatPitch', labels.slatPitch);
  const insertWidth = needsInserts(bands) ? read('insertWidth', labels.insertWidth) : slatWidth;
  return { width, height, depth, slatWidth, slatPitch, insertWidth, ledWidth: Math.min(12, slatWidth) };
}

function observedAxis(perception: PartitionPerception, size: ReturnType<typeof confirmationValues>) {
  const centres = perception.partition.pixelPattern?.bandCentresPx, { bands } = perception.partition;
  if (!centres) return;
  return fitPartitionPhotoAxis(bands.map(band => band.kind), centres, bands.map(band => spanWidth(band, size)));
}

/** Re-evaluate free estimates before offering the card. Stated or measured values stay intact. */
export function reviewSlatPartitionAxis(perception: PhotoDimensionPerception, groups: readonly DimensionGroup[]) {
  if (perception.kind !== 'partition' || !perception.partition.pixelPattern?.bandCentresPx) return;
  const bands = perception.partition.bands;
  let size: ReturnType<typeof confirmationValues>;
  try { size = confirmationValues(groups, bands); } catch { return; }
  const axis = observedAxis(perception, size);
  if (!axis) return;
  const entries = groups.flatMap(group => group.dimensions);
  const width = entries.find(row => row.id === 'width')!, pitch = entries.find(row => row.id === 'slatPitch')!;
  const signed = (value: DimensionValue) => value.source === 'user' || value.source === 'measured';
  const widthHeld = signed(width), pitchHeld = signed(pitch);
  const pattern=perception.partition.pixelPattern, marks=pattern.bandCentresPx!;
  const endStock=(spanWidth(bands[0],size)+spanWidth(bands.at(-1)!,size))/2;
  // Once both ends of the rails are visible in the close-up, keep the X
  // scale tied to that same view's height. A guessed width in another view
  // would stretch the already verified rhythm of the front plane.
  const measuredAspectWidth=completePatternPlane(perception)&&marks.length===bands.length?
    nominal(endStock+(marks.at(-1)!-marks[0])*size.height/pattern.heightPx):undefined;
  const closestWidth = Math.ceil(axis.minWidthMm / 5) * 5;
  const shownPitch = (size: number) => Math.round(axis.pitchAtWidth(size) * 10) / 10;
  const confirmedLayout = (start: number, range: number, fixedStep?: number) => {
    for (let extra = 0; extra <= range; extra += 5) {
      const w = start + extra, p = fixedStep ?? shownPitch(w);
      if (!(w >= closestWidth - 5 && w <= 12000 && p >= size.slatWidth)) continue;
      const layout = axis.fit(w, p);
      if (layout && layout.maxError <= .008) return { w, p };
    }
  };
  const offeredWidth = widthHeld ? width.valueMm : pitchHeld ? Math.round(axis.widthAtPitch(pitch.valueMm)) :
    Math.max(measuredAspectWidth??width.valueMm, closestWidth);
  const result = confirmedLayout(offeredWidth, widthHeld || pitchHeld ? 0 : 45, pitchHeld ? pitch.valueMm : undefined);
  if (result) {
    const { w, p } = result;
    if (!widthHeld && (!near(width.valueMm, w, .001) || measuredAspectWidth!==undefined&&!pitchHeld))
      Object.assign(width, { valueMm:w, source:'estimated',
        scale:measuredAspectWidth!==undefined&&!pitchHeld?{anchorId:'height',factor:w/size.height}:undefined,
        basis:measuredAspectWidth!==undefined&&!pitchHeld?
          'Ширина видимых полос по крупному плану в том же масштабе, что и принятая полная высота.':
          'Оценка по наблюдаемым положениям полос с учётом ширин реек, вставок и выбранного шага.' });
    if (!pitchHeld) Object.assign(pitch, { valueMm: p, source: 'estimated', scale: { anchorId: width.id, factor: p / w },
      basis: 'Согласованный по видимому шагу центров и ширине перегородки. Вставки сохраняют отдельные промежутки.' });
    return;
  }
  const suggested = confirmedLayout(Math.max(closestWidth, measuredAspectWidth??width.valueMm), 45);
  const keepingPitch = pitchHeld && confirmedLayout(Math.round(axis.widthAtPitch(pitch.valueMm)), 5, pitch.valueMm);
  const alternative = suggested ? `Для видимых пропорций можно принять ширину около ${suggested.w} мм и шаг около ${suggested.p} мм.` :
    'Уточните габарит или размеры реек и вставок.';
  const extra = keepingPitch && keepingPitch.w !== width.valueMm && keepingPitch.w !== suggested?.w ?
    ` При сохранении заданного шага подойдёт ширина около ${keepingPitch.w} мм.` : '';
  return `Заданные ширина, шаг и ширины деталей не складываются в наблюдаемое положение полос. ${alternative}${extra}`;
}

function layoutBands(bands: readonly Band[], size: ReturnType<typeof confirmationValues>) {
  const widths = bands.map(band => spanWidth(band, size));
  const standardGap = size.slatPitch - size.slatWidth;
  if (standardGap < -.001) throw modelError('MODEL_INVALID', 'Шаг центров меньше ширины гладкой рейки.');
  const adjustable = bands.slice(1).map((band, i) => band.kind !== 'slat' || bands[i].kind !== 'slat');
  let n = adjustable.filter(Boolean).length;
  let residual = size.width - widths.reduce((sum, item) => sum + item, 0) - (adjustable.length - n) * standardGap;
  if (!n && adjustable.length > 1 && !near(residual, 0, .001)) {
    adjustable[adjustable.length - 1] = true;
    n = 1;
    residual += standardGap;
  }
  if (residual < -.001 || (!n && !near(residual, 0, .001)))
    throw modelError('MODEL_INVALID', 'Указанные рейки, вставки и шаг не помещаются в подтверждённую ширину перегородки.');
  const between = n ? Math.max(0, residual / n) : 0;
  let x = 0;
  return { layout: bands.map((band, i) => {
    const position = { band, x: round(x), width: widths[i] };
    x += widths[i] + (adjustable[i] ? between : standardGap);
    return position;
  }), alternateGapMm: n ? round(between) : undefined };
}

function currentKelvin(perception: PartitionPerception, options: PartitionOptions) {
  const printed = (text: string) => [...normalize(text).matchAll(/(?<!\d)([1-6]\d{3})\s*(?:к|k|кельвин\p{L}*)(?![\p{L}\d])/gu)]
    .map(match => Number(match[1])).filter(value => value >= 1800 && value <= 6500);
  const direct = agreed(printed(options.brief));
  const remarks = options.notes.filter(note => note.transcribed && (note.role === 'specification' || note.role === 'mixed'))
    .flatMap(note => note.requirements);
  const localized = perception.partition.ledKelvinEvidence === 'local-ocr' ? perception.partition.ledKelvin : undefined;
  return direct ?? localized ?? agreed(printed(remarks.join('\n')));
}

type Solid = NonNullable<WebSpec['solids']>[number];
const uprightRotation: Solid['rotation'] = [-Math.SQRT1_2, 0, 0, Math.SQRT1_2];

function beadShape(diameter: number, bore: number): Solid['geometry'] {
  const radius = diameter / 2;
  const half = Math.sqrt(radius * radius - bore * bore);
  const lower: [number, number] = [bore, radius - half], upper: [number, number] = [bore, radius + half];
  const equator: [number, number] = [radius, radius], center: [number, number] = [0, radius];
  return { kind: 'turned', profile: [
    { type: 'arc', start: lower, end: equator, center, clockwise: false },
    { type: 'arc', start: equator, end: upper, center, clockwise: false },
    { type: 'line', start: upper, end: lower },
  ] };
}

function lightSlots(levels: readonly number[], count: number) {
  const slots = new Set<number>();
  for (const level of [...new Set(levels)].sort((a, b) => a - b)) {
    const desired = level * count - .5;
    const next = Array.from({ length: count }, (_, i) => i).filter(i => !slots.has(i))
      .sort((a, b) => Math.abs(a - desired) - Math.abs(b - desired))[0];
    if (next !== undefined) slots.add(next);
  }
  return slots;
}

export function compileSlatPartition(raw: PhotoDimensionPerception, groups: readonly DimensionGroup[], options: PartitionOptions) {
  if (raw.kind !== 'partition') throw modelError('MODEL_INVALID', 'Для построения перегородки нужна её визуальная разметка.');
  const issue=partitionLayoutIssue(raw,options);
  if(issue)throw modelError('MODEL_INVALID',issue);
  const { bands, mounting, finish } = raw.partition;
  const size = confirmationValues(groups, bands), { width, height, depth } = size;
  const axis = observedAxis(raw, size), measured = axis?.fit(width, size.slatPitch);
  const matched = measured && measured.maxError <= .008;
  const { layout, alternateGapMm } = matched ? { layout: bands.map((band, i) =>
    ({ band, x: round(measured.positions[i]), width: spanWidth(band, size) })), alternateGapMm: undefined } : layoutBands(bands, size);
  const hasBeads = bands.some(band => band.kind === 'beads');
  if (hasBeads && (size.insertWidth > depth + .001 || 2 * size.insertWidth > height))
    throw modelError('MODEL_INVALID', 'Поперечник шаровой вставки не помещается в глубину или высоту перегородки.');
  const kelvin = currentKelvin(raw, options), displayKelvin = kelvin === undefined ? '' : ' ' + kelvin + ' K';
  const signedFinish = [options.brief, ...options.notes.filter(note => note.role === 'specification' && note.transcribed)
    .flatMap(note => note.requirements)].join('\n');
  const verifiedVeneer = /шпон/iu.test(signedFinish);
  const confirmedSolid = /(?:рейк\p{L}*|профил\p{L}*|сто[йе]к\p{L}*|корпус\p{L}*)[^,.\n;]{0,48}(?:массив|цельн\p{L}*\s+древесин)|(?:массив|цельн\p{L}*\s+древесин)[^,.\n;]{0,48}(?:рейк|профил|сто[йе]к)/iu.test(signedFinish);
  const solidWood = confirmedSolid || (!verifiedVeneer && finish.wood === 'solid-wood');
  const laminate = !verifiedVeneer && !solidWood && (finish.wood === 'laminate' || /ламинат|лдсп/iu.test(signedFinish));
  const profileMaterial = solidWood ? solidProfile : laminate ? laminateProfile : veneerProfile;
  const title = raw.subject.slice(0, 140), panels: Partial<WebSpec['panels'][number]>[] = [], solids: Solid[] = [];
  const pixelPattern = raw.partition.pixelPattern;
  let nLights = 0, beadColumn = 0;
  for (const [index, { band, x, width: laneWidth }] of layout.entries()) {
    const n = index + 1, localId = 'partition-' + n;
    if (band.kind !== 'beads') {
      const led = band.kind === 'led';
      if (led) nLights++;
      panels.push({ id: localId, name: led ? 'Линейный рассеиватель LED' + displayKelvin :
        band.kind === 'slat' ? 'Деревянная рейка ' + n : 'Деревянная вставка ' + n, x, y: 0, z: 0, plane: 'xy',
        role: 'partition', groupId: led ? light : timber, materialId: led ? diffuser : profileMaterial, uSize: laneWidth, vSize: height,
        thickness: led ? Math.min(6, depth) : depth, band: false });
      continue;
    }
    const limit = Math.floor(height / laneWidth), suggested = band.beadCount ?? Math.max(2, Math.floor(height / (laneWidth * 1.1)));
    const observed = pixelPattern?.visibleBeads[beadColumn];
    beadColumn++;
    if (pixelPattern?.completeHeight && observed === suggested && suggested > limit)
      throw modelError('MODEL_INVALID', 'В подтверждённую высоту не помещаются видимые ' + suggested +
        ' шаровых вставок. Скорректируйте высоту или ширину вставки.');
    const count = Math.min(limit, suggested), pitch = height / count, diameter = laneWidth;
    if (solids.length + count + 1 > 200) throw modelError('MODEL_INVALID', 'Число точёных вставок превышает вместимость CAD. Увеличьте их поперечник.');
    const xCenter = round(x + laneWidth / 2), zCenter = round(depth / 2);
    const rodRadius = Math.min(5, laneWidth / 8);
    solids.push({ id: localId + '-rod', name: 'Ось деревянной колонки ' + n, groupId: hardware, role: 'hardware',
      x: xCenter, y: 0, z: zCenter, materialId: 'metal-aluminum-graphite', rotation: uprightRotation,
      geometry: { kind: 'revolution', height, bottomRadius: rodRadius, topRadius: rodRadius } });
    const measuredLights = pixelPattern?.completeHeight && observed === suggested ?
      anchoredLightPositions(band.lightLevels ?? [], count, height, diameter) : undefined;
    const illuminated = measuredLights?.illuminated ?? lightSlots(band.lightLevels ?? [], count);
    const geometry = beadShape(diameter, rodRadius + Math.min(.6, diameter / 16));
    for (let i = 0; i < count; i++) {
      const emits = illuminated.has(i);
      if (emits) nLights++;
      solids.push({ id: localId + '-insert-' + (i + 1), name: emits ? 'Световой шар LED' + displayKelvin + ' · ' + n + '.' + (i + 1) :
        'Точёная деревянная вставка ' + n + '.' + (i + 1), groupId: emits ? light : timber, role: emits ? 'lighting' : 'decor',
        x: xCenter, y: round((measuredLights?.positions[i] ?? (i + .5) * pitch) - diameter / 2), z: zCenter, rotation: uprightRotation,
        materialId: emits ? diffuser : woodBlank, geometry });
    }
  }
  if (!panels.some(part => part.thickness === depth) && (!hasBeads || !near(size.insertWidth, depth, .001)))
    throw modelError('MODEL_INVALID', 'Подтверждённую глубину должна образовывать физическая рейка или вставка перегородки.');
  const details = [solidWood ? (confirmedSolid ? 'Рейки предусмотрены из массива по спецификации.' : 'Для эскиза принят профиль из массива.') :
    laminate ? 'Для эскиза принят ламинированный профиль.' :
    (verifiedVeneer ? 'Отделка реек натуральным шпоном по спецификации. Основа уточняется.' :
      'Для эскиза принята отделка натуральным шпоном. Основа уточняется.'),
    ...(hasBeads ? ['Для вставок предусмотрены точёные деревянные заготовки. Порода по подбору.'] : []),
    ...(/тонировк/iu.test(signedFinish) ? ['Тон подобран по изображению образца.'] : []),
    ...(pixelPattern?.widthEvidence==='overview'?['Порядок реек и вставок по крупному плану сверён с полной шириной на общем виде.']:
      pixelPattern?.clippedWidth?['На крупном плане различимо реек '+pixelPattern.visibleSlats+
        ', колонок вставок '+pixelPattern.visibleBeadColumns+'. Принята видимая последовательность.']:[]),
    ...(pixelPattern && !pixelPattern.completeHeight ? ['Оба конца шаровых колонок не видны. Число вставок по высоте принято предварительно.'] : []),
    ...(axis ? [matched ? 'Положения реек и вставок перенесены с видимых осей при сохранении подтверждённых размеров.' :
      'Межосевые положения отличаются от фото при сохранении заданной ширины, шага и сечения деталей.'] : []),
    ...(nLights ? ['Подсветка LED' + displayKelvin + ' представлена отдельными рассеивателями.'] : []),
    ...(mounting === 'floor-ceiling' ? ['Рейки и оси простираются между отметками пола и потолка.'] : []),
    ...(alternateGapMm !== undefined && !near(alternateGapMm, size.slatPitch - size.slatWidth) ?
      ['В переходах между различными деталями выдержан зазор ' + alternateGapMm + ' мм.'] : []),
  ];
  const spec = webSpecSchema.parse({ version: 1, name: title, modules: [], panels, solids,
    groups: [{ id: root, name: title }, { id: timber, parentId: root, name: 'Деревянные рейки и вставки' },
      ...(hasBeads ? [{ id: hardware, parentId: root, name: 'Оси точёных вставок' }] : []),
      ...(nLights ? [{ id: light, parentId: root, name: 'Подсветка LED' + displayKelvin }] : [])],
    objectEdits: [{ action: 'setAppearance', target: { kind: 'group', id: timber }, color: finish.color ?? toneColors[finish.tone],
      texture: { image: 'pale-oak-grain', rotationDeg: 0, scaleMm: 600 } }], assumptions: details });
  const scene = compileScene(spec);
  const actual = scene.bounds.max.map((coordinate, i) => coordinate - scene.bounds.min[i]);
  if (actual.some((amount, index) => !near(amount, [width, height, depth][index])))
    throw modelError('MODEL_INVALID', 'Физические крайние детали перегородки не сходятся с подтверждённым габаритом.');
  const text = title + ' — ' + [width, height, depth].join(' × ') + ' мм. ' + details.join(' ');
  return { spec, text };
}
