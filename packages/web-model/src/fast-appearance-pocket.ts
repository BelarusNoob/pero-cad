import type { FastPerception } from './fast-perception.js';
import { photoCaseworkHardware } from './fast-casework-hardware.js';
import type { SourceNote } from './reference-context.js';

type Block = FastPerception['blocks'][number];
type Accessory = FastPerception['accessories'][number];
type Face = Block['faces'][number];
type Box = Block['bbox'];
type Pixels = { data: Buffer; width: number; height: number };
type Lane = { bbox: Box; faces: Face[]; sillMarks: Face[] };
type SillMark = { face: Face; upper: Face; lower: Face };
type Reading = { opening: Box; ledge: 'header' | 'sill'; lane: Lane; locallyBound: boolean };
type Pocket = NonNullable<Block['pockets']>[number];
type Candidate = { shelf?: Accessory; light?: Accessory; id?: string; existing?: Pocket; read: Reading; priority: number };
type Aperture = { candidate: Candidate; marks: Candidate[]; canMerge: boolean };
const width = (box: Box) => box[2] - box[0];
const overlapX = (a: Box, b: Box) => Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
const sharesLane = (a: Box, b: Box) => overlapX(a, b) >= .72 * Math.min(width(a), width(b));
const area = (box: Box) => width(box) * (box[3] - box[1]);
const overlap = (a: Box, b: Box) => Math.max(0, overlapX(a, b)) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
const remappable=(pocket:Pocket, owner:Block)=>pocket.shape==='inset'&&pocket.setbackMm===undefined&&
  (pocket.evidence==='visual'||owner.photoFrontAspect!==undefined&&pocket.evidence===undefined);

function pixels(box: Box, image: Pixels): Box {
  return box.map((coordinate, i) => Math.round(coordinate * (i % 2 ? image.height : image.width) / 1000)) as Box;
}

function exposure(image: Pixels, x: number, a: number, b: number) {
  let n = 0;
  for (let y = a; y <= b; y++) {
    const i = 3 * (y * image.width + x);
    n += .299 * image.data[i] + .587 * image.data[i + 1] + .114 * image.data[i + 2];
  }
  return n / (b - a + 1);
}

function sampleColumns(left: number, right: number) {
  const inset = Math.max(4, Math.round((right - left) * .08));
  const stride = Math.max(1, Math.floor((right - left - 2 * inset) / 50));
  return Array.from({ length: Math.max(0, Math.ceil((right - left - 2 * inset) / stride)) }, (_, i) => left + inset + i * stride);
}

function lines(image: Pixels, columns: number[], low: number, high: number, kind: 'header' | 'sill') {
  const candidates: { y: number; score: number }[] = [];
  for (let y = Math.max(10, Math.ceil(low)); y <= Math.min(image.height - 14, Math.floor(high)); y++) {
    const perColumn = columns.map(x => {
      const band = (start: number, end: number) => exposure(image, x, y + start, y + end);
      if (kind === 'header') {
        const above = band(-4, -1);
        return Math.min(band(1, 4) - above, band(8, 12) - above);
      }
      // A flush ledge is a narrow bright strip separating the recess surface from the lower facing.
      const rim = band(-4, -2);
      return Math.min(rim - band(-10, -6), rim - band(2, 6));
    });
    const limit = kind === 'header' ? 20 : 12;
    const useful = perColumn.filter(value => value >= limit);
    const coverage = useful.length / columns.length;
    const score = useful.reduce((sum, value) => sum + Math.min(value, 70), 0) / columns.length;
    if (coverage >= .69 && score >= limit) candidates.push({ y, score });
  }
  const retained: { y: number; score: number }[] = [];
  for (const next of candidates.sort((a, b) => b.score - a.score))
    if (retained.every(line => Math.abs(line.y - next.y) >= 8)) retained.push(next);
  return retained.map(line => line.y).sort((a, b) => a - b);
}

function chroma(image: Pixels, x: number, from: number, to: number) {
  let r = 0, g = 0, b = 0;
  for (let y = from; y <= to; y++) {
    const i = 3 * (y * image.width + x);
    r += image.data[i]; g += image.data[i + 1]; b += image.data[i + 2];
  }
  const total = Math.max(1, r + g + b);
  return [(r - b) / total, (g - b) / total];
}

/** A lit recess keeps its material hue through the aperture and loses intensity away from its header. */
function lightFallsInward(image: Pixels, columns: number[], header: number, sill: number) {
  const height = sill - header, upper = header + Math.max(8, Math.round(height * .16));
  const lower = sill - Math.max(9, Math.round(height * .17));
  return columns.filter(x => {
    const before = Math.max(exposure(image, x, header - 8, header - 4),
      exposure(image, x, Math.max(0, header - 19), Math.max(0, header - 12)));
    const lit = exposure(image, x, upper, upper + 4);
    const faded = exposure(image, x, lower - 3, lower);
    const [rb, gb] = chroma(image, x, upper, upper + 4);
    const [deepRb, deepGb] = chroma(image, x, lower - 3, lower);
    const [outerRb, outerGb] = chroma(image, x, sill + 4, sill + 9);
    return lit >= before + 16 && lit >= faded + 10 && Math.hypot(rb - deepRb, gb - deepGb) <= .14 &&
      Math.hypot(deepRb - outerRb, deepGb - outerGb) <= .15;
  }).length >= columns.length * .65;
}

function transverseJoint(image: Pixels, columns: number[], estimate: number) {
  for (let y = Math.max(7, estimate - 3); y <= Math.min(image.height - 8, estimate + 3); y++) {
    const support = columns.filter(x => {
      const up = exposure(image, x, y - 5, y - 3), down = exposure(image, x, y + 3, y + 5);
      const center = exposure(image, x, y, y);
      return Math.abs(up - down) > 15 || Math.min(up, down) - center > 15;
    });
    if (support.length >= columns.length * .72) return y;
  }
}

function hasIndependentShelfOrder(signed: readonly string[]) {
  return signed.flatMap(line => line.split(/[;!?\n]|\.(?!\d)/u)).some(line => {
    if (/(?:без|не)\s+(?:лишн\p{L}*\s+)?(?:отдельн|выступающ)|(?:убер|сним|не\s+добавля)\p{L}*[^.;!?]{0,25}полк/iu.test(line)) return false;
    return /(?:отдельн|выступающ|дополнительн|настенн|навесн)\p{L}*\s+(?:\p{L}+\s+){0,2}полк|полк\p{L}*[^.;!?]{0,22}\s+(?:отдельн|выступа|глубин)\p{L}*/iu.test(line);
  });
}

function separateShelfEdge(image: Pixels, columns: number[], from: number, to: number, edge: number) {
  for (let y = Math.max(3, from - 3); y <= Math.min(image.height - 4, to + 3); y++) {
    if (Math.abs(y - edge) <= 8) continue;
    const hits = columns.filter(x => {
      const above = exposure(image, x, y - 2, y - 1), below = exposure(image, x, y + 1, y + 2);
      const at = exposure(image, x, y, y);
      return Math.abs(above - below) >= 16 || Math.min(above, below) - at >= 15;
    });
    if (hits.length >= columns.length * .72) return true;
  }
  return false;
}

/** A second annotation on a measured return is removable only when there is no separate visible edge or specified stock. */
function removeShelfDuplicates(layout: FastPerception, block: Block, image: Pixels, signed: readonly string[]) {
  if (hasIndependentShelfOrder(signed)) return;
  const parents = new Set(layout.accessories.map(part => part.parentId));
  const shelves = layout.accessories.filter(part => part.kind === 'shelf' && part.parentId === block.id && !parents.has(part.id) &&
    part.projection !== 'inset' && part.projection !== 'flush' && part.depthMm === undefined && !part.depthQuote && part.thicknessMm === undefined);
  if (!shelves.length) return;
  const removable = new Set<string>();
  const openings = (block.pockets ?? []).filter(pocket => pocket.shape === 'inset');
  for (const opening of openings) {
    const [left, top, right, bottom] = pixels(opening.opening, image), span = right - left;
    if (span < 36) continue;
    const reach = Math.min(25, Math.max(10, span * .13));
    const columns = sampleColumns(left, right);
    const headers = lines(image, columns, top - reach, top + reach, 'header');
    const sills = lines(image, columns, bottom - reach, bottom + reach, 'sill');
    const verified = sills.filter(sill => headers.some(header => sill - header >= 22 && sill - header <= span * .94 &&
      lightFallsInward(image, columns, header, sill)));
    if (verified.length !== 1) continue;
    const [sill] = verified;
    for (const shelf of shelves) {
      if (shelf.pocketId && shelf.pocketId !== opening.id && openings.some(other => other.id === shelf.pocketId)) continue;
      const box = pixels(shelf.bbox, image), h = box[3] - box[1];
      const tolerance = Math.max(4, Math.min(14, span * .08, h * .75));
      if (h > span * .16 || overlapX([left, top, right, bottom], box) < .75 * Math.max(span, width(box)) ||
        Math.max(box[1] - sill, sill - box[3], 0) > tolerance ||
        Math.max(left - box[0], box[2] - right) > span * .10) continue;
      if (!separateShelfEdge(image, columns, box[1], box[3], sill)) removable.add(shelf.id);
    }
  }
  if (removable.size) layout.accessories = layout.accessories.filter(part => !removable.has(part.id));
}

const blocksOpening = (a: Box, b: Box) => overlapX(a, b) > width(a) * .16 &&
  Math.min(a[3], b[3]) - Math.max(a[1], b[1]) > 3;
const isSeparateShelf = (part: Accessory) => part.kind === 'shelf' &&
  (part.projection === 'projecting' || part.projection === 'inset' || part.depthMm !== undefined);

function possibleSillMarks(block: Block, signed: readonly string[]): SillMark[] {
  if (hasIndependentShelfOrder(signed) || signed.some(text=>
    /(?:неподвижн|глух|отдельн)\p{L}*\s+(?:горизонтальн\p{L}*\s+)?(?:фальшпанел|планк|полос)|фальшпанел\p{L}*\s+(?:между|под|над)/iu.test(text))) return [];
  const open = block.faces.filter(face=>face.kind==='open'&&!face.openingCell);
  return block.faces.flatMap(face=>{
    const box=face.bbox, span=width(box), height=box[3]-box[1];
    if (face.kind!=='fixed'||face.pull||face.repeat||(face.count??1)!==1||face.openingCell||
        height>Math.min(span*.19,(block.bbox[3]-block.bbox[1])*.045)||
        /(?:фальшпанел|неподвижн\p{L}*\s+фасад)/iu.test(face.basis??'')) return [];
    const aligned=open.filter(item=>overlapX(item.bbox,box)>=Math.max(width(item.bbox),span)*.85);
    const before=aligned.filter(item=>item.bbox[1]<box[1]&&Math.abs(item.bbox[3]-box[1])<=9);
    const after=aligned.filter(item=>item.bbox[3]>box[3]&&Math.abs(item.bbox[1]-box[3])<=9);
    return before.length===1&&after.length===1?[{face,upper:before[0],lower:after[0]}]:[];
  });
}

function openLanes(block: Block, anchors: Accessory[], obstacles: Box[], join: boolean, sillMarks: readonly SillMark[]) {
  const lanes: Lane[] = [];
  const open = block.faces.filter(face => face.kind === 'open' && anchors.every(part => sharesLane(face.bbox, part.bbox)))
    .sort((a, b) => a.bbox[1] - b.bbox[1]);
  for (const face of open) {
    const b = face.bbox;
    const prior = lanes.flatMap(lane=>{
      const a=lane.bbox, marks=sillMarks.filter(mark=>mark.upper===lane.faces.at(-1)&&mark.lower===face);
      if (!join || marks.length>1 || (!marks.length&&Math.abs(a[3]-b[1])>9) ||
          overlapX(a,b)<.88*Math.max(width(a),width(b))) return [];
      const bridge:Box=[Math.max(a[0],b[0]),(marks.length?Math.min(a[3],b[1]):b[1])-5,
        Math.min(a[2],b[2]),(marks.length?Math.max(a[3],b[1]):a[3])+6];
      return obstacles.some(box=>box!==marks[0]?.face.bbox&&blocksOpening(bridge,box))?[]:[{lane,mark:marks[0]?.face}];
    });
    if (prior.length !== 1) lanes.push({ bbox: b, faces: [face], sillMarks: [] });
    else {
      const {lane:previous,mark}=prior[0], a=previous.bbox;
      previous.bbox = [Math.max(a[0], b[0]), a[1], Math.min(a[2], b[2]), Math.max(a[3], b[3])];
      previous.faces.push(face);
      if (mark) previous.sillMarks.push(mark);
    }
  }
  return lanes;
}

function observePocket(block: Block, shelf: Accessory | undefined, light: Accessory | undefined, parts: Accessory[],
  image: Pixels, join: boolean, possibleMarks: readonly SillMark[] = []): Reading | undefined {
  const anchors = [shelf, light].filter((part): part is Accessory => part !== undefined);
  if (anchors.length === 2 && !sharesLane(anchors[0].bbox, anchors[1].bbox)) return;
  const obstacles = [...block.faces.filter(face => face.kind !== 'open').map(face => face.bbox), ...parts.filter(isSeparateShelf).map(part => part.bbox)];
  const protectedOpenings = (block.pockets ?? []).filter(pocket =>
    (pocket.shape !== 'uncertain' || pocket.evidence === 'brief')&&!remappable(pocket,block));
  const ledge = shelf && pixels(shelf.bbox, image), lamp = light && pixels(light.bbox, image);
  const knownLink = shelf?.projection === 'flush' || !!shelf?.pocketId && shelf.pocketId === light?.pocketId ||
    block.pockets?.some(pocket => pocket.shape === 'uncertain' && anchors.some(part => part.pocketId === pocket.id));
  const readings: Reading[] = [];
  for (const lane of openLanes(block, anchors, obstacles, join, possibleMarks)) {
    const bay = pixels(lane.bbox, image);
    const [left, , right] = bay, span = right - left;
    if (span < 36) continue;
    const seatTolerance=Math.max(5,width(lane.bbox)*.14);
    const seats = parts.filter(part => part.kind === 'seat' && sharesLane(part.bbox, lane.bbox) &&
      part.bbox[1] > lane.bbox[1] && part.bbox[1] <= lane.bbox[3]+seatTolerance).sort((a, b) => a.bbox[1] - b.bbox[1]);
    const knownWall = parts.some(part => part.kind === 'panel' && sharesLane(part.bbox, lane.bbox) && overlap(part.bbox, lane.bbox) > area(lane.bbox) * .18) ||
      block.pockets?.some(pocket => sharesLane(pocket.opening, lane.bbox) && overlap(pocket.opening, lane.bbox) > 0);
    if (seats.length > 1 || !light && !knownWall || !seats.length && (!ledge || !lamp || ledge[1] <= lamp[3] + span * .08 && !knownLink)) continue;
    if (!shelf && light && !knownWall && parts.some(part => isSeparateShelf(part) &&
      sharesLane(part.bbox, light.bbox) && Math.min(part.bbox[3], light.bbox[3]) - Math.max(part.bbox[1], light.bbox[1]) >= -12)) continue;
    const end = Math.min(bay[3] - 4, seats.length ? pixels(seats[0].bbox, image)[1] - Math.max(6, span * .055) : bay[3]);
    const columns = sampleColumns(left, right);
    const joints = lane.faces.slice(1).flatMap(face => {
      const edge = transverseJoint(image, columns, pixels(face.bbox, image)[1]);
      return edge === undefined ? [] : [edge];
    });
    const headers = lines(image, columns, bay[1] + 6, end - 16, 'header');
    const sills = lines(image, columns, bay[1] + 22, end, 'sill');
    const ledgeDistance = (y: number) => ledge ? Math.max(ledge[1] - y, y - ledge[3], 0) : Infinity;
    const shareMark = ledge && lamp && Math.min(ledge[3], lamp[3]) - Math.max(ledge[1], lamp[1]) >= -Math.max(4, span * .075);
    const reach = Math.max(6, Math.min(22, Math.round(span * .105)));
    const ledgeError = shelf && !shelf.projection && !shelf.pocketId && seats.length ? Math.min(34, span * .20) : span * .11;
    for (const header of headers) for (const sill of sills) {
      const h = sill - header;
      if (h < Math.max(22, span * .15) || h > span * .94 || !lightFallsInward(image, columns, header, sill)) continue;
      if (joints.some(y => y > header + 7 && y < sill - 7)) continue;
      const distance = Math.min(ledgeDistance(header), ledgeDistance(sill));
      const locallyBound = !!lamp && header >= lamp[1] - reach && header <= lamp[3] + reach &&
        (!ledge || distance <= Math.max(reach, ledgeError) &&
          (ledge[1] <= lamp[3] + span * .10 || ledgeDistance(sill) <= ledgeError));
      if (!locallyBound && shelf && !knownLink && !shareMark && distance > Math.min(24, span * .13)) continue;
      const opening = [left, header, right, sill].map((coordinate, i) =>
        Math.round(1000 * coordinate / (i % 2 ? image.height : image.width))) as Box;
      // A proposed band can be the visible edge of the sill. Consume it only after
      // confirming an illuminated opening and excluding an independent horizontal joint.
      if (lane.sillMarks.length && (!locallyBound || lane.sillMarks.length!==1 || lane.sillMarks.some(mark=>{
        const box=pixels(mark.bbox,image);
        return Math.max(box[1]-sill,sill-box[3],0)>Math.min(11,span*.075) ||
          separateShelfEdge(image,columns,box[1],box[3],sill);
      }))) continue;
      if (obstacles.some(box=>!lane.sillMarks.some(mark=>mark.bbox===box)&&blocksOpening(opening,box)) ||
          protectedOpenings.some(pocket => sameOpening(pocket.opening, opening))) continue;
      const separateJoint=joints.some(y=>y<header-8||y>sill+8);
      readings.push({ opening, locallyBound, ledge: ledgeDistance(header) <= ledgeDistance(sill) ? 'header' : 'sill',
        lane: separateJoint ? { ...lane, faces: [] } : lane });
    }
  }
  const bounded = readings.filter(reading => reading.locallyBound);
  if (bounded.length === 1) return bounded[0];
  if (!bounded.length && readings.length === 1) return readings[0];
}

const sameOpening = (a: Box, b: Box) => overlap(a, b) > Math.min(area(a), area(b)) * .35;

function mergeBoundaryMarks(candidates: Candidate[], image: Pixels, parts: readonly Accessory[], signed: readonly string[]) {
  if (candidates.length < 2 || hasIndependentShelfOrder(signed))
    return candidates.map(candidate => ({ candidate, marks: [candidate], canMerge: false }));
  const apertures: Aperture[] = [];
  const sameItems = <T>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((item, i) => item === b[i]);
  for (const candidate of candidates) {
    const { shelf, light, id, read } = candidate;
    const [left, top, right, bottom] = pixels(read.opening, image), edge = read.ledge === 'header' ? top : bottom;
    const mark = shelf && pixels(shelf.bbox, image), span = right - left;
    // The LED, its upper return and the lower return can describe the very same opening.
    // Each shelf mark must touch one of its measured edges without a separate edge of its own.
    const canMerge = !!(light && mark && shelf && read.locallyBound && !isSeparateShelf(shelf) &&
      shelf.thicknessMm === undefined && !shelf.depthQuote && !shelf.use && !parts.some(part => part.parentId === shelf.id) &&
      (!shelf.pocketId || shelf.pocketId === id) && mark[3] - mark[1] <= span * .24 &&
      overlapX(mark, [left, top, right, bottom]) >= .75 * Math.max(width(mark), span) &&
      Math.max(mark[1] - edge, edge - mark[3], 0) <= Math.min(8, span * .06) &&
      !separateShelfEdge(image, sampleColumns(left, right), mark[1], mark[3], edge));
    const same = canMerge && apertures.find(item => item.canMerge && item.candidate.light === light && item.candidate.id === id &&
      sameItems(item.candidate.read.opening, read.opening) && sameItems(item.candidate.read.lane.faces, read.lane.faces) &&
      sameItems(item.candidate.read.lane.sillMarks, read.lane.sillMarks));
    if (!same) apertures.push({ candidate, marks: [candidate], canMerge });
    else {
      same.marks.push(candidate);
      if (candidate.priority > same.candidate.priority) same.candidate = candidate;
    }
  }
  return apertures;
}

/** Recover a missing aperture from an unambiguous light/reveal pair and two independently visible boundaries. */
export function refineOrphanPhotoPockets(layout: FastPerception, image: Pixels, join = true, brief = '', notes: readonly SourceNote[] = []) {
  const signed = [brief, ...notes.filter(note => note.role === 'specification' && (!note.needsOriginal || note.transcribed)).flatMap(note => note.requirements)];
  const signedLight = photoCaseworkHardware(signed).lightKelvin !== undefined;
  const verified = new Set<string>();
  let joinedSill=false;
  const reserved = new Set([...layout.blocks.flatMap(block => (block.pockets ?? []).map(pocket => pocket.id)),
    ...layout.blocks.map(block => block.id), ...layout.accessories.flatMap(part => part.pocketId ? [part.id, part.pocketId] : [part.id])]);
  function nextId(prefix: string, owner: string) {
    const name = prefix + owner.slice(0, 18);
    let id = name;
    for (let i = 2; reserved.has(id); i++) id = name + '-' + i;
    reserved.add(id);
    return id;
  }
  for (const block of layout.blocks) {
    const parts = layout.accessories.filter(part => part.parentId === block.id);
    const shelves = parts.filter(part => part.kind === 'shelf' && !isSeparateShelf(part));
    const lights = parts.filter(part => part.kind === 'light' && part.fixture !== 'round-flush' && part.projection !== 'projecting');
    const lightOptions = lights.length ? lights : signedLight && !parts.some(part => part.kind === 'light') ? [undefined] : [];
    const marks=join&&lights.length?possibleSillMarks(block,signed):[];
    const observe=(shelf:Accessory|undefined,light:Accessory|undefined,observedParts=parts)=>
      observePocket(block,shelf,light,observedParts,image,join)??(light&&marks.length ?
        observePocket(block,shelf,light,observedParts,image,join,marks):undefined);
    const binding=(read:Reading,light:Accessory|undefined,shelf:Accessory|undefined)=>{
      const existing=block.pockets?.filter(pocket=>remappable(pocket,block)&&sameOpening(pocket.opening,read.opening))??[];
      const unconfirmed=block.pockets?.filter(pocket=>pocket.shape==='uncertain'&&pocket.evidence!=='brief'&&
        sharesLane(pocket.opening,read.lane.bbox)&&overlap(pocket.opening,read.lane.bbox)>0)??[];
      if(existing.length>1)return;
      const id=light?.pocketId??shelf?.pocketId??existing[0]?.id??(unconfirmed.length===1?unconfirmed[0].id:undefined);
      if(existing[0]&&id!==existing[0].id)return;
      if(id&&layout.blocks.some(owner=>owner.pockets?.some(pocket=>pocket.id===id&&
        (owner!==block||pocket.evidence==='brief'||pocket.shape!=='uncertain'&&pocket!==existing[0]))))return;
      if(id&&layout.accessories.some(part=>part.pocketId===id&&part.parentId!==block.id))return;
      return {id,existing:existing.find(item=>item.id===id)};
    };
    const pairs = lightOptions.flatMap<Candidate>(light => {
      const candidates = shelves.filter(shelf => !light || sharesLane(shelf.bbox, light.bbox));
      const matched=(candidates.length ? candidates : [undefined]).flatMap(shelf => {
        if (shelf?.pocketId && light?.pocketId && shelf.pocketId !== light.pocketId) return [];
        const read = observe(shelf,light);
        if (!read) return [];
        const found=binding(read,light,shelf);
        return found?[{ shelf,light,...found,read,priority:Number(read.locallyBound)*2+Number(!!shelf?.pocketId&&!!light?.pocketId) }]:[];
      });
      if(matched.length||!signedLight||!light)return matched;
      const unsignedMarks=block.photoFrontAspect!==undefined&&!hasIndependentShelfOrder(signed) ? parts.filter(shelf=>{
        if(shelf.kind!=='shelf'||shelf.depthMm!==undefined||shelf.thicknessMm!==undefined||shelf.depthQuote||shelf.use||
          !sharesLane(shelf.bbox,light.bbox)||layout.accessories.some(part=>part.parentId===shelf.id))return false;
        return shelf.projection==='inset'||shelf.projection==='projecting'&&block.pockets?.some(pocket=>
          pocket.id===shelf.pocketId&&!pocket.verifiedOpening&&remappable(pocket,block)&&overlap(pocket.opening,shelf.bbox)>0);
      }) : [];
      const markers=[...candidates,...unsignedMarks];
      if (!markers.length||markers.some(shelf=>shelf.pocketId&&light.pocketId&&shelf.pocketId!==light.pocketId))return matched;
      const read=observe(undefined,light,parts.filter(part=>!unsignedMarks.includes(part)));
      if(!read?.locallyBound)return matched;
      const blocking=markers.filter(shelf=>blocksOpening(read.opening,shelf.bbox));
      let alias:Accessory|undefined;
      if(blocking.length){
        const [marker]=blocking, [left, top,right,sill]=pixels(read.opening,image), box=pixels(marker.bbox,image);
        // A marker can land in the lit surface instead of on its lower edge.
        // Keep a signed or independently visible shelf as a physical obstacle.
        if(blocking.length!==1||block.photoFrontAspect===undefined||hasIndependentShelfOrder(signed)||marker.thicknessMm!==undefined||
          marker.depthQuote||marker.use||layout.accessories.some(part=>part.parentId===marker.id)||
          overlapX(box,[left,0,right,0])<width(box)*.82||separateShelfEdge(image,sampleColumns(left,right),box[1],box[3],sill))return matched;
        if(marker.projection==='projecting'){
          // A real shelf can share the height of an aperture boundary. Reclassify only a mark inside the continuous lit area.
          if(box[1]<=top+8||box[3]>=sill-8)return matched;
          read.ledge=box[1]+box[3]<top+sill?'header':'sill';
        }
        alias=marker;
      }
      const found=binding(read,light,alias);
      return found?[{shelf:alias,light,...found,read,priority:1}]:matched;
    });
    const apertures = mergeBoundaryMarks(pairs, image, layout.accessories, signed);
    for (const aperture of apertures) {
      const { candidate: pair, marks } = aperture;
      const { light, existing, read: { opening, lane } } = pair;
      if (apertures.some(other => other !== aperture && other.candidate.priority >= pair.priority &&
        (other.candidate.light === light || other.candidate.id && other.candidate.id === pair.id ||
          sameOpening(other.candidate.read.opening, opening) ||
          marks.some(mark => mark.shelf && other.marks.some(alternative => alternative.shelf === mark.shelf))))) continue;
      const id = pair.id ?? nextId('pocket-', light?.id ?? block.id);
      const [left, top, right, bottom] = opening, stripe = Math.max(2, Math.round(3000 / image.height));
      const lightBox: Box = [left, top, right, top + stripe];
      if (light) Object.assign(light, { pocketId: id, bbox: lightBox });
      else layout.accessories.push({ id: nextId('led-', block.id), parentId: block.id, kind: 'light', pocketId: id, bbox: lightBox });
      for (const { shelf, read: { ledge } } of marks) {
        if (shelf) Object.assign(shelf, { pocketId: id, projection: 'flush',
          bbox: ledge === 'header' ? [...lightBox] : [left, bottom - stripe, right, bottom] });
      }
      if (lane.sillMarks.length) {
        block.faces=block.faces.filter(face=>!lane.sillMarks.includes(face));
        joinedSill=true;
      }
      if (lane.faces.length > 1) {
        const [first] = lane.faces;
        block.faces = block.faces.flatMap(face => {
          if (face === first) return [{ ...first, bbox: lane.bbox }];
          return lane.faces.includes(face) ? [] : [face];
        });
      }
      block.pockets = [...(block.pockets ?? []).filter(pocket => pocket.id !== id),
        { ...existing,id, shape: 'inset', evidence: 'visual', opening, verifiedOpening: true,
          basis: 'На исходном виде различимы верхняя граница освещённого проёма и отдельный нижний откос.' }];
      verified.add(id);
    }
    removeShelfDuplicates(layout, block, image, signed);
  }
  return { verified, joinedSill };
}

/** Carry the same measured illuminated opening through a construction-only edit. */
export function preservePhotographicPocketOpening(layout: FastPerception, prior: FastPerception, image: Pixels,
  brief?: string, notes?: readonly SourceNote[], preserveIdentity=false, preserveBuilt=false) {
  if (layout.visualImage !== prior.visualImage || !prior.blocks.some(block => block.pockets?.length)) return;
  const checked = structuredClone(prior);
  const { verified } = refineOrphanPhotoPockets(checked, image, true, brief, notes);
  for (const block of layout.blocks) {
    const saved = prior.blocks.find(item => item.id === block.id)?.pockets;
    const built = preserveBuilt && saved?.length === 1 ? saved[0] : undefined;
    const samePlane = (a: Box | undefined, b: Box | undefined) => a && b && a.every((value, i) => value === b[i]);
    const matches=(block.pockets??[]).flatMap(candidate=>{
      if(candidate.shape!=='inset')return [];
      // An authored aperture already cut on these planes keeps its compiled datum on a reread of the same view.
      const reuseBuilt = built?.shape === 'inset' && built.evidence === 'brief' && built.wallLayers === candidate.wallLayers &&
        built.setbackMm === candidate.setbackMm && samePlane(built.wallFront, candidate.wallFront) && samePlane(built.back, candidate.back);
      const source=reuseBuilt?prior:checked, original=source.blocks.find(item=>item.id===block.id);
      const matched = original?.pockets?.filter(item => (reuseBuilt || verified.has(item.id)) && sharesLane(item.opening, candidate.opening) &&
        overlap(item.opening, candidate.opening) >= Math.min(area(item.opening), area(candidate.opening)) * .65);
      if(matched?.length!==1)return [];
      const [measured]=matched;
      const strip=source.accessories.find(item=>item.parentId===block.id&&item.kind==='light'&&
        item.fixture!=='round-flush'&&item.pocketId===measured.id);
      const same=strip&&layout.accessories.find(item=>item.id===strip.id&&item.parentId===block.id&&item.kind==='light'&&item.fixture!=='round-flush');
      return reuseBuilt||same?[{candidate,measured,strip,same}]:[];
    });
    for(const {candidate,measured,strip,same} of matches){
      if(matches.filter(match=>match.measured.id===measured.id).length!==1)continue;
      candidate.opening = [...measured.opening];
      if(verified.has(measured.id)||measured.verifiedOpening)candidate.verifiedOpening=true;
      if(preserveIdentity&&candidate.id!==measured.id&&!layout.blocks.some(owner=>owner.pockets?.some(pocket=>pocket!==candidate&&pocket.id===measured.id))){
        const alias=candidate.id;
        candidate.id=measured.id;
        for(const part of layout.accessories)if(part.pocketId===alias)part.pocketId=measured.id;
      }
      if(strip&&same)Object.assign(same,{bbox:strip.bbox,pocketId:candidate.id});
    }
  }
}
