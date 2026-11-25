import type { FastPerception } from './fast-perception.js';
import type { SourceNote } from './reference-context.js';
import { specifiedStorageInventory } from './storage-inventory.js';

type Pixels = { data: Buffer; width: number; height: number };
type Box = [number, number, number, number];
type Mark = { x: number; y: number; score: number };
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

/** Refine the localized group in the photograph. Staggered rows can disambiguate a visual count. */
export function refinePhotographicHookRows(layout: FastPerception, image: Pixels, context: HookCountContext = {}) {
  const used = new Set([...layout.blocks, ...layout.accessories].map(item => item.id));
  layout.accessories = layout.accessories.flatMap(addon => {
    const count = addon.count ?? 0;
    if (addon.kind !== 'hooks' || count < 4 || count > 20 || layout.accessories.some(item => item.parentId === addon.id)) return [addon];
    const scale = [image.width, image.height, image.width, image.height];
    const [l, t, r, b] = addon.bbox.map((x, i) => Math.round(x * scale[i] / 1000));
    if (r - l < 45 || b - t < 44 || (r - l) * (b - t) > 180_000) return [addon];
    const side = clamp(Math.floor((r - l) / 32), 4, 10), half = clamp(Math.round((b - t) * .071), 6, 20);
    const countY = 2 * half + 1;
    const candidates: Mark[] = [];
    const pad = Math.round((r - l) * .08);
    const left = Math.max(side + 2, l - pad), right = Math.min(image.width - side - 3, r + pad);
    const top = Math.max(half, t - half), bottom = Math.min(image.height - half - 1, b + half);
    for (let x = left; x <= right; x++) {
      // Sliding statistic over a short upright highlight, measured against wood at both sides.
      const contrasts = Array.from({ length: bottom - top + 2 * half + 1 }, (_, i) => uprightContrast(image, x, top - half + i, side));
      let sum = 0, supported = 0;
      for (let i = 0; i < contrasts.length; i++) {
        const add = contrasts[i];
        sum += clamp(add, 0, 55); supported += Number(add > 12);
        if (i >= countY) {
          const remove = contrasts[i - countY];
          sum -= clamp(remove, 0, 55); supported -= Number(remove > 12);
        }
        if (i >= countY - 1 && supported >= Math.ceil(countY * .64) && sum * supported / (countY ** 2) >= 16)
          candidates.push({ x, y: top - half + i - half, score: sum * supported / (countY ** 2) });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    const visualCount = layout.sources.some(source => source.image === layout.visualImage && source.role === 'appearance') &&
      !hasSpecifiedHookCount(context.brief, context.notes);
    const locate = (extend: number) => {
      const peaks: Mark[] = [];
      for (const mark of candidates) {
        if (mark.x < l - extend || mark.x > r + extend) continue;
        if (peaks.every(other => Math.abs(mark.x - other.x) > side * 2 || Math.abs(mark.y - other.y) > half * 2)) peaks.push(mark);
        if (peaks.length > count + 1) break;
      }
      for (const n of visualCount ? [count, count-1, count+1] : [count]) {
        if (peaks.length < n || peaks[n] && peaks[n-1].score < peaks[n].score * 1.22) continue;
        const rows = rowsOfMarks(peaks.slice(0,n),half * 1.25);
        if (rows.length >= 2 && rows.every(row=>row.length >= 2) && (n===count||staggeredRows(rows))) return rows;
      }
    };
    const rows = locate(0) ?? locate(pad);
    if (!rows) return [addon];
    return rows.map((row, index) => {
      const base = addon.id.slice(0, 24) + '-row-' + (index + 1);
      let id = base;
      for (let next = 2; used.has(id); next++) id = base + '-' + next;
      used.add(id);
      const centerY = row.reduce((sum, hook) => sum + hook.y, 0) / row.length;
      const box: Box = [Math.min(...row.map(hook => hook.x)) - side, centerY - half,
        Math.max(...row.map(hook => hook.x)) + side, centerY + half * 1.35];
      return { ...addon, id, count: row.length, bbox: box.map((point, i) => clamp(Math.round(point * 1000 / scale[i]), 0, 1000)) as Box };
    });
  });
}

type HookCountContext = { brief?: string; notes?: readonly SourceNote[] };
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

/** Confirm a short, identified row, without searching for new places to add hardware. */
export function refinePhotographicShortHookRows(layout: FastPerception, image: Pixels, context: HookCountContext = {}) {
  if (hasSpecifiedHookCount(context.brief, context.notes)) return;
  const scale = [image.width, image.height, image.width, image.height];
  layout.accessories = layout.accessories.map(addon => {
    if (addon.kind !== 'hooks' || (addon.count !== 2 && addon.count !== 3) || layout.accessories.some(part => part.parentId === addon.id)) return addon;
    const box = addon.bbox.map((coordinate, axis) => Math.round(coordinate * scale[axis] / 1000)) as Box;
    const parts = shortAttachments(image, box);
    if (!parts || parts.length === addon.count || !reliablySeparated(parts, box) ||
        (parts.length === 2 && !clearMiddle(image, parts, box))) return addon;
    const [first] = parts, last = parts.at(-1)!;
    const extent = [first.box[0] - 3, Math.min(...parts.map(part => part.box[1])) - 2,
      last.box[2] + 3, Math.max(...parts.map(part => part.box[3])) + 2];
    return { ...addon, count: parts.length, bbox: extent.map((value, axis) => clamp(Math.round(value * 1000 / scale[axis]), 0, 1000)) as Box };
  });
}
