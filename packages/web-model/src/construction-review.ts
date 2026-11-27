import type { ConstructionPhotoRegion } from './construction-photos.js';
import { bodyReturnSketchNote, bodyReturnUnknownNote, drawerTopSketchNote, readConstructionInstructions, resolveObservedBodyCorners,
  sketchObservedDrawerTopEdges, visiblePlinthJoint } from './construction-evidence.js';
import type { FastImageSize } from './fast-perception.js';
import type { PhotoDimensionPerception } from './photo-dimension-perception.js';
import { photoCaseworkHardware } from './fast-casework-hardware.js';
import type { SourceNote } from './reference-context.js';
import { verifiedReferenceCounts } from './reference-intent.js';
import { specifiedStorageInventory } from './storage-inventory.js';
import { discardDisplacedProjectingPulls, observesPullOnFace } from './casework-pull-localization.js';
import { excludesObservedSeat, ownsSeatBelowOpening } from './photo-casework-accessories.js';
import { statesStationarySeatBase } from './fast-casework-observation.js';
import { requestsCabinetBodyOnly } from './casework-mount-datum.js';

type Cabinet = Extract<PhotoDimensionPerception, { kind: 'cabinet' }>;
type Body = NonNullable<Cabinet['cabinet']>;
type Face = Body['faces'][number];
type Box = Face['bbox'];
type Feature = 'pulls' | 'returns' | 'pocket' | 'mount' | 'drawers';
export type ConstructionReview = { features: Feature[]; regions: ConstructionPhotoRegion[]; message: string; signedDrawers?: number };

export function retainObservedConstruction(observation: PhotoDimensionPerception, brief: string, notes: readonly SourceNote[] = []): PhotoDimensionPerception {
  if (observation.kind !== 'cabinet' || !observation.cabinet || !observation.sources.some(source =>
    source.image === observation.overview.image && source.role === 'appearance')) return observation;
  const faces = sketchObservedDrawerTopEdges(observation.cabinet.faces, brief, notes);
  const { corners, settled } = resolveObservedBodyCorners(observation, brief, notes);
  const uncertainties = (observation.constructionUncertainty ?? []).filter(note => !settled || note !== bodyReturnUnknownNote);
  if (corners?.basis === bodyReturnSketchNote) uncertainties.push(bodyReturnSketchNote);
  if (faces !== observation.cabinet.faces) uncertainties.push(drawerTopSketchNote);
  return { ...observation, cabinet: { ...observation.cabinet, faces, frontCorners: corners },
    constructionUncertainty: uncertainties.length ? [...new Set(uncertainties)] : undefined };
}

const width = (b: Box) => b[2] - b[0];
const height = (b: Box) => b[3] - b[1];
const area = (b: Box) => width(b) * height(b);
const union = (rows: Box[]): Box => [Math.min(...rows.map(b => b[0])), Math.min(...rows.map(b => b[1])),
  Math.max(...rows.map(b => b[2])), Math.max(...rows.map(b => b[3]))];
const overlap = (a: Box, b: Box) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
  Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
function certainPull(face: Face) {
  const p = face.pull;
  if (!p || p.form === 'seam' || p.form === 'uncertain') return false;
  if (p.kind === 'push') return p.evidence === 'brief';
  if (p.kind !== 'recessed') return p.form === 'projecting' && !!p.bbox && !p.openEdge && !p.milling;
  if (p.milling === 'face-groove') {
    const box = p.bbox;
    // A surface groove needs a localized contour wholly inside the face. A
    // verbal claim about an upper edge does not settle the machining topology.
    return p.form !== 'projecting' && !p.openEdge && !!box &&
      box[0] >= face.bbox[0] + 2 && box[1] >= face.bbox[1] + 2 &&
      box[2] <= face.bbox[2] - 2 && box[3] <= face.bbox[3] - 2;
  }
  if (p.milling !== 'edge-open' || !p.openEdge || !p.bbox) return false;
  if (p.openEdge === 'free') return true;
  const side = { left: 0, top: 1, right: 2, bottom: 3 }[p.openEdge];
  const span = side % 2 ? height(face.bbox) : width(face.bbox);
  return Math.abs(face.bbox[side] - p.bbox[side]) <= Math.max(4, span * .065);
}
function candidatePockets(cabinet: Body) {
  return (cabinet.pockets ?? []).filter(pocket => pocket.shape === 'inset' && [pocket.back, pocket.wallFront].some(plane =>
    plane?.some((coordinate, index) => Math.abs(coordinate - pocket.opening[index]) > 3)) &&
      !(cabinet.accessories ?? []).some(item => item.kind === 'seat' &&
        overlap(pocket.opening, item.bbox) > width(item.bbox) * height(item.bbox) * .08));
}
const certainPocket = (cabinet: Body) => candidatePockets(cabinet).length > 0;
const certainSupport = (cabinet: Body) => cabinet.mounting?.support && cabinet.mounting.support !== 'unknown' &&
  !(cabinet.mounting.support === 'wall' && !cabinet.mounting.gap) &&
  !(cabinet.mounting.support === 'plinth' && (cabinet.mounting.gap || !visiblePlinthJoint(cabinet.mounting.basis)));

const drawerCount = (faces: readonly Face[]) => faces.reduce((sum, face) => sum + (face.kind === 'drawer' ? face.count ?? 1 : 0), 0);
function signedVisibleDrawers(brief: string, notes: readonly SourceNote[]) {
  const cards = notes.filter(note => note.role === 'specification' && (!note.needsOriginal || note.transcribed));
  const signed = [brief, ...cards.flatMap(note => [...note.requirements, ...note.layout])];
  if (signed.some(line => /внутренн\p{L}*\s+(?:выдвижн\p{L}*\s+)?ящик|ящик\p{L}*\s+за\s+двер/iu.test(line))) return;
  const counts = new Set([photoCaseworkHardware(signed).drawers?.count, verifiedReferenceCounts(brief).drawers,
    specifiedStorageInventory(brief, cards).drawers].filter(value => value !== undefined));
  if (counts.size === 1) return [...counts][0];
}

const focus: Record<Feature, string> = {
  pulls: 'Проверь боковые и верхние кромки каждого различимого фасада. Отличи обычный шов, паз с замкнутым контуром и выборку, открытую на конкретную кромку. Если рельеф не виден, оставь milling=uncertain. Включи bbox реально видимого захвата. Наружную деталь называй ручкой только при явном выступе и собственном контуре.',
  returns: 'Сверь с обеих сторон неподвижную обвязку за пределами отдельных выдвижных фасадов. Укажи front-to-side, если её передняя плоскость поворачивает в боковину. Face-only — радиус самого подвижного фасада. Опиши видимый стык или поворот в basis. Не назначай радиус в миллиметрах.',
  pocket: 'Сверь вход освещённого кармана, ближний слой стены и видимую глубинную плоскость. Найди нижний откос окна отдельно от сиденья. Если между окном и сиденьем есть глухая часть, останови opening на действительном дне окна. Отдели его от выступающей полки. Укажи opening, wallFront и back именно как отдельные рамки, где эти границы видно. Не повторяй одну рамку для трёх плоскостей. Разметь видимые seat, light и ряды hooks. Если под сиденьем различим отдельный выдвижной фасад, укажи его как drawer.',
  mount: 'Сверь полосу пола под корпусом и отдельно детали у задней стенки. Цвет полосы не означает опору. Для цоколя опиши видимый торец или физический стык опоры с корпусом. Если сопряжение не видно, support=unknown. Подтверждённый просвет всё равно верни в gap.',
  drawers: 'Сверь неподписанные полосы фасадов и нижнюю область под видимым сиденьем. Отметь bbox каждого отдельно различимого выдвижного фасада (faces.kind=drawer), включая настоящий нижний шов. Сиденье и декоративное дно остаются отдельными деталями. Скрытые ящики не размечай как видимые.',
};

export function planConstructionReview(observation: PhotoDimensionPerception, brief: string, sizes: readonly FastImageSize[],
  notes: readonly SourceNote[] = []): ConstructionReview | undefined {
  if (observation.kind !== 'cabinet' || !observation.cabinet) return;
  const { overview, cabinet } = observation, size = sizes[overview.image - 1];
  if (!size || !observation.sources.some(source => source.image === overview.image && source.role === 'appearance')) return;
  const stated = readConstructionInstructions(brief);
  if (stated.pulls.length || stated.frontCorners || stated.mounting || stated.pocket) return;
  const drawers = cabinet.faces.filter(face => face.kind === 'drawer');
  const countedDrawers = drawerCount(drawers), signedDrawers = signedVisibleDrawers(brief, notes);
  const drawerRow = countedDrawers >= 2;
  const doubtfulDrawers = drawerRow && drawers.some(face => !certainPull(face));
  const doubtfulDoors = cabinet.faces.some(face => face.kind === 'door' && face.pull?.kind === 'recessed' && !certainPull(face));
  const relevant = cabinet.accessories?.filter(item => item.kind === 'seat' || item.kind === 'light') ?? [];
  const unresolvedOwners = (cabinet.accessories ?? []).filter(item => item.pocketId &&
    !cabinet.pockets?.some(pocket => pocket.id === item.pocketId && pocket.shape === 'inset'));
  const openings = cabinet.faces.filter(face => face.kind === 'open');
  const pocketArea = openings.length > 0 && (relevant.length > 0 || unresolvedOwners.length > 0 || !!cabinet.pockets?.length ||
    openings.some(face => /ниш|карман|углублен|подсветк/iu.test(face.finish ?? '')));
  const features: Feature[] = [];
  if (doubtfulDrawers || doubtfulDoors) features.push('pulls');
  if (doubtfulDrawers && !resolveObservedBodyCorners(observation, brief, notes).settled) features.push('returns');
  if (pocketArea && (!certainPocket(cabinet) || unresolvedOwners.length > 0 ||
    relevant.some(item => item.kind === 'seat' && (!item.projection || item.projection === 'uncertain')))) features.push('pocket');
  if ((drawerRow || pocketArea) && !requestsCabinetBodyOnly(brief) && !certainSupport(cabinet)) features.push('mount');
  if (signedDrawers !== undefined && signedDrawers > countedDrawers) features.push('drawers');
  if (!features.length) return;
  const xs = overview.quad.map(point => point[0]), ys = overview.quad.map(point => point[1]);
  const body: Box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  const pad = (box: Box, px = Math.max(8, width(body) * .06), py = Math.max(9, height(body) * .065)): ConstructionPhotoRegion => ({
    image: overview.image, boundsPx: [Math.max(0, Math.floor(box[0] - px)), Math.max(0, Math.floor(box[1] - py)),
      Math.min(size.width, Math.ceil(box[2] + px)), Math.min(size.height, Math.ceil(box[3] + py))],
  });
  const regions: ConstructionPhotoRegion[] = [];
  if (features.includes('pulls')) {
    const groups = doubtfulDrawers ? drawers.map(face => face.bbox) : cabinet.faces.flatMap(face => {
      if (face.kind !== 'door' || !face.pull || certainPull(face)) return [];
      if (face.pull.bbox) return [face.pull.bbox];
      const [left, top, right, bottom] = face.bbox;
      const band = Math.ceil(width(face.bbox) * .22);
      return [face.pull.openEdge === 'right' ? [right - band, top, right, bottom] as Box :
        face.pull.openEdge === 'left' ? [left, top, left + band, bottom] as Box : face.bbox];
    });
    if (groups.length) regions.push(pad(union(groups)));
  }
  if (features.includes('returns')) regions.push(pad([body[0], body[1], body[2], Math.round(body[1] + height(body) * .32)]));
  if (features.includes('pocket')) {
    const attachments = [...new Set([...relevant, ...unresolvedOwners])];
    const located = attachments.length ? attachments.map(item => item.bbox) : cabinet.pockets?.length ? cabinet.pockets.map(pocket => pocket.opening) :
      openings.filter(face => /ниш|карман|углублен|подсветк/iu.test(face.finish ?? '')).map(face => face.bbox);
    if (located.length) regions.push(pad(union(located), .11 * width(body), .075 * height(body)));
  }
  const lower: Box[] = [];
  if (features.includes('mount')) lower.push([body[0], Math.round(body[3] - height(body) * .12), body[2], body[3]]);
  if (features.includes('drawers')) {
    const seats = relevant.filter(item => item.kind === 'seat');
    const open = [...openings].sort((a, b) => b.bbox[3] - a.bbox[3])[0]?.bbox ?? body;
    if (seats.length === 1) lower.push([seats[0].bbox[0], seats[0].bbox[1], seats[0].bbox[2], body[3]]);
    else if (drawers.length) lower.push(union(drawers.map(face => face.bbox)));
    else lower.push([open[0], Math.max(open[1], Math.round(body[3] - height(body) * .30)), open[2], body[3]]);
  }
  if (lower.length) {
    const crop = pad(union(lower), .075 * width(body), .075 * height(body));
    if (regions.length === 3) regions[2].boundsPx = union([regions[2].boundsPx, crop.boundsPx]);
    else regions.push(crop);
  }
  const message = 'Уточни только перечисленные сомнения по тем же исходным пикселям. Сохрани тип, исходный overview и различимые ранее поля. ' +
    'Изменяй только наблюдения утверждённых участков. Видимые поля первой разметки, для поиска, не как ответ: ' +
    JSON.stringify({ overview, faces: cabinet.faces.map(({ kind, bbox, count, pull }) => ({ kind, bbox, count, pull })),
      accessories: cabinet.accessories?.map(({ id, kind, bbox, pocketId, projection }) => ({ id, kind, bbox, pocketId, projection })) }) + '\n' + features.map(field => focus[field]).join('\n') +
    (features.includes('pocket') && unresolvedOwners.length ? '\nУ части деталей указан pocketId без соответствующего проёма. ' +
      'Для каждого такого узла проверь на фото, есть ли углубление. При видимых границах верни pockets с тем же id, ' +
      'границами входа от верхней до нижней кромки и видимой задней плоскостью. Если узел плоский или перекрыт, отметь неопределённость. ' +
      'Рамка светильника обозначает сам светильник. Она не задаёт высоту окна.' : '') +
    (features.includes('drawers') ? `\nВ задании ${signedDrawers} ящик(а), с видимыми фасадами сопоставлено ${countedDrawers}.` : '') +
    (pocketArea && !cabinet.accessories?.some(item => item.kind === 'hooks') ?
      '\nВ верхней открытой секции на полном исходном кадре проверь отдельные видимые ряды крючков. Сохрани bbox каждого прочитанного ряда; крупный план ниши может их не охватывать.' : '');
  return { features, regions, message, ...(signedDrawers !== undefined && { signedDrawers }) };
}

function matchFace(face: Face, alternatives: Face[]) {
  const scored = alternatives.filter(part => part.kind === face.kind && part.pull).map(part => ({ part,
    score: overlap(face.bbox, part.bbox) / Math.min(width(face.bbox) * height(face.bbox), width(part.bbox) * height(part.bbox)) }))
    .filter(({ score }) => score >= .76).sort((a, b) => b.score - a.score);
  return scored[0]?.part;
}

/** A photographed joint may be reported within the neighboring field above the open top edge. */
function measuredTopOfDrawer(face: Face, alternatives: Face[]) {
  if (face.kind !== 'drawer') return;
  const [left, top, right] = face.bbox;
  const tolerance = Math.max(3, height(face.bbox) * .045);
  const candidates = alternatives.filter(other => {
    const p = other.pull, patch = p?.bbox;
    if (other.kind !== 'drawer' || !patch || p.kind !== 'recessed' || p.milling !== 'edge-open' || p.openEdge !== 'top' ||
        p.form === 'seam' || p.form === 'uncertain' || patch[3] <= patch[1]) return false;
    const horizontal = Math.max(0, Math.min(right, patch[2]) - Math.max(left, patch[0]));
    return Math.abs(patch[3] - top) <= tolerance && Math.abs(other.bbox[3] - top) <= tolerance &&
      height(patch) <= height(face.bbox) * .18 && horizontal >= .8 * Math.min(width(face.bbox), width(patch));
  });
  if (candidates.length !== 1) return;
  const p = candidates[0].pull!, patch = p.bbox!;
  const bbox: Box = [Math.max(left, patch[0]), top, Math.min(right, patch[2]), top + height(patch)];
  return { ...p, bbox };
}

function repeatTopHypothesis(cabinet: Body) {
  const drawers = cabinet.faces.filter(face => face.kind === 'drawer' && (face.count ?? 1) === 1)
    .sort((a, b) => a.bbox[1] - b.bbox[1]);
  const [first, ...neighbors] = drawers;
  if (!first || certainPull(first) || neighbors.length < 2 || neighbors.some(face => !certainPull(face) || face.pull?.openEdge !== 'top' ||
      !face.pull.bbox || Math.abs(face.bbox[0] - first.bbox[0]) > width(first.bbox) * .035 || Math.abs(face.bbox[2] - first.bbox[2]) > width(first.bbox) * .035)) return false;
  const proven = neighbors[0].pull!, box = proven.bbox!;
  const [left, top, right] = first.bbox;
  first.pull = { ...proven, evidence: undefined, bbox: [Math.max(left, box[0]), top, Math.min(right, box[2]), top + height(box)],
    basis: 'Рабочая гипотеза по соседним верхним захватам. Видимую форму первого захвата следует подтвердить.' };
  return true;
}

function meetingEdgeHypothesis(cabinet: Body, revised: Body, brief: string) {
  if (!/ручк\p{L}*[^.!?]{0,40}фрезер|фрезер\p{L}*[^.!?]{0,30}ручк/iu.test(brief)) return false;
  const doors = cabinet.faces.filter(face => face.kind === 'door' && (face.count ?? 1) === 1 && face.pull?.kind === 'recessed' && !certainPull(face))
    .sort((a, b) => a.bbox[0] - b.bbox[0]);
  if (doors.length !== 2) return false;
  const [left, right] = doors;
  const leftPatch = matchFace(left, revised.faces)?.pull, rightPatch = matchFace(right, revised.faces)?.pull;
  const box = leftPatch?.bbox;
  if (!box || !rightPatch?.bbox || leftPatch.openEdge !== 'right' || rightPatch.openEdge !== 'left' ||
      box.some((coordinate, i) => Math.abs(coordinate - rightPatch.bbox![i]) > 4)) return false;
  const seam = (left.bbox[2] + right.bbox[0]) / 2;
  if (Math.abs(left.bbox[2] - right.bbox[0]) > .035 * Math.min(width(left.bbox), width(right.bbox)) ||
      seam < box[0] || seam > box[2] || width(box) > .27 * Math.min(width(left.bbox), width(right.bbox))) return false;
  for (const face of [left, right]) face.pull = { kind: 'recessed', milling: 'edge-open', openEdge: 'free', form: 'recess', bbox: box,
    basis: 'Рабочая гипотеза: фрезерованные захваты на смежных кромках, профиль требует подтверждения.' };
  return true;
}

function commonFloorStrip(previous: Cabinet, revised: Body | undefined) {
  const a = previous.cabinet?.mounting?.gap, b = revised?.mounting?.gap;
  const lowerEdge = Math.max(...previous.overview.quad.map(point => point[1]));
  const xs = previous.overview.quad.map(point => point[0]);
  const bodyWidth = Math.max(...xs) - Math.min(...xs);
  if (!a || !b) {
    const known = a ?? b;
    return known && known[1] >= lowerEdge - 3 && known[3] >= lowerEdge + 3 && width(known) >= bodyWidth * .55 ?
      [known[0], Math.max(lowerEdge, known[1]), known[2], known[3]] as Box : undefined;
  }
  const common: Box = [Math.max(a[0], b[0]), Math.max(a[1], b[1], lowerEdge), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
  return width(common) >= bodyWidth * .55 && height(common) >= 3 ? common : undefined;
}

const uncertain: Record<Feature, string> = {
  pulls: 'По исходному виду не подтверждено сечение захватов. При изготовлении уточните открытый край, лицевой паз или гладкий фасад.',
  returns: bodyReturnUnknownNote,
  pocket: 'Задняя плоскость кармана или посадка сиденья не читается. Уточните уступ глубины и переднюю границу сиденья.',
  mount: 'Тип опоры по снимку не определён. Уточните монтаж на стену, цоколь или ножки и расстояние до пола.',
  drawers: 'Заданное число выдвижных ящиков пока не сопоставлено с видимыми фасадами. Уточните нижнюю секцию или укажите скрытые ящики.',
};

function mergeVisibleDrawers(primary: Cabinet, stored: Body, measured: Body, expected: number | undefined,
  brief: string, notes: readonly SourceNote[]) {
  if (!expected || drawerCount(stored.faces) >= expected) return;
  const body = union(primary.overview.quad.map(([x, y]): Box => [x, y, x, y]));
  const closed = stored.faces.filter(face => face.kind !== 'open');
  const seats = stored.accessories?.filter(part => part.kind === 'seat') ?? [];
  const signed = [brief, ...notes.filter(note => note.role === 'specification' && (!note.needsOriginal || note.transcribed))
    .flatMap(note => note.requirements)];
  const stationary = statesStationarySeatBase(signed);
  const areas = measured.faces.flatMap(face => {
    const box = face.bbox, faceArea = area(box);
    if (face.kind !== 'drawer' || width(box) < 8 || height(box) < 6 || overlap(box, body) < faceArea * .85) return [];
    const adjacent = seats.filter(seat => {
      const [l, top, r, bottom] = seat.bbox;
      return box[3] > bottom && box[1] >= top - 12 && Math.min(r, box[2]) - Math.max(l, box[0]) >= .62 * Math.min(width(box), r - l) &&
        overlap(box, seat.bbox) <= width(seat.bbox) * height(seat.bbox) * .30;
    });
    if (expected === 1 && seats.length && !adjacent.length || stationary && adjacent.length) return [];
    const blockers = closed.filter(other => overlap(box, other.bbox) > Math.min(faceArea, area(other.bbox)) * .10);
    // A second view can find the drawer seam in a panel initially labelled
    // stationary. Replace that one duplicate face only in the same confirmed bay.
    if (blockers.length) {
      const fixed = blockers[0], seat = adjacent[0];
      if (stationary || expected !== 1 || (face.count ?? 1) !== 1 || adjacent.length !== 1 || blockers.length !== 1 ||
          !seat || fixed.kind !== 'fixed' || overlap(box, fixed.bbox) < area(fixed.bbox) * .87 ||
          width(fixed.bbox) < width(box) * .75 || Math.abs(fixed.bbox[1] - box[1]) > Math.max(5, height(seat.bbox) * .24) ||
          Math.abs(seat.bbox[3] - box[1]) > Math.max(7, height(seat.bbox) * .27)) return [];
    }
    return [{ face, alias: blockers[0] }];
  });
  const added = areas.map(item => item.face);
  if (drawerCount(added) !== expected - drawerCount(stored.faces) ||
      added.some((face, index) => added.slice(index + 1).some(other => overlap(face.bbox, other.bbox) > 0))) return;
  const aliases = new Set(areas.map(item => item.alias).filter(Boolean));
  stored.faces = [...stored.faces.filter(face => !aliases.has(face)), ...added];
}

export function applyConstructionReview(previous: Cabinet, next: PhotoDimensionPerception | undefined,
  plan: ConstructionReview, brief: string, recheckUsed = true, sources: readonly SourceNote[] = []): Cabinet {
  const model = structuredClone(previous), cabinet = model.cabinet!;
  const sameSource = next?.kind === 'cabinet' && next.overview.image === previous.overview.image;
  const revised = sameSource ? next.cabinet : undefined;
  const has = (feature: Feature) => plan.features.includes(feature);
  let hypotheticalPull = false;
  let hypotheticalMeetingEdge = false;
  if (revised && has('pulls')) {
    discardDisplacedProjectingPulls(cabinet.faces);
    for (const face of cabinet.faces) {
      if (certainPull(face)) continue;
      const found = matchFace(face, revised.faces);
      const grip=found?.pull;
      if (found && certainPull(found) && grip && (grip.kind==='push' || grip.bbox&&observesPullOnFace(face.bbox,grip.bbox))) face.pull = grip;
      else {
        const top = measuredTopOfDrawer(face, revised.faces);
        if (top) face.pull = top;
      }
    }
    discardDisplacedProjectingPulls(cabinet.faces);
    hypotheticalPull = repeatTopHypothesis(cabinet);
    hypotheticalMeetingEdge = meetingEdgeHypothesis(cabinet, revised, brief);
  }
  let bodyReturn = resolveObservedBodyCorners(model, brief, sources);
  if (has('returns') && sameSource && revised?.frontCorners) {
    const checked = resolveObservedBodyCorners({ ...model, observations: next.observations,
      cabinet: { ...cabinet, frontCorners: revised.frontCorners } }, brief, sources);
    if (checked.settled && (!bodyReturn.settled || checked.corners?.basis !== bodyReturnSketchNote)) bodyReturn = checked;
  }
  cabinet.frontCorners = bodyReturn.corners;
  if (has('mount') && revised?.mounting && certainSupport(revised)) cabinet.mounting = revised.mounting;
  if (revised && (has('pocket') || has('drawers'))) {
    const pockets = has('pocket') ? candidatePockets(revised) : [];
    if (pockets.length) {
      const retained = candidatePockets(cabinet).filter(known => !pockets.some(measured => known.id === measured.id ||
        overlap(known.opening, measured.opening) >= .7 * Math.max(area(known.opening), area(measured.opening))));
      cabinet.pockets = [...retained, ...pockets];
    }
    const existentKinds = new Set(cabinet.accessories?.map(item => item.kind));
    const seats = excludesObservedSeat(brief)?[]:(revised.accessories??[]).filter(part=>
      part.kind==='seat'&&ownsSeatBelowOpening(model,part.bbox,true));
    for (const part of revised.accessories ?? []) {
      if (!(has('pocket') ? ['seat', 'light', 'shelf', 'hooks'].includes(part.kind) : part.kind === 'seat') || existentKinds.has(part.kind)) continue;
      const inOpening = cabinet.faces.some(face => face.kind === 'open' &&
        overlap(face.bbox, part.bbox) >= width(part.bbox) * height(part.bbox) * .23);
      if (part.kind === 'seat' ? seats.length!==1 || seats[0]!==part : !inOpening) continue;
      const owner = cabinet.pockets?.find(pocket => pocket.id === part.pocketId && overlap(part.bbox, pocket.opening) > 0);
      (cabinet.accessories ??= []).push({ ...part, pocketId: owner?.id });
    }
    if (has('pocket')) for (const item of cabinet.accessories ?? []) {
      if (item.kind !== 'seat' && item.kind !== 'shelf' && item.kind !== 'light') continue;
      const same = revised.accessories?.find(other => other.kind === item.kind && overlap(item.bbox, other.bbox) >= width(item.bbox) * height(item.bbox) * .55);
      if (!same) continue;
      if (same.projection && same.projection !== 'uncertain') item.projection = same.projection;
      if (cabinet.pockets?.some(pocket => pocket.id === same.pocketId)) item.pocketId = same.pocketId;
    }
    if (has('drawers')) mergeVisibleDrawers(previous, cabinet, revised, plan.signedDrawers, brief, sources);
  }
  const checkedDrawerRow = (previous.cabinet?.faces ?? []).filter(face => face.kind === 'drawer')
    .reduce((sum, face) => sum + (face.count ?? 1), 0) >= 2;
  const unresolved = plan.features.filter(field => {
    if (field === 'drawers') return drawerCount(cabinet.faces) !== plan.signedDrawers;
    if (field === 'returns') return !bodyReturn.settled;
    if (field === 'mount') return !certainSupport(cabinet);
    if (field === 'pocket') return !certainPocket(cabinet) || cabinet.accessories?.some(item => item.kind === 'seat' && (!item.projection || item.projection === 'uncertain'));
    const targets = cabinet.faces.filter(face => (checkedDrawerRow && face.kind === 'drawer') || face.pull?.kind === 'recessed');
    return targets.length === 0 || targets.some(face => !certainPull(face));
  });
  const floorStrip = unresolved.includes('mount') ? commonFloorStrip(previous, revised) : undefined;
  if (unresolved.includes('mount') && cabinet.mounting) cabinet.mounting = { support: 'unknown', gap: floorStrip, evidence: 'visual',
    basis: floorStrip ? 'Под нижней гранью видна полоса пола. Физический способ монтажа скрыт.' : cabinet.mounting.basis };
  if (unresolved.includes('pocket') && !certainPocket(cabinet) && cabinet.pockets)
    cabinet.pockets = cabinet.pockets.map(pocket => ({ ...pocket, shape: 'uncertain' }));
  if (unresolved.includes('pulls')) for (const face of cabinet.faces) {
    if (face.pull?.kind === 'recessed' && !certainPull(face)) face.pull = { ...face.pull, milling: 'uncertain', openEdge: undefined };
  }
  const notes = [...(previous.constructionUncertainty ?? []), ...unresolved.map(field => field === 'mount' && floorStrip
    ? 'Под корпусом видна полоса пола. Подвес или заглублённую опору по этому ракурсу различить нельзя. Уточните монтаж.' : uncertain[field])];
  if (hypotheticalPull) notes.push('Верхний захват повторяет форму соседних по эскизному допущению. Его профиль требуется подтвердить.');
  if (hypotheticalMeetingEdge) notes.push('Фрезеровка у смежных кромок принята для эскиза по расположению захвата на стыке. Профиль выборки требует подтверждения.');
  return { ...model, ...(recheckUsed && { visualRecheckUsed: true }), ...(notes.length && { constructionUncertainty: notes }) };
}
