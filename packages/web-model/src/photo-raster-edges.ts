export type PhotoRaster = { data: Buffer; width: number; height: number };
type Box = readonly [number, number, number, number];
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** Evidence for a real, straight boundary and the fraction of the span supporting it. */
export function photoSeam(image: PhotoRaster, axis: 0 | 1, pos: number, from: number, to: number) {
  const limit = axis === 0 ? image.width : image.height, cross = axis === 0 ? image.height : image.width;
  if (pos < 3 || pos + 3 >= limit) return { strength: 0, coverage: 0 };
  from = clamp(Math.round(from), 0, cross - 1);
  to = clamp(Math.round(to), from + 1, cross);
  let sum = 0, supported = 0, count = 0;
  for (let i = from; i < to; i += Math.max(1, Math.floor((to - from) / 180))) {
    const offset = (axis === 0 ? i * image.width + pos : pos * image.width + i) * 3;
    const step = axis === 0 ? 3 : 3 * image.width;
    let evidence = 0;
    for (let c = 0; c < 3; c++) {
      const before = (image.data[offset - 3 * step + c] + image.data[offset - 2 * step + c]) / 2;
      const after = (image.data[offset + 3 * step + c] + image.data[offset + 2 * step + c]) / 2;
      evidence += Math.max(Math.abs(before - after), ((before + after) / 2 - image.data[offset + c]) * 1.4) / 3;
    }
    sum += Math.min(70, evidence);
    if (evidence >= 7) supported++;
    count++;
  }
  return { strength: sum / count, coverage: supported / count };
}

/** Locate both ends of the same fabric band against the surrounding wood. */
export function photographicSeatEdges(image: PhotoRaster, hint: Box, from: number, to: number, height: number) {
  const getChroma = (at: number) => {
    const values: number[] = [];
    for (let x = Math.round(from); x <= Math.round(to); x += Math.max(1, Math.floor((to - from) / 37))) {
      let r = 0, g = 0, b = 0;
      for (let y = at - 2; y <= at + 2; y++) {
        const i = (y * image.width + x) * 3;
        r += image.data[i]; g += image.data[i + 1]; b += image.data[i + 2];
      }
      values.push((r - b) / Math.max(1, r + g + b));
    }
    return values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
  };
  const marks: { y: number; change: number; strength: number }[] = [];
  for (let y = Math.max(8, Math.ceil(hint[1] - height * .035)); y <= Math.min(image.height - 9, hint[3] + height * .066); y++) {
    const edge = photoSeam(image, 1, y, from, to);
    if (edge.coverage < .61 || edge.strength < 12) continue;
    const change = getChroma(y + 6) - getChroma(y - 6);
    if (Math.abs(change) >= .034) marks.push({ y, change, strength: Math.min(60, edge.strength) * edge.coverage });
  }
  let found: [number, number] | undefined, best = 0;
  for (const top of marks) for (const bottom of marks) {
    const thickness = bottom.y - top.y;
    if (top.change >= 0 || bottom.change <= 0 || thickness < height * .016 || thickness > height * .11 ||
        Math.min(bottom.y, hint[3]) - Math.max(top.y, hint[1]) < (hint[3] - hint[1]) * .22) continue;
    const score = (top.strength + bottom.strength) * Math.min(1, (bottom.change - top.change) / .16) /
      (1 + Math.abs(top.y - hint[1]) / (height * .10));
    if (score > best) { found = [top.y, bottom.y]; best = score; }
  }
  return found;
}
