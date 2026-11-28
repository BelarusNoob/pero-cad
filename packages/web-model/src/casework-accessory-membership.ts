import { requestsCabinetBodyOnly } from './casework-mount-datum.js';
import { describedCaseworkSurface } from './casework-photo-surfaces.js';
import type { FastPerception } from './fast-perception.js';
import type { SourceNote } from './reference-context.js';

type Accessory = FastPerception['accessories'][number];
type Block = FastPerception['blocks'][number];
type Box = Block['bbox'];

const overlap = (a: Box, b: Box, axis: 0 | 1) => Math.max(0, Math.min(a[axis + 2], b[axis + 2]) - Math.max(a[axis], b[axis]));
const span = (box: Box, axis: 0 | 1) => box[axis + 2] - box[axis];
const share = (part: Box, owner: Box) => overlap(part, owner, 0) * overlap(part, owner, 1) / (span(part, 0) * span(part, 1));

const requested: Record<Accessory['kind'], RegExp> = {
  panel: /настенн\p{L}*\s+панел|декоративн\p{L}*\s+панел|облицовк|(?:стенов\p{L}*|накладн\p{L}*)\s+панел|панел\p{L}*\s+за\s+(?:шкаф|тумб|корпус)/iu,
  shelf: /(?:отдельн|настенн|навесн|подвесн)\p{L}*\s+полк|полк\p{L}*[^.!?;]{0,28}\s+над\s+(?:тумб|комод|шкаф|корпус)|над\s+(?:тумб|комод|шкаф|корпус)\p{L}*[^.!?;]{0,24}\s+полк|полк\p{L}*\s*[:—–-]?\s*\d+(?:[.,]\d+)?\s*[×xх]\s*\d|(?:остав|сохран|замен|перемест|увелич|укорот|перекрас)\p{L}*[^.!?;]{0,24}\s+полк/iu,
  slats: /реечн\p{L}*\s+панел|панел\p{L}*\s+из\s+реек|\d+\s+(?:реек|рейки)(?!\p{L})/iu,
  mirror: /настенн\p{L}*\s+зеркал|зеркал\p{L}*\s+(?:на\s+стен|над\s+(?:тумб|комод|сидень))/iu,
  hooks: /крючк|настенн\p{L}*\s+вешалк/iu,
  light: /подсветк|светильник|\bled\b/iu,
  seat: /сидень|сидушк|подушк\p{L}*\s+для\s+скам/iu,
};
const separateTop = /столешниц|козыр[её]к|(?:крышк|верхн\p{L}*\s+панел)\p{L}*[^.!?;]{0,28}(?:свес|вылет|выступ)/iu;
const separateBase = /отдельн\p{L}*\s+(?:нижн\p{L}*\s+)?панел\p{L}*\s+(?:под|у\s+пола)/iu;
const topClause = /,\s*(?=(?:крышка|столешница|козыр[её]к|верхняя\s+панель)\s+(?:с(?:о)?\s+(?:свесом|вылетом|выступом)|из\s))/iu;
const unrelated = /(?:предмет|деталь|объект)\p{L}*\s+(?:фона|интерьера)|не\s+(?:относится|входит)\s+(?:к|в)\s+(?:корпус|издели)|(?:фон|стена комнаты)\s*(?:[,.]|$)|wall\s+in\s+the\s+background/iu;
const independentWall = /(?:отдельн|самостоятельн|соседн)\p{L}*\s+(?:(?:настенн|навесн|подвесн|стенов)\p{L}*\s+)?(?:панел|полк|зеркал)|(?:панел|полк|зеркал)\p{L}*[^.!?;]{0,30}\s+отдельно\s+от\s+(?:корпус|издели)/iu;
const joined = /(?:прикрепл[её]н|закрепл[её]н|крепится|встроен|соедин[её]н|примыкает)\p{L}*\s+(?:к|в|с|на)\s+(?:корпус|боковин|стенк|ниш)|(?:панел|облицовк|полк)\p{L}*\s+(?:прихожей|вешалки|ниши|кармана)/iu;

function writtenClauses(brief: string, notes: readonly SourceNote[]) {
  return [brief, ...notes.filter(note => (note.role === 'specification' && (!note.needsOriginal || note.transcribed)) ||
      (note.role === 'detail' && note.transcribed && !note.needsOriginal)).flatMap(note => [...note.requirements, ...note.layout,
      ...note.measured.map(value => value.label + ' ' + value.mm + ' мм')])]
    .flatMap(text => text.split(/[;\n!?]|\.(?!\d)|,\s*(?:а|но|зато)\s+/iu).flatMap(line => line.split(topClause)))
    .filter(text => !/(?:^|[ ,—])(?:без|не\s+(?:добавля|нуж|надо|предусматр|требу))\p{L}*\s+/iu.test(text));
}

function joinsOpening(item: Accessory, block: Block) {
  return !!block.pockets?.some(pocket => pocket.id === item.pocketId && pocket.shape === 'inset' && share(item.bbox, pocket.opening) >= .46) ||
    block.faces.some(face => face.kind === 'open' && share(item.bbox, face.bbox) >= .53);
}

function integralEdge(item: Accessory, block: Block) {
  if ((item.kind !== 'panel' && item.kind !== 'shelf') || item.use || item.pocketId || item.depthQuote ||
      item.widthMm !== undefined || item.heightMm !== undefined || item.depthMm !== undefined || item.thicknessMm !== undefined ||
      item.projection === 'projecting' || item.projection === 'inset') return false;
  const box = item.bbox, shell = block.bbox, w = span(shell, 0), h = span(shell, 1);
  const face = describedCaseworkSurface(item.basis ?? '') ?? describedCaseworkSurface(item.finish ?? '');
  const band = block.mounting?.floorBand ?? block.mounting?.gap;
  const full = overlap(box, shell, 0) >= .87 * Math.max(w, span(box, 0));
  const horizontal = full && span(box, 1) <= .10 * h;
  const matchesRoofWidth = Math.abs(box[0] - shell[0]) <= .025 * w && Math.abs(box[2] - shell[2]) <= .025 * w &&
    overlap(box, shell, 0) >= .95 * Math.max(w, span(box, 0));
  const atTop = Math.min(Math.abs(box[1] - shell[1]), Math.abs(box[3] - shell[1])) <= .04 * h;
  const atBottom = Math.abs(box[3] - shell[3]) <= .041 * h;
  if (horizontal && face === 'top' && atTop && matchesRoofWidth) return true;
  if (horizontal && (face === 'bottom' || band && share(box, band) >= .62) && atBottom) return true;
  if (face === 'side' && item.kind === 'panel' && span(box, 0) <= w * .16 && overlap(box, shell, 1) >= .73 * h &&
      ([0, 2] as const).some(i => Math.abs(box[i] - shell[i]) <= w * .05)) return true;
  if (item.kind !== 'shelf' || face || !matchesRoofWidth || span(box, 1) > .085 * h ||
      Math.abs(box[1] - shell[1]) > .032 * h || share(box, shell) < .62) return false;
  const lanes = block.faces.filter(f => f.kind !== 'open' && f.bbox[1] <= shell[1] + h * .18 && f.bbox[3] > box[3])
    .map(f => [Math.max(f.bbox[0], shell[0]), Math.min(f.bbox[2], shell[2])]).sort((a, b) => a[0] - b[0]);
  let covered = 0, end = shell[0];
  for (const [a, b] of lanes) { covered += Math.max(0, b - Math.max(a, end)); end = Math.max(end, b); }
  return covered >= w * .72;
}

type Decision = 'keep' | 'omit' | 'verify';

/** A source box is evidence of position, while the owner and installation plane need separate support. */
export function photoAccessoryMembership(layout: FastPerception, brief: string, notes: readonly SourceNote[] = []) {
  if (!layout.accessories.length || !layout.sources.some(source => source.image === layout.visualImage && source.role === 'appearance'))
    return { layout, candidates: [] as Accessory[] };
  const clauses = writtenClauses(brief, notes);
  const bodyOnly = requestsCabinetBodyOnly(brief);
  const blocks = new Map(layout.blocks.map(block => [block.id, block]));
  const parts = new Map(layout.accessories.map(item => [item.id, item]));
  const hosts = new Set(layout.accessories.flatMap(item => {
    const parent = parts.get(item.parentId);
    return parent && !unrelated.test([item.basis, item.finish].join(' ')) && share(item.bbox, parent.bbox) >= .35 ? [parent.id] : [];
  }));
  const decisions = new Map<string, Decision>();
  function decide(item: Accessory, visited = new Set<string>()): Decision {
    const cached = decisions.get(item.id);
    if (cached) return cached;
    if (visited.has(item.id)) return 'omit';
    visited.add(item.id);
    const parent = parts.get(item.parentId), block = blocks.get(item.parentId);
    const set = (value: Decision) => { decisions.set(item.id, value); return value; };
    const text = [item.basis, item.finish].join(' ');
    if (parent) {
      const support = decide(parent, visited);
      return set(!unrelated.test(text) && support !== 'omit' && share(item.bbox, parent.bbox) >= .35 ? support : 'omit');
    }
    if (!block) return set('omit');
    const authorized = clauses.some(line => requested[item.kind].test(line));
    const explicitSurface = clauses.some(line => (item.kind === 'shelf' || item.kind === 'panel') && separateTop.test(line) ||
      item.kind === 'panel' && separateBase.test(line));
    if (unrelated.test(text) && !(authorized && requested[item.kind].test(text))) return set('omit');
    if (joinsOpening(item, block) || explicitSurface || authorized && (item.kind === 'shelf' || requested[item.kind].test(text))) return set('keep');
    if (!hosts.has(item.id) && integralEdge(item, block)) return set('omit');
    if (authorized) return set('keep');
    const box = item.bbox, shell = block.bbox, w = span(shell, 0), h = span(shell, 1);
    // A detached panel or shelf below the cabinet falls outside a body-only request.
    if (bodyOnly && block.kind === 'cabinet' && (item.kind === 'panel' || item.kind === 'shelf') &&
      box[1] > shell[3] && box[0] >= shell[0] && box[2] <= shell[2]) return set('omit');
    const gapX = Math.max(shell[0] - box[2], box[0] - shell[2], 0);
    const gapY = Math.max(shell[1] - box[3], box[1] - shell[3], 0);
    if (gapX > w * .13 || gapY > h * .13 || span(box, 0) > w * 1.72 && span(box, 1) > h * 1.52) return set('omit');
    const separatedWall = block.kind === 'cabinet' && ['panel', 'shelf', 'slats', 'mirror'].includes(item.kind) &&
      (gapX > w * .03 || gapY > h * .04) && independentWall.test(text) && !joined.test(text);
    if (separatedWall) return set('omit');
    if (block.kind === 'composition' || !['panel', 'shelf'].includes(item.kind)) return set('keep');
    // Ambiguity does not invalidate the prior observation. Keep it subject to
    // the existing geometric checks when its attachment cannot be confirmed.
    return set(joined.test(text) ? 'verify' : 'keep');
  }
  const accessories = layout.accessories.filter(item => decide(item) !== 'omit');
  const candidates = layout.accessories.filter(item => decide(item) === 'verify' && blocks.has(item.parentId));
  return { layout: accessories.length === layout.accessories.length ? layout : { ...layout, accessories }, candidates };
}

/** Apply only the reviewed records for the same photographed parts. Stock and dimensions remain from the original evidence. */
export function applyPhotoAccessoryMembershipReview(source: FastPerception, checked: FastPerception, candidates: readonly Accessory[],
  brief: string, notes: readonly SourceNote[]) {
  const ids = new Set(candidates.map(item => item.id));
  const accessories = source.accessories.map(item => {
    if (!ids.has(item.id)) return item;
    const seen = checked.accessories.find(part => part.id === item.id && item.kind === part.kind);
    if (!seen || share(item.bbox, seen.bbox) < .48 || share(seen.bbox, item.bbox) < .48 ||
        !source.blocks.some(block => block.id === seen.parentId)) return item;
    return { ...item, parentId: seen.parentId, bbox: seen.bbox, pocketId: seen.pocketId, projection: seen.projection, basis: seen.basis };
  });
  return photoAccessoryMembership({ ...source, accessories }, brief, notes).layout;
}
