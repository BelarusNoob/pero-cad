import sharp from 'sharp';
import type { FastImageSize } from './fast-perception.js';

export type FrontBox = { left: number; right: number; top: number; bottom: number };

const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

export async function readFrontalPhotoRaster(bytes: Buffer, size: FastImageSize) {
  const { data, info } = await sharp(bytes, { limitInputPixels: 40_000_000 }).rotate()
    .resize({ width: 1600, height: 1600, withoutEnlargement: true, fit: 'inside' })
    .greyscale().removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const sx = info.width / size.width, sy = info.height / size.height;
  const luma = (x: number, y: number) => data[Math.min(info.height - 1, Math.max(0, Math.round(y * sy))) * info.width +
    Math.min(info.width - 1, Math.max(0, Math.round(x * sx)))];

  function scores(axis: 'x' | 'y', from: number, to: number, lines: (readonly [number, number])[]) {
    const step = axis === 'x' ? 1 / sx : 1 / sy;
    const samples = lines.map(([a, b]) => Array.from({ length: 29 }, (_, i) => a + (i + .5) * (b - a) / 29));
    const result: { at: number; score: number }[] = [];
    for (let at = Math.ceil(from / step) * step; at <= to; at += step) {
      const scores = samples.map(line => {
        const d = 1.8 * step;
        const strength = line.map(p => axis === 'x' ? Math.abs(luma(at - d, p) - luma(at + d, p)) :
          Math.abs(luma(p, at - d) - luma(p, at + d)));
        const coverage = strength.filter(value => value >= 6).length / line.length;
        return mean(strength) * coverage ** 2;
      });
      result.push({ at, score: Math.min(...scores) });
    }
    return result;
  }

  const strongest = (values: ReturnType<typeof scores>) => values.reduce((best, item) => item.score > best.score ? item : best,
    { at: 0, score: 0 });

  function measureFronts(boxes: FrontBox[]): FrontBox[] | undefined {
    const h = mean(boxes.map(box => box.bottom - box.top));
    const sourceTop = mean(boxes.map(box => box.top)), sourceBottom = mean(boxes.map(box => box.bottom));
    const xLines = boxes.map(box => [box.left + .09 * (box.right - box.left), box.right - .09 * (box.right - box.left)] as const);
    const margin = Math.min(46, Math.max(5, h * .067));
    const upper = strongest(scores('y', sourceTop - margin * .55, sourceTop + margin * .55, xLines));
    const lower = scores('y', sourceBottom - margin * .7, sourceBottom + margin, xLines);
    const peak = strongest(lower);
    // Near the floor, a second continuous edge below the facade is the bottom of a visible plinth.
    const bottom = strongest(lower.filter(item => item.at > peak.at + Math.max(6, h * .014) && item.score >= peak.score * .28));
    if (upper.score < 5 || peak.score < 6) return;
    const top = upper.at, floor = bottom.score >= 8 ? bottom.at : peak.at;
    if (floor - top < h * .89 || floor - top > h * 1.1) return;
    const horizontal = boxes.map(box => {
      const offset = Math.max(5, Math.min(21, (box.right - box.left) * .044));
      const lines = [[top + (floor - top) * .06, floor - (floor - top) * .04]] as const;
      const left = strongest(scores('x', box.left - offset, box.left + offset, [...lines]));
      const right = strongest(scores('x', box.right - offset, box.right + offset, [...lines]));
      return { left: left.score >= 5 ? left.at : box.left, right: right.score >= 5 ? right.at : box.right, top, bottom: floor };
    });
    if (horizontal.every((box, i) => box.right > box.left && (i === 0 || box.left > horizontal[i - 1].right))) return horizontal;
  }

  function slatPeriod(box: FrontBox): number | undefined {
    // A vertical register repeats across several horizontal scans through the unobstructed head of the lining.
    const width = box.right - box.left, x0 = Math.ceil(box.left + .045 * width), x1 = Math.floor(box.right - .045 * width);
    if (x1 - x0 < 55) return;
    const band = box.bottom - box.top;
    const profile = Array.from({ length: x1 - x0 }, (_, i) => mean([.08, .11, .14].map(f => luma(x0 + i, box.top + f * band))));
    const highPass = profile.slice(3, -3).map((value, i) => value - (profile[i] + profile[i + 6]) / 2);
    const energy = mean(highPass.map(value => value ** 2));
    if (energy < 25) return;
    const matches = Array.from({ length: Math.min(35, Math.floor(highPass.length / 4)) - 5 }, (_, i) => {
      const lag = i + 5, slice = highPass.slice(lag);
      return { lag, confidence: mean(slice.map((value, j) => value * highPass[j])) / energy };
    });
    const best = Math.max(...matches.map(match => match.confidence));
    return matches.find((match, i) => match.confidence >= Math.max(.54, best * .87) &&
      match.confidence >= (matches[i - 1]?.confidence ?? 0) && match.confidence >= (matches[i + 1]?.confidence ?? 0))?.lag;
  }

  return { measureFronts, slatPeriod };
}
