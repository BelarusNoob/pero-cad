import type { FastPerception } from './fast-perception.js';

type Block = FastPerception['blocks'][number];
type Accessory = FastPerception['accessories'][number];
type Box = Block['bbox'];
type Pixels = { data: Buffer; width: number; height: number };
type Reading = { opening: Box; ledge: 'header' | 'sill' };
const width = (box: Box) => box[2] - box[0];
const overlapX = (a: Box, b: Box) => Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
const sharesLane = (a: Box, b: Box) => overlapX(a, b) >= .72 * Math.min(width(a), width(b));
const area = (box: Box) => width(box) * (box[3] - box[1]);
const overlap = (a: Box, b: Box) => Math.max(0, overlapX(a, b)) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));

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

function strongestLine(image: Pixels, left: number, right: number, low: number, high: number, kind: 'header' | 'sill') {
  const inset = Math.max(4, Math.round((right - left) * .08));
  const stride = Math.max(1, Math.floor((right - left - 2 * inset) / 50));
  const columns = Array.from({ length: Math.max(0, Math.ceil((right - left - 2 * inset) / stride)) }, (_, i) => left + inset + i * stride);
  const candidates = [];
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
    if (coverage >= .69 && score >= limit && columns.length >= 14) candidates.push({ y, score });
  }
  candidates.sort((a, b) => b.score - a.score);
  const [best] = candidates;
  if (best && !candidates.some(candidate => Math.abs(candidate.y - best.y) >= 8 && candidate.score > best.score * .76)) return best.y;
}

function observePocket(block: Block, shelf: Accessory, light: Accessory, seats: Accessory[], image: Pixels): Reading | undefined {
  const open = block.faces.filter(face => face.kind === 'open' && [light, shelf].every(part =>
    sharesLane(face.bbox, part.bbox) && part.bbox[1] >= face.bbox[1] - 5 && part.bbox[3] <= face.bbox[3] + 8));
  if (open.length !== 1 || !sharesLane(shelf.bbox, light.bbox)) return;
  const seat = seats.filter(part => sharesLane(part.bbox, light.bbox) && part.bbox[1] > light.bbox[3] &&
    part.bbox[1] < open[0].bbox[3])
    .sort((a, b) => a.bbox[1] - b.bbox[1])[0];
  if (!seat && shelf.bbox[1] <= light.bbox[3] + 12) return;

  const bay = pixels(open[0].bbox, image), lightBox = pixels(light.bbox, image), ledge = pixels(shelf.bbox, image);
  const left = Math.max(bay[0], lightBox[0], ledge[0]), right = Math.min(bay[2], lightBox[2], ledge[2]);
  const span = right - left;
  if (span < 36 || span < .65 * Math.max(width(lightBox), width(ledge))) return;
  const reach = Math.max(6, Math.min(22, Math.round(span * .105)));
  const header = strongestLine(image, left, right, Math.max(bay[1], lightBox[1] - reach), Math.min(bay[3], lightBox[3] + reach), 'header');
  if (header === undefined) return;
  const seatTop = seat ? pixels(seat.bbox, image)[1] : bay[3];
  const distinctLedge = ledge[1] > lightBox[3] + .10 * span;
  const ledgeError = !shelf.projection && !shelf.pocketId && seat ? Math.min(34,span*.20) : span*.11;
  const bottom = strongestLine(image, left, right,
    Math.max(header + Math.max(18, span * .16), distinctLedge ? ledge[1] - ledgeError : 0),
    Math.min(seatTop - Math.max(6, span * .055), header + span * .90, bay[3] - 4, distinctLedge ? ledge[3] + ledgeError : image.height), 'sill');
  if (bottom === undefined) return;
  const distance = (line: number) => Math.max(ledge[1] - line, line - ledge[3], 0);
  if (Math.min(distance(header), distance(bottom)) > Math.max(reach,ledgeError)) return;
  const opening = [left, header, right, bottom].map((coordinate, i) =>
    Math.round(1000 * coordinate / (i % 2 ? image.height : image.width))) as Box;
  return { opening, ledge: distance(header) <= distance(bottom) ? 'header' : 'sill' };
}

const sameOpening = (a: Box, b: Box) => overlap(a, b) > Math.min(area(a), area(b)) * .35;

/** Recover a missing aperture from an unambiguous light/reveal pair and two independently visible boundaries. */
export function refineOrphanPhotoPockets(layout: FastPerception, image: Pixels): void {
  const reserved = new Set([...layout.blocks.flatMap(block => (block.pockets ?? []).map(pocket => pocket.id)),
    ...layout.accessories.flatMap(part => part.pocketId ? [part.pocketId] : [])]);
  function nextId(light: Accessory) {
    const name = 'pocket-' + light.id.slice(0, 18);
    let id = name;
    for (let i = 2; reserved.has(id); i++) id = name + '-' + i;
    return id;
  }
  for (const block of layout.blocks) {
    const parts = layout.accessories.filter(part => part.parentId === block.id);
    const shelves = parts.filter(part => part.kind === 'shelf' && part.projection !== 'projecting' && part.projection !== 'inset' && part.depthMm === undefined);
    const lights = parts.filter(part => part.kind === 'light' && part.projection !== 'projecting');
    const seats = parts.filter(part => part.kind === 'seat');
    const pairs = shelves.flatMap(shelf => lights.flatMap(light => {
      if (shelf.pocketId && light.pocketId && shelf.pocketId !== light.pocketId) return [];
      const id = light.pocketId ?? shelf.pocketId;
      if (id && layout.blocks.some(owner => owner.pockets?.some(pocket => pocket.id === id))) return [];
      if (id && layout.accessories.some(part => part.pocketId === id && part.parentId !== block.id)) return [];
      const read = observePocket(block, shelf, light, seats, image);
      if (!read || block.pockets?.some(pocket => (pocket.shape !== 'uncertain' || pocket.evidence === 'brief') &&
          sameOpening(pocket.opening, read.opening))) return [];
      return [{ shelf, light, id, read, linked: Boolean(shelf.pocketId && light.pocketId) }];
    }));
    for (const pair of pairs) {
      const { shelf, light, read: { opening, ledge } } = pair;
      if (pairs.some(other => other !== pair && (other.linked || !pair.linked) &&
        (other.shelf === shelf || other.light === light || other.id && other.id === pair.id ||
          sameOpening(other.read.opening, opening)))) continue;
      const id = pair.id ?? nextId(light);
      reserved.add(id);
      const [left, top, right, bottom] = opening, stripe = Math.max(2, Math.round(3000 / image.height));
      light.pocketId = shelf.pocketId = id;
      shelf.projection = 'flush';
      light.bbox = [left, top, right, top + stripe];
      shelf.bbox = ledge === 'header' ? [...light.bbox] : [left, bottom - stripe, right, bottom];
      block.pockets = [...(block.pockets ?? []),
        { id, shape: 'inset', evidence: 'visual', opening,
          basis: 'На исходном виде различимы верхняя граница освещённого проёма и отдельный нижний откос.' }];
    }
  }
}
