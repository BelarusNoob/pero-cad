import type { FastPerception } from './fast-perception.js';
import type { SourceNote } from './reference-context.js';
import { specifiedStorageInventory } from './storage-inventory.js';

type Pixels = { data: Buffer; width: number; height: number };
type Box = [number, number, number, number];
type Mark = { x: number; y: number; score: number };
type Accessory = FastPerception['accessories'][number];
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const intensity = (image: Pixels, x: number, y: number) => {
  const at = 3 * (y * image.width + x);
  return .26 * image.data[at] + .58 * image.data[at + 1] + .16 * image.data[at + 2];
};

function uprightContrast(image: Pixels, x: number, y: number, side: number, bothSides = false) {
  const center = (intensity(image, x - 1, y) + intensity(image, x, y) + intensity(image, x + 1, y)) / 3;
  let left = 0, right = 0;
  for (let dx = side; dx <= side + 2; dx++) {
    left += intensity(image, x - dx, y);
    right += intensity(image, x + dx, y);
  }
  return center - (bothSides ? Math.max(left, right) / 3 : (left + right) / 6);
}

function rowsOfMarks(peaks: Mark[], tolerance: number) {
  const rows: Mark[][] = [];
  for (const mark of [...peaks].sort((a, b) => a.y - b.y)) {
    const row = rows.at(-1);
    if (row && mark.y - row[0].y <= tolerance) row.push(mark);
    else rows.push([mark]);
  }
  return rows;
}

function staggeredRows(rows: Mark[][]) {
  if (rows.length !== 2) return false;
  const [long, short] = [...rows].sort((a, b) => b.length - a.length)
    .map(row => row.map(mark => mark.x).sort((a, b) => a - b));
  return long.length >= 3 && short.length === long.length - 1 &&
    short.every((x, i) => Math.abs(x - (long[i] + long[i + 1]) / 2) < (long[i + 1] - long[i]) * .24);
}

const xspan = (box: Box) => box[2] - box[0];
const yspan = (box: Box) => box[3] - box[1];
const area = (box: Box) => xspan(box) * yspan(box);
const shared = (a: Box, b: Box) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
  Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));

function nestedObservation(group: Accessory, item: Accessory) {
  return group !== item && group.parentId === item.parentId &&
    (!group.pocketId || !item.pocketId || group.pocketId === item.pocketId) &&
    area(item.bbox) < area(group.bbox) * .38 && shared(group.bbox, item.bbox) >= area(item.bbox) * .86;
}

function hookSupport(layout: FastPerception, addon: Accessory): Box | undefined {
  const parent = layout.accessories.find(item => item.id === addon.parentId && (item.kind === 'panel' || item.kind === 'slats'));
  if (parent && shared(addon.bbox, parent.bbox) >= area(addon.bbox) * .86) return parent.bbox;
  const block = layout.blocks.find(item => item.id === addon.parentId);
  const lanes = block?.faces.filter(face => face.kind === 'open' && shared(addon.bbox, face.bbox) >= area(addon.bbox) * .86);
  if (lanes?.length === 1) return lanes[0].bbox;
}

function hookCandidates(image: Pixels, [left, top, right, bottom]: Box, side: number, half: number, bothSides: boolean) {
  const countY = 2 * half + 1, candidates: Mark[] = [];
  for (let x = left; x <= right; x++) {
    // A true upright fitting can be bright against the surface on both sides. A single bright lip on a shadow often is not.
    const contrasts = Array.from({ length: bottom - top + 2 * half + 1 }, (_, i) => uprightContrast(image, x, top - half + i, side, bothSides));
    let sum = 0, supported = 0;
    for (let i = 0; i < contrasts.length; i++) {
      const add = contrasts[i];
      sum += clamp(add, 0, 55); supported += Number(add > 12);
      if (i >= countY) {
        const remove = contrasts[i - countY];
        sum -= clamp(remove, 0, 55); supported -= Number(remove > 12);
      }
      const score = sum * supported / (countY ** 2);
      if (i >= countY - 1 && supported >= Math.ceil(countY * .64) && score >= 16)
        candidates.push({ x, y: top + i - 2 * half, score });
    }
  }
  return candidates.sort((a, b) => b.score - a.score);
}

function nearMark(a: Mark, b: Mark, side: number, half: number) {
  return Math.abs(a.x - b.x) <= side * 2 && Math.abs(a.y - b.y) <= half * 2;
}

function distinctMarks(candidates: Mark[], side: number, half: number, limit: number) {
  const peaks: Mark[] = [];
  for (const mark of candidates) {
    if (peaks.every(other => !nearMark(mark, other, side, half))) peaks.push(mark);
    if (peaks.length === limit) break;
  }
  return peaks;
}

const inside = (mark: Mark, [l, t, r, b]: Box) => mark.x >= l && mark.x <= r && mark.y >= t && mark.y <= b;

/** Split an observed group into rows and reconcile smaller annotations only against a positive complete reading. */
export function refinePhotographicHookRows(layout: FastPerception, image: Pixels, context: HookCountContext = {}) {
  const original = layout.accessories, used = new Set([...layout.blocks, ...original].map(item => item.id));
  const parents = new Set(original.map(item => item.parentId));
  const visualCount = layout.sources.some(source => source.image === layout.visualImage && source.role === 'appearance') &&
    !hasSpecifiedHookCount(context.brief, context.notes);
  const scale = [image.width, image.height, image.width, image.height];
  const pixels = (box: Box) => box.map((point, i) => Math.round(point * scale[i] / 1000)) as Box;
  const normalized = (box: Box) => box.map((point, i) => clamp(Math.round(point * 1000 / scale[i]), 0, 1000)) as Box;
  const split = new Map<Accessory, Accessory[]>(), aliases = new Map<Accessory, number>();
  for (const addon of original) {
    const unmarked = context.inferUnmarkedRows && visualCount && addon.count === undefined;
    const count = addon.count ?? (unmarked ? 20 : 0);
    if (addon.kind !== 'hooks' || count < 4 || count > 20 || parents.has(addon.id)) continue;
    const box = pixels(addon.bbox), [l, t, r, b] = box, w = xspan(box), h = yspan(box);
    if (w < 45 || h < 44 || w * h > 180_000) continue;
    const side = clamp(Math.floor(w / 32), 4, 10), half = clamp(Math.round(context.markerHalfHeight ?? h * .071), 6, 20);
    const support = hookSupport(layout, addon), domain = support && pixels(support);
    // Two annotated pairs can miss an end fitting. Search up to its contrast window on the same panel.
    const mayMissEnd = !!domain && context.twoSidedOnly && count === 4;
    const xpad = Math.round(w * (domain ? .18 : .08)) + (mayMissEnd ? side * 2 : 0);
    const ypad = half + (domain ? Math.max(4, Math.round(h * .07)) : 0);
    // Both contrast samples must remain on the same supporting panel.
    const bounds: Box = [Math.max(l-xpad,(domain?.[0]??0)+side+2), Math.max(half, t - ypad, domain?.[1] ?? 0),
      Math.min(image.width - side - 3, r + xpad, (domain?.[2]??image.width)-side-2),
      Math.min(image.height - half - 1, b + ypad, domain?.[3] ?? image.height)];
    if (xspan(bounds) < 30 || yspan(bounds) < half * 2) continue;
    const siblings = original.filter(other => other !== addon && other.kind === 'hooks' && other.parentId === addon.parentId);
    const foreign = siblings.filter(other => !nestedObservation(addon, other) && shared(addon.bbox, other.bbox) < area(other.bbox) * .4)
      .map(other => pixels(other.bbox));
    const candidates = (bothSides: boolean) => hookCandidates(image, bounds, side, half, bothSides)
      .filter(mark => !foreign.some(mount => inside(mark, mount)));
    const strict = candidates(true);
    const locate = (marks: Mark[], extend: number) => {
      const peaks = distinctMarks(marks.filter(mark => mark.x >= l - extend && mark.x <= r + extend), side, half, count + 2);
      const alternatives=unmarked?Array.from({length:count-3},(_,i)=>4+i):
        context.twoSidedOnly?(mayMissEnd?[count+1,count]:[count,count-1,count-2]):[count,count-1,count+1];
      const possible:Mark[][][]=[];
      for (const n of visualCount ? alternatives.filter(value=>value>=4) : [count]) {
        if (peaks.length < n || peaks[n] && peaks[n - 1].score < peaks[n].score * 1.22) continue;
        const rows = rowsOfMarks(peaks.slice(0, n), half * 1.25);
        if(unmarked){
          if(staggeredRows(rows))possible.push(rows);
          continue;
        }
        if (rows.length >= 2 && rows.every(row => row.length >= 2) && (n === count || staggeredRows(rows))) return rows;
      }
      if(possible.length===1)return possible[0];
    };
    const proven = locate(strict, xpad);
    const rows = proven ?? (!context.twoSidedOnly ? locate(candidates(false), xpad) : undefined);
    if (!rows) continue;
    if (visualCount && proven) for (const other of siblings.filter(item => item.count === 1 && !parents.has(item.id) && nestedObservation(addon, item))) {
      const [x0, y0, x1, y1] = pixels(other.bbox);
      const observation: Box = [x0 - side, y0 - half / 2, x1 + side, y1 + half / 2];
      const occupied = proven.flat();
      const extra = strict.some(mark => inside(mark, observation) && occupied.every(known => !nearMark(mark, known, side, half)));
      if (!extra) aliases.set(other, (aliases.get(other) ?? 0) + 1);
    }
    split.set(addon, rows.map((row, index) => {
      const base = addon.id.slice(0, 24) + '-row-' + (index + 1);
      let id = base;
      for (let next = 2; used.has(id); next++) id = base + '-' + next;
      used.add(id);
      const centerY = row.reduce((sum, hook) => sum + hook.y, 0) / row.length;
      const box: Box = [Math.max(domain?.[0] ?? 0, Math.min(...row.map(hook => hook.x)) - side),
        Math.max(domain?.[1] ?? 0, centerY - half), Math.min(domain?.[2] ?? image.width, Math.max(...row.map(hook => hook.x)) + side),
        Math.min(domain?.[3] ?? image.height, centerY + half * 1.35)];
      const columns=row.map(hook=>clamp(Math.round(hook.x*1000/image.width),0,1000)).sort((a,b)=>a-b);
      return { ...addon, id, count: row.length, bbox: normalized(box), hookCenters: columns };
    }));
  }
  layout.accessories = original.flatMap(addon => split.get(addon) ?? (aliases.get(addon) === 1 ? [] : [addon]));
}

type HookCountContext = { brief?: string; notes?: readonly SourceNote[]; twoSidedOnly?: boolean; markerHalfHeight?: number; inferUnmarkedRows?: boolean };
const countWord = '(?:\\d{1,3}|од(?:ин|на|ну|ного)|дв[ае]|три|четыре|пять|шесть|семь|восемь|девять|десять)';
const hookName = 'крюч(?:ок|к\\p{L}*)';
const numberedHooks = new RegExp(`(?<![\\p{L}\\d])(?:${countWord}\\s+(?:шт\\.?\\s+)?(?:металлическ\\p{L}*\\s+)?${hookName}|` +
  `${hookName}\\s*(?:[:=–—-]\\s*|\\s+)(?:по\\s+)?${countWord})(?![\\p{L}\\d])`, 'iu');

export function hasSpecifiedHookCount(brief = '', notes: readonly SourceNote[] = []) {
  const cards = notes.filter(note => note.role === 'specification' && (!note.needsOriginal || note.transcribed));
  if (specifiedStorageInventory(brief, cards).hooks !== undefined) return true;
  const lines = [brief, ...cards.flatMap(note => [...note.requirements, ...note.layout])];
  const positioned = new RegExp(`(?:верхн|нижн|перв|втор|лев|прав)\\p{L}*\\s+ряд\\p{L}*\\s*(?:[:=–—-]\\s*)?(?:по\\s+)?${countWord}(?![\\p{L}\\d])`, 'iu');
  return lines.some(line => line.split(/[;!?\n]|\.(?!\d)/u).some(clause =>
    !/примерно|около|ориентировочн|несколько|от\s+\d+\s+до/iu.test(clause) &&
    (numberedHooks.test(clause) || /без\s+крючков/iu.test(clause)))) ||
    lines.some(line => /крюч(?:ок|к\p{L}*)/iu.test(line) && !/примерно|ориентировочн/iu.test(line) && positioned.test(line));
}

type Attachment = { box: Box; x: number; y: number; score: number };
function shortAttachments(p: Pixels, [l, t, r, b]: Box): Attachment[] | undefined {
  const w = r - l, h = b - t;
  if (w < 32 || h < 10 || w < 1.65 * h || w * h > 45_000) return;
  const side = clamp(Math.round(w / 20), 4, 7);
  const left = Math.max(side + 2, l - Math.max(4, Math.round(w * .065)));
  const right = Math.min(p.width - side - 2, r + Math.max(4, Math.round(w * .065)));
  const top = Math.max(0, t - Math.round(h * .5)), bottom = Math.min(p.height, b + Math.round(h * .5));
  const columns = right - left, rows = bottom - top;
  if (columns < 24 || rows < 12) return;
  const data = new Uint8Array(columns * rows), queue = new Int32Array(data.length);
  for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
    const delta = uprightContrast(p, x, y, side, true);
    if (delta >= 11) data[(y - top) * columns + x - left] = Math.min(100, Math.round(delta));
  }
  const found: Attachment[] = [];
  for (let seed = 0; seed < data.length; seed++) {
    if (!data[seed]) continue;
    let n = 1, sx = 0, sy = 0, score = data[seed], x0 = columns, x1 = 0, y0 = rows, y1 = 0;
    data[seed] = 0;
    queue[0] = seed;
    function visit(index: number) {
      if (!data[index]) return;
      score += data[index];
      data[index] = 0;
      queue[n++] = index;
    }
    for (let at = 0; at < n; at++) {
      const index = queue[at], x = index % columns, y = Math.floor(index / columns);
      x0 = Math.min(x0, x); x1 = Math.max(x1, x + 1);
      y0 = Math.min(y0, y); y1 = Math.max(y1, y + 1);
      sx += x; sy += y;
      if (x > 0) visit(index - 1);
      if (x + 1 < columns) visit(index + 1);
      if (y > 0) visit(index - columns);
      if (y + 1 < rows) visit(index + columns);
    }
    const dx = x1 - x0, dy = y1 - y0, strength = score / n;
    if (dx < 2 || dx > Math.min(18, h * .62) || dy < Math.max(6, h * .36, dx * 1.25) || dy > h * 1.55 ||
        x0 === 0 || x1 === columns || y0 === 0 || y1 === rows || n < dx * dy * .45 || strength < 15) continue;
    found.push({ box: [left + x0, top + y0, left + x1, top + y1], x: left + sx / n, y: top + sy / n, score: strength });
  }
  return found.sort((a, b) => a.x - b.x);
}

function reliablySeparated(parts: readonly Attachment[], [l, t, r, b]: Box) {
  if (parts.length !== 2 && parts.length !== 3) return false;
  const w = r - l, h = b - t;
  const [first] = parts, last = parts.at(-1)!;
  if (first.x > l + w * .22 || last.x < r - w * .24 || parts.some(part => part.y < t - h * .25 || part.y > b + h * .25) ||
      Math.max(...parts.map(part => part.y)) - Math.min(...parts.map(part => part.y)) > Math.max(4, h * .33) ||
      Math.min(...parts.map(part => part.score)) * 2.5 < Math.max(...parts.map(part => part.score))) return false;
  const gaps = parts.slice(1).map((part, index) => part.x - parts[index].x);
  return Math.min(...gaps) >= Math.max(10, w * .19) && Math.max(...gaps) <= Math.min(...gaps) * 1.65;
}

function clearMiddle(p: Pixels, parts: readonly Attachment[], [left, top, right, bottom]: Box) {
  const h = bottom - top;
  const x0 = parts[0].box[2] + 2, x1 = parts[1].box[0] - 2;
  if (x1 - x0 < 10) return false;
  let darkColumns = 0;
  for (let x = x0; x < x1; x++) {
    let obscured = 0;
    for (let y = top; y < bottom; y++) {
      const board = Math.min(intensity(p, left, y), intensity(p, right - 1, y));
      if (intensity(p, x, y) < board - Math.max(24, board * .33)) obscured++;
    }
    darkColumns = obscured > h * .53 ? darkColumns + 1 : 0;
    if (darkColumns >= 4) return false;
  }
  return true;
}

function confirmStaggeredRows(layout:FastPerception,image:Pixels,context:HookCountContext) {
  const parents=[...new Set(layout.accessories.filter(item=>item.kind==='hooks').map(item=>item.parentId))];
  for(const parent of parents){
    const rows=layout.accessories.filter(item=>item.parentId===parent&&item.kind==='hooks').sort((a,b)=>a.bbox[1]-b.bbox[1]);
    if(rows.length!==2||rows.some(row=>(row.count??0)<2||row.hookCenters||layout.accessories.some(item=>item.parentId===row.id)))continue;
    const [upper,lower]=rows, support=hookSupport(layout,upper);
    const expected=upper.count!+lower.count!;
    if(!support||support!==hookSupport(layout,lower)||upper.bbox[3]>=lower.bbox[1]||
      (upper.pocketId??'')!==(lower.pocketId??''))continue;
    const other=layout.accessories.filter(item=>!rows.includes(item)), names=new Set(other.map(item=>item.id));
    const hull:Box=[Math.min(upper.bbox[0],lower.bbox[0]),upper.bbox[1],Math.max(upper.bbox[2],lower.bbox[2]),lower.bbox[3]];
    const sample={...layout,accessories:[...other,{...upper,bbox:hull,count:expected}]};
    refinePhotographicHookRows(sample,image,{...context,twoSidedOnly:true});
    const observed=sample.accessories.filter(item=>!names.has(item.id)).sort((a,b)=>a.bbox[1]-b.bbox[1]);
    const measured=observed.reduce((sum,item)=>sum+(item.count??0),0);
    const missingOne = observed.length === 2 && measured === expected + 1 && observed.every((row,i) => row.count! >= rows[i].count!);
    if(observed.length!==2||measured===expected||measured>expected&&!missingOne||measured<expected-2||
      observed.some((row,i)=>shared(row.bbox,rows[i].bbox)<area(row.bbox)*.48)) continue;
    for(const [i,row] of rows.entries())Object.assign(row,{bbox:observed[i].bbox,count:observed[i].count,hookCenters:observed[i].hookCenters});
  }
}

/** Confirm a short, identified row, without searching for new places to add hardware. */
export function refinePhotographicShortHookRows(layout: FastPerception, image: Pixels, context: HookCountContext = {}) {
  if (hasSpecifiedHookCount(context.brief, context.notes)) return;
  const scale = [image.width, image.height, image.width, image.height];
  layout.accessories = layout.accessories.map(addon => {
    if (addon.kind !== 'hooks' || addon.hookCenters || (addon.count !== 2 && addon.count !== 3) || layout.accessories.some(part => part.parentId === addon.id)) return addon;
    const box = addon.bbox.map((coordinate, axis) => Math.round(coordinate * scale[axis] / 1000)) as Box;
    const parts = shortAttachments(image, box);
    if (!parts || parts.length === addon.count || !reliablySeparated(parts, box) ||
        (parts.length === 2 && !clearMiddle(image, parts, box))) return addon;
    const [first] = parts, last = parts.at(-1)!;
    const extent = [first.box[0] - 3, Math.min(...parts.map(part => part.box[1])) - 2,
      last.box[2] + 3, Math.max(...parts.map(part => part.box[3])) + 2];
    return { ...addon, count: parts.length, hookCenters:parts.map(part=>Math.round(part.x*1000/image.width)),
      bbox: extent.map((value, axis) => clamp(Math.round(value * 1000 / scale[axis]), 0, 1000)) as Box };
  });
  confirmStaggeredRows(layout,image,context);
}
