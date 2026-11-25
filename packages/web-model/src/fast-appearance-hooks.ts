import type { FastPerception } from './fast-perception.js';

type Pixels = { data: Buffer; width: number; height: number };
type Box = [number, number, number, number];
type Mark = { x: number; y: number; score: number };
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

/** Localize the hooks of an already counted group. Leave unclear projections unchanged. */
export function refinePhotographicHookRows(layout: FastPerception, image: Pixels) {
  const used = new Set([...layout.blocks, ...layout.accessories].map(item => item.id));
  layout.accessories = layout.accessories.flatMap(addon => {
    const count = addon.count ?? 0;
    if (addon.kind !== 'hooks' || count < 4 || count > 20 || layout.accessories.some(item => item.parentId === addon.id)) return [addon];
    const scale = [image.width, image.height, image.width, image.height];
    const [l, t, r, b] = addon.bbox.map((x, i) => Math.round(x * scale[i] / 1000));
    if (r - l < 45 || b - t < 44 || (r - l) * (b - t) > 180_000) return [addon];
    const side = clamp(Math.round((r - l) / 32), 4, 10), half = clamp(Math.round((b - t) * .071), 6, 20);
    const countY = 2 * half + 1;
    const intensity = (x: number, y: number) => {
      const at = 3 * (y * image.width + x);
      return .26 * image.data[at] + .58 * image.data[at + 1] + .16 * image.data[at + 2];
    };
    const candidates: Mark[] = [];
    const left = Math.max(side + 2, l), right = Math.min(image.width - side - 3, r);
    const top = Math.max(half, t - half), bottom = Math.min(image.height - half - 1, b + half);
    for (let x = left; x <= right; x++) {
      // Sliding statistic over a short upright highlight, measured against wood at both sides.
      const contrasts = Array.from({ length: bottom - top + 2 * half + 1 }, (_, i) => {
        const y = top - half + i;
        const center = (intensity(x - 1, y) + intensity(x, y) + intensity(x + 1, y)) / 3;
        let surround = 0;
        for (let dx = side; dx <= side + 2; dx++) surround += intensity(x - dx, y) + intensity(x + dx, y);
        return center - surround / 6;
      });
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
    const peaks: Mark[] = [];
    for (const mark of candidates.sort((a, b) => b.score - a.score)) {
      if (peaks.every(other => Math.abs(mark.x - other.x) > side * 2 || Math.abs(mark.y - other.y) > half * 2)) peaks.push(mark);
      if (peaks.length > count) break;
    }
    if (peaks.length < count || peaks[count] && peaks[count - 1].score < peaks[count].score * 1.22) return [addon];
    const rows: Mark[][] = [];
    for (const mark of peaks.slice(0, count).sort((a, b) => a.y - b.y)) {
      const row = rows.at(-1);
      if (row && mark.y - row[0].y <= half * 1.25) row.push(mark);
      else rows.push([mark]);
    }
    if (rows.length < 2 || rows.some(row => row.length < 2)) return [addon];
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
