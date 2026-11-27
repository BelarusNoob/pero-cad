import type { FastPerception } from './fast-perception.js';

/** A single field has no repetition axis. Keep a genuinely unrecognized multi-axis group unresolved. */
export function observedRepeat(value:unknown,count:unknown){
  if(value==null||value===false)return undefined;
  if(typeof value!=='string')return value;
  const word=value.trim().toLowerCase().replace(/[_-]+/gu,' ').replace(/\s+/gu,' ');
  if(/^(?:x|horizontal(?:ly)?|left to right|по горизонтали|слева направо)$/u.test(word))return 'x';
  if(/^(?:y|vertical(?:ly)?|top to bottom|по вертикали|сверху вниз)$/u.test(word))return 'y';
  if(count===1||/^(?:|none|single|unknown|unspecified|нет|одиночный|не указано)$/u.test(word))return undefined;
  return value;
}

type Block = FastPerception['blocks'][number];
type Face = Block['faces'][number];
type Box = Face['bbox'];

const width = (box: Box) => box[2] - box[0];
const height = (box: Box) => box[3] - box[1];
const overlap = (lo: number, hi: number, otherLo: number, otherHi: number) =>
  Math.min(hi, otherHi) - Math.max(lo, otherLo);
const sameLane = (a: Box, b: Box) => overlap(a[0], a[2], b[0], b[2]) >= .76 * Math.max(width(a), width(b));
const sameSpan = (top: number, bottom: number, box: Box) =>
  overlap(top, bottom, box[1], box[3]) >= .78 * Math.max(bottom - top, height(box));

function independentSlots(header: Face, lane: Face[]) {
  const count = header.count!;
  const children = lane.filter(face => face.kind === header.kind && (face.count ?? 1) === 1)
    .sort((a, b) => a.bbox[1] - b.bbox[1]);
  const choices: Face[][] = [];
  for (let i = 0; i + count <= children.length; i++) {
    const run = children.slice(i, i + count);
    if (run.slice(1).some(({ bbox }, j) =>
      Math.abs(bbox[1] - run[j].bbox[3]) > Math.max(2, .23 * Math.min(height(bbox), height(run[j].bbox))))) continue;
    if (sameSpan(run[0].bbox[1], run.at(-1)!.bbox[3], header.bbox) ||
        run.some(child => sameSpan(child.bbox[1], child.bbox[3], header.bbox))) choices.push(run);
  }
  if (choices.length !== 1) return;
  // A common, explicitly specified pull cannot disappear when replacing the heading.
  if (header.pull?.bbox && header.pull.evidence === 'brief' &&
      choices[0].some(face => face.pull?.evidence !== 'brief')) return;
  return choices[0];
}

function spanBetweenOpenings(header: Face, lane: Face[], outline: Box) {
  if (header.kind === 'open') return;
  const count = header.count!, [left, top, right, bottom] = header.bbox, cell = bottom - top;
  const openings = lane.filter(face => face.kind === 'open').map(face => face.bbox);
  const starts = new Set(openings.filter(box => box[1] < top - cell * .5).map(box => box[3]));
  const ends = new Set(openings.filter(box => box[3] > bottom + cell * .5).map(box => box[1]));
  const choices: Box[] = [];
  for (const start of starts) for (const end of ends) {
    const pitch = (end - start) / count;
    if (start < outline[1] || end > outline[3] || pitch < cell * .7 || pitch > cell * 1.35) continue;
    const index = Math.round(((top + bottom) / 2 - start) / pitch - .5);
    if (index < 0 || index >= count || !sameSpan(start + index * pitch, start + (index + 1) * pitch, header.bbox)) continue;
    const occupied = lane.some(face => face.kind !== 'open' &&
      overlap(start, end, face.bbox[1], face.bbox[3]) > Math.max(2, pitch * .23));
    if (!occupied) choices.push([left, start, right, end]);
  }
  return choices.length === 1 ? choices[0] : undefined;
}

/** A repeated heading can be the whole row, a single representative or the alias of explicit slots. */
export function resolvePhotographicVerticalRows(block: Block) {
  const faces = [...block.faces];
  for (const header of block.faces) {
    const count = header.count ?? 1;
    if (header.repeat !== 'y' || count < 2 || count > 24 || !faces.includes(header)) continue;
    const lane = faces.filter(face => face !== header && sameLane(face.bbox, header.bbox));
    const slots = independentSlots(header, lane);
    if (slots) {
      for (const slot of slots) {
        slot.finish ??= header.finish;
        if (!header.pull?.bbox) slot.pull ??= header.pull;
        if (slot.kind === 'open') slot.openingCell = true;
      }
      faces.splice(faces.indexOf(header), 1);
      continue;
    }
    const bounds = spanBetweenOpenings(header, lane, block.bbox);
    if (bounds) faces[faces.indexOf(header)] = { ...header, bbox: bounds };
  }
  block.faces = faces;
}
