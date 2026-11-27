import { photoCaseworkHardware } from './fast-casework-hardware.js';
import { explicitEnvelope } from './dimensions.js';
import { photoAccessoryMembership } from './casework-accessory-membership.js';
import { readUnderSeatBoundaries } from './fast-appearance-seat-drawer.js';
import type { FastCaseworkView } from './fast-casework.js';
import type { FastPerception } from './fast-perception.js';
import type { SourceNote } from './reference-context.js';
import { verifiedReferenceCounts } from './reference-intent.js';
import { materialOptions, modelError } from './spec.js';
import { specifiedStorageInventory } from './storage-inventory.js';
import { storageOrder } from './storage-order.js';

type Box = readonly [number, number, number, number];
const overlap = (a: Box, b: Box, axis: 0 | 1) => Math.max(0, Math.min(a[axis + 2], b[axis + 2]) - Math.max(a[axis], b[axis]));
const span = (box: Box, axis: 0 | 1) => box[axis + 2] - box[axis];
const coincides = (a: Box, b: Box) => overlap(a, b, 0) >= .82 * Math.max(span(a, 0), span(b, 0)) &&
  overlap(a, b, 1) >= .7 * Math.max(span(a, 1), span(b, 1));

type Block = FastPerception['blocks'][number];
type Face = Block['faces'][number];
type Accessory = FastPerception['accessories'][number];
type DrawerSite = { block: Block; seat: Accessory; opening: Face; bbox: Face['bbox']; empty?: Face; placeholder?: Face };
type CaseworkEvidence = { views?: readonly FastCaseworkView[]; requestText?: string };

const innerDrawer = /внутренн\p{L}*\s+(?:выдвижн\p{L}*\s+)?ящик|ящик\p{L}*\s+за\s+двер|(?:внутри|за\s+двер\p{L}*)[^.!?;\n]{0,35}ящик|internal\s+drawer|drawer\s+behind\s+(?:a\s+)?door/iu;
const assignedDrawer = /(?:в|для)\s+(?:друг\p{L}*|соседн\p{L}*|отдельн\p{L}*|верхн\p{L}*)\s+(?:секци|отсек|корпус|модул|блок|колонн|шкаф|пенал|тумб)\p{L}*|(?:в|для)\s+(?:модул|корпус|секци|отсек|блок)\p{L}*\s*(?:№|#|\d)|(?:верх|боков)\p{L}*\s+(?:выдвижн\p{L}*\s+)?ящик|ящик\p{L}*[^.!?;\n]{0,22}\s+под\s+(?:столешниц|полк|мойк)\p{L}*/iu;

export function statesStationarySeatBase(lines: readonly string[]) {
  return lines.flatMap(text=>text.split(/[.;!?\n]/u)).some(text=>
    !/(?:без|убер\p{L}*|сним\p{L}*|удал\p{L}*|не\s+(?:нуж\p{L}*|дела\p{L}*|оставля\p{L}*))\s+(?:глух|неподвижн|фиксированн)\p{L}*/iu.test(text)&&
    /(?:глух\p{L}*|неподвижн\p{L}*|фиксированн\p{L}*|\bfixed\b)[^.!?\n]{0,55}(?:под\s+сидень|под\s+подушк|under.+seat)|(?:под\s+(?:сидень|подушк)|under.+seat)[^.!?\n]{0,55}(?:глух|неподвижн|фиксированн|\bfixed\b)/iu.test(text));
}

function drawerHasOtherAssignment(lines: readonly string[], site: Pick<DrawerSite,'bbox'|'block'>, blocks: readonly Block[]) {
  const left = Math.min(...blocks.map(block => block.bbox[0])), right = Math.max(...blocks.map(block => block.bbox[2]));
  const position = ((site.bbox[0] + site.bbox[2]) / 2 - left) / (right - left);
  const matchesAssignment = (line: string) => {
    const directional = /(?:в|для)\s+(лев|прав|средн)\p{L}*\s+(?:секци|отсек|корпус|модул|блок|колонн|шкаф|пенал|тумб)\p{L}*|(лев|прав)\p{L}*\s+(?:выдвижн\p{L}*\s+)?ящик/iu.exec(line);
    const side = (directional?.[1] ?? directional?.[2])?.toLowerCase();
    if (side === 'лев' && position >= .45 || side === 'прав' && position <= .55 || side === 'средн' && Math.abs(position - .5) > .12) return true;
    const named = /(?:в|для)\s+(?:модул|секци|отсек|блок|корпус)\p{L}*\s+[«"']?([\p{L}\p{N}_-]+)/iu.exec(line)?.[1]?.toLowerCase();
    return named !== undefined && blocks.some(block => block !== site.block &&
      [block.id.toLowerCase(), block.name?.toLowerCase()].includes(named));
  };
  return lines.flatMap(line => line.split(/[.;!?\n]/u)).some(line =>
    /ящик|направляющ|drawer|\btandem\b|\bboyard\b/iu.test(line) &&
    (assignedDrawer.test(line) || /без\s+(?:выдвижн\p{L}*\s+)?ящик|не\s+добавля\p{L}*[^.!?;\n]{0,26}ящик/iu.test(line) || matchesAssignment(line)));
}

function sameSeatLane(a: Box, b: Box) {
  return overlap(a, b, 0) >= .80 * Math.max(span(a, 0), span(b, 0));
}

function clarifyExposedLining(block:Block,accessories:readonly Accessory[]){
  for(const face of block.faces){
    if(face.kind!=='fixed'||(face.count??1)!==1||
       !/открыт\p{L}*\s+(?:секци|ниш|отсек)|задн\p{L}*\s+(?:облицов|стенк)|open (?:niche|bay)/iu.test(face.basis??'')||
       /глух\p{L}*\s+фасад|закрыт\p{L}*\s+(?:фасад|створк)|closed front/iu.test(face.basis??''))continue;
    const hosted=accessories.some(item=>item.kind==='hooks'&&item.parentId===block.id&&
      overlap(item.bbox,face.bbox,0)>=span(item.bbox,0)*.85&&overlap(item.bbox,face.bbox,1)>=span(item.bbox,1)*.82);
    const continues=block.faces.some(next=>next.kind==='open'&&sameSeatLane(face.bbox,next.bbox)&&
      Math.abs(face.bbox[3]-next.bbox[1])<=Math.max(6,span(face.bbox,0)*.045));
    // A stated exposed lining with actual hardware and an adjoining open cell is the back of that cell.
    if(hosted&&continues)face.kind='open';
  }
}

function cushionDrawers(drawers: readonly Face[], seats: readonly Accessory[]) {
  const candidates=new Set<Face>();
  for (const seat of seats) {
    const bottom=seat.bbox[3], height=span(seat.bbox,1), slack=Math.max(4,height*.25);
    const aligned=drawers.filter(face=>(face.count??1)===1&&sameSeatLane(face.bbox,seat.bbox));
    const under=aligned.filter(face=>Math.abs(face.bbox[1]-bottom)<=slack&&face.bbox[3]>bottom+slack&&
      overlap(face.bbox,seat.bbox,1)<=.2*height);
    const cushion=aligned.filter(face=>!face.pull&&Math.abs(face.bbox[3]-bottom)<=slack&&
      overlap(face.bbox,seat.bbox,1)>=.75*height&&overlap(face.bbox,seat.bbox,1)>=.48*span(face.bbox,1));
    if(under.length===1&&cushion.length===1)candidates.add(cushion[0]);
  }
  return candidates;
}

function underSeatOpening(block: Block, seat: Accessory) {
  const slack = Math.max(6, span(seat.bbox, 1) * .33);
  const openings = block.faces.filter(face => face.kind === 'open' && sameSeatLane(face.bbox, seat.bbox) &&
    face.bbox[1] < seat.bbox[1] && face.bbox[3] >= seat.bbox[1] - slack);
  if (openings.length === 1) return openings[0];
}

function nearbySides(block: Block, opening: Face) {
  const height = span(block.bbox, 1), bottom = block.bbox[3];
  return block.faces.filter(face => face.kind !== 'open' && face.kind !== 'drawer' &&
    span(face.bbox, 1) >= height * .50 && overlap(face.bbox, opening.bbox, 0) < span(opening.bbox, 0) * .12 &&
    Math.min(Math.abs(face.bbox[0] - opening.bbox[2]), Math.abs(face.bbox[2] - opening.bbox[0])) < span(block.bbox, 0) * .055 &&
    Math.abs(face.bbox[3] - bottom) < height * .085);
}

function visibleBottom(block: Block, opening: Face, seat: Accessory) {
  const [, , , bottom] = block.bbox;
  const closure = block.observedClosureBottom;
  const height = span(block.bbox, 1), lowest = seat.bbox[3];
  const usable = (edge: number) => edge > lowest && edge <= bottom + height * .02 && bottom - edge <= height * .14;
  if (closure !== undefined) return usable(closure) ? Math.min(closure, bottom) : undefined;
  const band = block.mounting?.gap ?? block.mounting?.floorBand;
  if (band && usable(band[1]) && overlap(band, opening.bbox, 0) >= .68 * span(opening.bbox, 0)) return Math.min(band[1], bottom);
  const values = nearbySides(block, opening).map(face => face.bbox[3]).filter(usable);
  if (values.length && Math.max(...values) - Math.min(...values) <= Math.max(5, height * .012)) return Math.min(bottom, ...values);
  if (!values.length && opening.bbox[3] >= lowest + height * .05 && Math.abs(opening.bbox[3] - bottom) < height * .025)
    return Math.min(opening.bbox[3], bottom);
}

function freeDrawerSites(layout: FastPerception, envelope: ReturnType<typeof explicitEnvelope>, stock: { board: number; front: number; back: number }) {
  const sites: DrawerSite[] = [];
  for (const block of layout.blocks) {
    const included = layout.accessories.filter(addon => addon.parentId === block.id);
    const h = envelope.height ?? block.dimensions?.heightMm;
    const w = envelope.width ?? block.dimensions?.widthMm;
    const d = envelope.depth ?? block.dimensions?.depthMm;
    if (d !== undefined && d < stock.front + stock.back + 2 * stock.board + 27) continue;
    for (const seat of included.filter(addon => addon.kind === 'seat')) {
      const slack = Math.max(6, span(seat.bbox, 1) * .33);
      const opening = underSeatOpening(block, seat);
      if (!opening) continue;
      const bottom = visibleBottom(block, opening, seat);
      if (bottom === undefined) continue;
      const low = h && block.dimensions?.plinthMm ? Math.round(block.bbox[3] - block.dimensions.plinthMm * span(block.bbox, 1) / h) : bottom;
      const bbox: DrawerSite['bbox'] = [Math.max(block.bbox[0], opening.bbox[0]), seat.bbox[3],
        Math.min(block.bbox[2], opening.bbox[2]), Math.min(bottom, low)];
      const bayWidth = span(bbox, 0) / span(block.bbox, 0), bayHeight = span(bbox, 1) / span(block.bbox, 1);
      if (bayWidth <= 0 || bayHeight <= 0 || (w !== undefined ? w * bayWidth < 4 * stock.board + 41 : bayWidth < .10) ||
          (h !== undefined ? h * bayHeight < 2 * stock.board + 24 : bayHeight < .045)) continue;
      const obstructs = (box: Box) => overlap(box, bbox, 0) > span(bbox, 0) * .08 && overlap(box, bbox, 1) > span(bbox, 1) * .06;
      const empty = block.faces.filter(face => face !== opening && face.kind === 'open' && sameSeatLane(face.bbox, bbox) &&
        !/полк|shelf/iu.test(face.finish ?? '') && Math.abs(face.bbox[1] - bbox[1]) <= slack &&
        Math.abs(face.bbox[3] - bbox[3]) <= slack);
      const placeholders = block.faces.filter(face => face.kind === 'drawer' && (face.count ?? 1) === 1 &&
        face.pull?.evidence !== 'brief' && sameSeatLane(face.bbox, seat.bbox) &&
        face.bbox[1] >= seat.bbox[1] - slack && face.bbox[1] <= bbox[1] + slack &&
        face.bbox[3] >= bbox[1] - slack && (face.bbox[3] <= bbox[1] + slack ||
          overlap(face.bbox, bbox, 1) <= span(bbox, 1) * .48 && face.bbox[3] < bbox[3] - slack));
      if (empty.length > 1 || placeholders.length > 1 ||
          block.faces.some(face => face !== opening && face !== empty[0] && face !== placeholders[0] && obstructs(face.bbox)) ||
          included.some(addon => addon !== seat && obstructs(addon.bbox)) || block.pockets?.some(pocket => obstructs(pocket.opening))) continue;
      sites.push({ block, seat, opening, bbox, empty: empty[0], placeholder: placeholders[0] });
    }
  }
  return sites;
}

export function underSeatDrawerAssumptions(layout: FastPerception): string[] {
  return layout.blocks.some(block => block.faces.some(face => face.proposal?.kind === 'under-seat')) ? [
    'Ящик под сиденьем включён по комплектации и границам свободного проёма. Положение фасада принято для эскиза и требует подтверждения.',
  ] : [];
}

function signedDrawers(brief: string, notes: readonly SourceNote[], confirmed?: number) {
  const literal = [brief, ...notes.filter(note => note.role === 'specification' && (!note.needsOriginal || note.transcribed)).flatMap(note => note.requirements)];
  const hardware = photoCaseworkHardware(literal);
  const ordered = confirmed !== undefined ? [confirmed] : [...new Set([hardware.drawers?.count, specifiedStorageInventory(brief, notes).drawers,
    verifiedReferenceCounts(brief).drawers].filter((n): n is number => n !== undefined))];
  return { literal, hardware, ordered, visible: !literal.some(clause => innerDrawer.test(clause)) };
}

export function supportsUnderSeatDrawer(layout:FastPerception,block:Block,seat:Accessory,brief:string,notes:readonly SourceNote[]) {
  const {ordered,visible,literal}=signedDrawers(brief,notes,layout.confirmedCounts?.drawers);
  return visible&&ordered.length===1&&ordered[0]===1&&!statesStationarySeatBase(literal)&&
    !drawerHasOtherAssignment(literal,{block,bbox:seat.bbox},layout.blocks);
}

export function refineUnderSeatDrawerDatums(layout: FastPerception, image: Parameters<typeof readUnderSeatBoundaries>[0],
  brief: string, notes: readonly SourceNote[]) {
  for(const block of layout.blocks)clarifyExposedLining(block,layout.accessories);
  const { ordered, visible, literal } = signedDrawers(brief, notes, layout.confirmedCounts?.drawers);
  if (!visible || ordered.length !== 1 || !ordered[0]) return;
  const observed=layout.blocks.flatMap(block=>block.faces.filter(face=>face.kind==='drawer'));
  const aliases=layout.blocks.flatMap(block=>[...cushionDrawers(block.faces.filter(face=>face.kind==='drawer'),
    layout.accessories.filter(part=>part.kind==='seat'&&part.parentId===block.id))]);
  if(aliases.length&&observed.reduce((sum,face)=>sum+(face.count??1),0)-aliases.length===ordered[0]){
    for(const block of layout.blocks)block.faces=block.faces.filter(face=>!aliases.includes(face));
  }
  for (const block of layout.blocks) {
    const seats = layout.accessories.filter(part => part.kind === 'seat' && part.parentId === block.id);
    if (seats.length !== 1) continue;
    const [seat] = seats, opening = underSeatOpening(block, seat);
    if (!opening || drawerHasOtherAssignment(literal, { block, bbox: opening.bbox }, layout.blocks)) continue;
    const sides = nearbySides(block, opening).map(face => face.bbox);
    const found = readUnderSeatBoundaries(image, block.bbox, seat.bbox, sides, block.observedClosureBottom);
    if (!found) continue;
    if (found.seatBottom !== undefined && found.seatBottom > seat.bbox[1] && found.seatBottom < found.facadeBottom) {
      seat.bbox[3] = found.seatBottom;
      if (opening.bbox[3] < found.seatBottom) opening.bbox[3] = found.seatBottom;
      if (ordered[0] === 1 && observed.every(face=>aliases.includes(face)) && !statesStationarySeatBase(literal)) {
        const lower: Face['bbox'] = [opening.bbox[0], found.seatBottom, opening.bbox[2], found.facadeBottom];
        const slack = Math.max(6, span(seat.bbox, 1)*.28);
        const known = block.faces.filter(face=>face!==opening&&sameSeatLane(face.bbox,lower)&&
          overlap(face.bbox,lower,1)>span(lower,1)*.14);
        const [panel] = known;
        // Optics identifies one uninterrupted lower field. Keep it available
        // for the signed drawer and let the normal layout pass check clearance.
        if (known.length===1&&panel.kind==='fixed'&&!panel.pull&&!panel.openingCell&&(panel.count??1)===1&&
          !/полк|двер|зеркал|соседн|shelf|door|mirror/iu.test([panel.finish,panel.basis].join(' '))&&
          Math.abs(panel.bbox[1]-lower[1])<=slack&&Math.abs(panel.bbox[3]-lower[3])<=slack) {
          panel.kind='open';
          panel.bbox=lower;
        }
      }
    }
    if (block.observedClosureBottom === undefined && found.facadeBottom > seat.bbox[3]) block.observedClosureBottom = found.facadeBottom;
  }
}

function groupFingerPullDoors(block: FastPerception['blocks'][number]) {
  const candidates = block.faces.filter(face => face.kind === 'door' && (face.count ?? 1) === 1)
    .sort((a, b) => a.bbox[0] - b.bbox[0]);
  const pairs: [Face, Face, NonNullable<Face['pull']>][] = [];
  for (let i = 1; i < candidates.length; i++) {
    const a = candidates[i - 1], b = candidates[i];
    const w1 = span(a.bbox, 0), w2 = span(b.bbox, 0), h = Math.max(span(a.bbox, 1), span(b.bbox, 1));
    if (a.finish !== b.finish || Math.abs(a.bbox[2] - b.bbox[0]) > Math.min(w1, w2) * .045 ||
        Math.abs(w1 - w2) > Math.max(w1, w2) * .12 || Math.abs(a.bbox[1] - b.bbox[1]) > h * .035 ||
        Math.abs(a.bbox[3] - b.bbox[3]) > h * .035) continue;
    const left = a.pull, right = b.pull;
    if (left?.kind !== 'recessed' || right?.kind !== 'recessed' || left.milling !== 'edge-open' || right.milling !== 'edge-open' ||
        !left.bbox || !right.bbox || left.form === 'projecting' || right.form === 'projecting' ||
        (left.openEdge !== 'right' && left.openEdge !== 'free') || (right.openEdge !== 'left' && right.openEdge !== 'free') ||
        left.evidence !== right.evidence || left.quote !== right.quote) continue;
    const leftMouth = span(left.bbox,0), rightMouth = span(right.bbox,0);
    const margin = Math.max(3, Math.min(w1,w2) * .06);
    if (Math.abs(left.bbox[2] - a.bbox[2]) > margin || Math.abs(right.bbox[0] - b.bbox[0]) > margin ||
        Math.abs(leftMouth - rightMouth) > Math.max(2, .2 * Math.max(leftMouth,rightMouth)) ||
        Math.abs(left.bbox[1] - right.bbox[1]) > Math.max(3, .013*h) || Math.abs(left.bbox[3] - right.bbox[3]) > Math.max(3, .013*h)) continue;
    // A repeated pair stores one section. Its shared edge must resolve independently on each leaf.
    pairs.push([a, b, { ...left, openEdge:'free' }]);
  }
  for (const [a, b, pull] of pairs) {
    if (pairs.filter(pair => pair.includes(a) || pair.includes(b)).length !== 1) continue;
    const envelope: Face = { ...a, count: 2, repeat: 'x', pull,
      bbox: [a.bbox[0], Math.min(a.bbox[1], b.bbox[1]), b.bbox[2], Math.max(a.bbox[3], b.bbox[3])] };
    block.faces = block.faces.flatMap(face => face === a ? [envelope] : face === b ? [] : [face]);
  }
}

/** Resolve independent observations about the same visible component before dimension confirmation. */
export function reconcileNamedMirrorFacades(layout:FastPerception,brief:string,notes:readonly SourceNote[], preserveUnlocatedPulls=false){
  const trusted=notes.filter(note=>note.role!=='specification'||note.transcribed&&!note.needsOriginal);
  const schedule=specifiedStorageInventory(brief,trusted);
  if(schedule.mirrors===undefined)return;
  const faces=layout.blocks.flatMap(block=>block.faces);
  const already=faces.filter(face=>face.kind==='mirror').reduce((n,face)=>n+(face.count??1),0);
  const selected=faces.filter(face=>face.kind==='door'&&/зеркальн\p{L}*\s+(?:фасад|створ(?:к|ок)|двер)|mirror(?:ed)?\s+(?:door|front)/iu.test(face.basis??'')&&
    !/(?:не|без|над|под|рядом\s+с)\s+зеркал|(?:возможно|похож)[^.!?]{0,25}зеркал/iu.test(face.basis??''));
  if(already+selected.reduce((n,face)=>n+(face.count??1),0)!==schedule.mirrors)return;
  for(const face of selected)face.kind='mirror';
  if(storageOrder(brief,trusted).edgeMirrorPull)for(const face of faces.filter(item=>item.kind==='mirror'&&(!preserveUnlocatedPulls||item.pull?.bbox)))
    face.pull={kind:'edge',form:'projecting',evidence:'brief',...(face.pull?.bbox&&{bbox:face.pull.bbox})};
}

/** Flush push fronts do not visibly identify the hinge axis. A signed fitting schedule and
 * dimensioned stepped drawing can allocate them when every low compartment is accounted for. */
function registerPushCompartments(layout: FastPerception, views: readonly FastCaseworkView[], brief: string, notes: readonly SourceNote[]) {
  const inventory=specifiedStorageInventory(brief,notes), order=storageOrder(brief,notes);
  if (!order.pushDrawer || !order.pushFlap || !inventory.drawers || !inventory.flaps) return;
  const assigned=[brief,...notes.filter(note=>note.role==='specification').flatMap(note=>note.requirements)].join('\n');
  if (verifiedReferenceCounts(assigned).doors!==undefined) return;
  if (/(?:распашн|петл)\p{L}*[^.;\n]{0,32}(?:под\s+сидень|низк\p{L}*\s+секци)|(?:откидн|выдвижн)\p{L}*[^.;\n]{0,30}(?:верхн\p{L}*\s+ярус|антресол)/iu.test(assigned)) return;
  const bareSeam = (face: Face) => face.pull?.form==='seam' && !face.pull.bbox && face.pull.evidence!=='brief';
  const selected: Face[]=[];
  for (const block of layout.blocks) {
    const candidates=views.filter(view=>view.widthMm===block.dimensions?.widthMm && view.heightMm===block.dimensions?.heightMm);
    if (candidates.length!==1) return;
    const [view]=candidates;
    for (const shell of view.shells??[]) {
      if (shell.topMm>=view.heightMm*.65) continue;
      const column=view.columns?.filter(cell=>cell.leftMm>=shell.leftMm-.1 && cell.rightMm<=shell.rightMm+.1);
      if (column?.length!==1) return;
      const base=view.plinthMm??0, clear=shell.topMm-base, bw=span(block.bbox,0), bh=span(block.bbox,1);
      const rowCount=1+column[0].shelfLevelsMm.filter(level=>level>base+60 && level<shell.topMm-60).length;
      const fields=block.faces.filter(face=>{
        const x=((face.bbox[0]+face.bbox[2])/2-block.bbox[0])/bw*view.widthMm;
        const y=(block.bbox[3]-(face.bbox[1]+face.bbox[3])/2)/bh*view.heightMm;
        return x>=shell.leftMm && x<=shell.rightMm && y>=base-clear*.1 && y<=shell.topMm+clear*.1 &&
          span(face.bbox,1)/bh*view.heightMm>clear*.22;
      });
      if (fields.length!==rowCount || fields.some(face=>!['door','flap','drawer'].includes(face.kind) ||
        (face.count??1)!==1 || face.pull && face.pull.kind!=='push' && !bareSeam(face))) return;
      selected.push(...fields);
    }
  }
  if (selected.length!==inventory.drawers+inventory.flaps || layout.blocks.some(block=>block.faces.some(face=>
    !selected.includes(face) && (face.kind==='drawer' || face.kind==='flap') && face.pull?.evidence==='brief'))) return;
  for (const face of selected) {
    if (bareSeam(face)) delete face.pull;
    if (face.kind==='door') face.kind='flap';
  }
}

export function reconcilePhotoCaseworkLayout(source: FastPerception, brief: string, notes: readonly SourceNote[] = [],
  evidence: CaseworkEvidence = {}, preserveUnlocatedPulls=false): FastPerception {
  if (!source.sources.some(image => image.image === source.visualImage && image.role === 'appearance')) return source;
  const layout = structuredClone(source);
  reconcileNamedMirrorFacades(layout,brief,notes,preserveUnlocatedPulls);
  if(evidence.views?.length)registerPushCompartments(layout,evidence.views,brief,notes);
  layout.accessories = photoAccessoryMembership(layout, brief, notes).layout.accessories;
  const { literal, hardware, ordered, visible: expectedIsVisible } = signedDrawers(brief, notes, layout.confirmedCounts?.drawers);
  if (ordered.length > 1) throw modelError('MODEL_INVALID', 'Количество выдвижных ящиков и комплектов направляющих в задании различается.');
  const [expected] = ordered;
  const authoritativeDrawing = evidence.views?.some(view => view.columns?.length || view.shells?.length);
  // Recheck a constructive proposal against the current geometry and approved sizes on each pass.
  for (const block of layout.blocks) block.faces = block.faces.filter(face => face.proposal?.kind !== 'under-seat');
  let found = 0;
  const duplicates = new Set<FastPerception['blocks'][number]['faces'][number]>();
  for (const block of layout.blocks) {
    if(!authoritativeDrawing)clarifyExposedLining(block,layout.accessories);
    groupFingerPullDoors(block);
    const addons = layout.accessories.filter(addon => addon.parentId === block.id);
    const shelves = addons.filter(addon => addon.kind === 'shelf');
    const measuredDrawers = block.faces.filter(face => face.kind === 'drawer');
    if (expected !== undefined && expectedIsVisible && !authoritativeDrawing && expected>0) {
      for(const candidate of cushionDrawers(measuredDrawers,addons.filter(addon=>addon.kind==='seat')))
        duplicates.add(candidate);
    }
    for (const drawer of measuredDrawers) {
      found += drawer.count ?? 1;
      if ((drawer.count ?? 1) === 1 && shelves.some(shelf => coincides(drawer.bbox, shelf.bbox))) duplicates.add(drawer);
    }
    const missingLights = !addons.some(addon => addon.kind === 'light');
    const litOpening = block.faces.filter(face => face.kind === 'open' && /led|подсветк/iu.test(face.finish ?? ''));
    if (hardware.lightKelvin !== undefined && missingLights && litOpening.length === 1) {
      const [left, top, right, bottom] = litOpening[0].bbox;
      const y = top + Math.round((bottom - top) * .1);
      const stem = block.id.slice(0, 22) + '-led';
      let id = stem;
      for (let n = 2; layout.accessories.some(addon => addon.id === id) || layout.blocks.some(other => other.id === id); n++) id = stem + '-' + n;
      layout.accessories.push({ id, kind: 'light', parentId: block.id, bbox: [left, y, right, Math.min(bottom, y + 5)] });
    }
  }
  if (duplicates.size && (expected === undefined || found - duplicates.size === expected)) {
    for (const block of layout.blocks) block.faces = block.faces.filter(face => !duplicates.has(face));
    found -= duplicates.size;
  }
  if (expected !== undefined && (expected === found || expected - found === 1) && expectedIsVisible &&
      !authoritativeDrawing && !statesStationarySeatBase(literal)) {
    const envelope = layout.blocks.length === 1 ? { ...explicitEnvelope(brief), ...explicitEnvelope(evidence.requestText ?? '') } : {};
    const order = storageOrder(brief, notes), catalog = materialOptions();
    const t = (primary: string | undefined, guess: string | undefined, fallback: number) =>
      catalog.find(item => item.id === (primary ?? guess))?.thickness || fallback;
    const sites = freeDrawerSites(layout, envelope, { board: t(order.boardMaterial, layout.finishes?.body, 16),
      front: t(order.frontMaterial, layout.finishes?.front, 22), back: t(order.backMaterial, undefined, 3) }).filter(site =>
      expected - found + Number(!!site.placeholder) === 1);
    if (sites.length === 1 && !drawerHasOtherAssignment(literal, sites[0], layout.blocks)) {
      const { block, seat, opening, bbox, empty, placeholder } = sites[0];
      const finish = placeholder?.finish ?? empty?.finish ?? opening.finish;
      opening.bbox[3] = bbox[1];
      block.faces = block.faces.filter(face => face !== empty && face !== placeholder);
      block.faces.push({ kind: 'drawer', bbox, ...(finish && { finish }), ...(placeholder?.pull?.kind === 'push' && { pull: placeholder.pull }),
        proposal: { kind: 'under-seat', seatId: seat.id } });
      if (!placeholder) found++;
    }
  }
  const schedule=specifiedStorageInventory(brief,notes);
  const signedFlaps = schedule.flaps;
  const lowDrawing = evidence.views?.some(view=>view.shells?.some(shell=>shell.topMm<view.heightMm*.65));
  // Only the visible fields inside a low cabinet compete for its signed drawer/tilt mechanisms.
  // A separate row over a tall wardrobe is reconciled against its own dimensioned top box.
  const lowMoving = layout.blocks.flatMap(block=>block.faces.filter(face=>(face.kind==='drawer'||face.kind==='flap') &&
    face.bbox[1]>=block.bbox[3]-(block.bbox[3]-block.bbox[1])*.48));
  const otherMoving = layout.blocks.flatMap(block=>block.faces.filter(face=>(face.kind==='drawer'||face.kind==='flap') && !lowMoving.includes(face))
    .map(face=>({face,block})));
  const independentUpperRow = otherMoving.every(({face,block})=>face.kind==='flap' && !face.pull &&
    face.bbox[3]<=block.bbox[1]+(block.bbox[3]-block.bbox[1])*.35 && evidence.views?.some(view=>view.topBox));
  const deferToPhysicalZones = expected!==undefined && signedFlaps!==undefined && signedFlaps>0 && !!lowDrawing &&
    independentUpperRow && lowMoving.length===expected+signedFlaps && lowMoving.every(face=>(face.count??1)===1 && !face.pull?.bbox);
  if (expected !== undefined && expectedIsVisible && found !== expected && !deferToPhysicalZones) {
    throw modelError('MODEL_INVALID', `Нужна локальная сверка фасадов. В ТЗ ${expected} выдвижных ящиков, на разметке ${found}. Укажи отдельные видимые ящики, полки и неподвижные детали.`);
  }
  for (const block of layout.blocks) {
    const seats = layout.accessories.filter(addon => addon.parentId === block.id && addon.kind === 'seat');
    for (const seat of seats) {
      const owned = block.faces.filter(face => face.kind === 'drawer' && (face.count ?? 1) === 1 &&
        overlap(face.bbox, seat.bbox, 0) >= .8 * span(seat.bbox, 0) &&
        seat.bbox[3] > face.bbox[1] && seat.bbox[3] < face.bbox[3] - 4);
      if (owned.length !== 1) continue;
      const drawer = owned[0];
      const below = [...block.faces].filter(face => face.kind === 'open' && face.bbox[1] < seat.bbox[1] &&
        face.bbox[3] >= seat.bbox[1] - Math.max(6, span(seat.bbox, 1) * .33) &&
        overlap(face.bbox, seat.bbox, 0) >= .8 * span(seat.bbox, 0)).sort((a, b) => b.bbox[3] - a.bbox[3]);
      if (!below.length) continue;
      drawer.bbox[1] = seat.bbox[3];
      below[0].bbox[3] = seat.bbox[3];
    }
    const drawers = block.faces.filter(face => face.kind === 'drawer' && (face.count ?? 1) === 1);
    for (const opening of block.faces.filter(face => face.kind === 'open')) {
      const under = drawers.filter(drawer => overlap(opening.bbox, drawer.bbox, 0) >= .78 * Math.max(span(opening.bbox, 0), span(drawer.bbox, 0)) &&
        drawer.bbox[1] > opening.bbox[1] + span(opening.bbox, 1) * .5 && drawer.bbox[1] < opening.bbox[3] &&
        drawer.bbox[3] >= opening.bbox[3] - span(drawer.bbox, 1) * .2);
      if (under.length === 1) opening.bbox[3] = under[0].bbox[1];
    }
  }
  return layout;
}
