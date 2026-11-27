import type { FastPerception } from './fast-perception.js';
import { photoSeam } from './photo-raster-edges.js';

type Face = FastPerception['blocks'][number]['faces'][number];
type Box = Face['bbox'];
type Raster = { data: Buffer; width: number; height: number };
type Color = [light: number, redGreen: number, greenBlue: number];
type Edge = { y: number; change: number; coverage: number };
type Stripe = { top: Edge; bottom: Edge; colors: Color[]; score: number };
type Reflection = { stripe: Stripe; boundaries: Edge[]; height: number };

const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
const boxInPixels = (box: Box, p: Raster): Box => box.map((n, i) => Math.round(n * (i % 2 ? p.height : p.width) / 1000)) as Box;

function readBands(p: Raster, box: Box) {
  const [left, top, right, bottom] = box;
  const width = right - left, height = bottom - top;
  if (left < 0 || top < 0 || right > p.width || bottom > p.height || width < 27 || height < 75) return;
  const sampleX = Array.from({ length: 13 }, (_, i) => Math.round(left + width * (.15 + .70 * i / 12)));
  const profile = Array.from({ length: height }, (_, row) => sampleX.map((x): Color => {
    const i = 3 * ((top + row) * p.width + x), r = p.data[i], g = p.data[i + 1], b = p.data[i + 2];
    return [.2126 * r + .7152 * g + .0722 * b, r - g, g - b];
  }));
  const light = profile.map(row => median(row.map(point => point[0])));
  const spread = [...light.slice(Math.round(height * .09), Math.round(height * .96))].sort((a, b) => a - b);
  const contrast = spread[Math.floor(spread.length * .9)] - spread[Math.floor(spread.length * .1)];
  const radius = Math.max(2, Math.min(4, Math.round(height * .006)));
  const edges: Edge[] = [];
  for (let y = Math.max(2 * radius, Math.round(height * .05)); y < height - 2 * radius; y++) {
    const differences = sampleX.map((_, x) => {
      let difference = 0;
      for (let offset = radius; offset <= 2 * radius; offset++)
        difference += profile[y + offset][x][0] - profile[y - offset][x][0];
      return difference / (radius + 1);
    });
    const change = median(differences), sign = Math.sign(change);
    const coverage = differences.filter(value => sign * value >= Math.max(3, Math.abs(change) * .43)).length / sampleX.length;
    if (Math.abs(change) >= 7 && coverage >= .69) edges.push({ y: top + y, change, coverage });
  }
  const peaks: Edge[] = [];
  for (const edge of edges.sort((a, b) => Math.abs(b.change) * b.coverage - Math.abs(a.change) * a.coverage)) {
    if (!peaks.some(other => Math.abs(other.y - edge.y) <= radius * 2)) peaks.push(edge);
  }
  const colorsAt = (from: number, to: number): Color => {
    const points = profile.slice(Math.max(0, from - top), to - top).flat();
    return [0, 1, 2].map(i => median(points.map(point => point[i]))) as Color;
  };
  const stripes = peaks.flatMap(edge => {
    if (edge.change < 7) return [];
    return peaks.flatMap(end => {
      const thickness = end.y - edge.y;
      if (end.change > -8 || thickness < 2 * radius + 1 || thickness > Math.min(56, height * .14)) return [];
      const mid = Math.round((edge.y + end.y) / 2);
      const colors = [colorsAt(edge.y - 2 * radius, edge.y - radius), colorsAt(mid - 1, mid + 2),
        colorsAt(end.y + radius, end.y + 2 * radius + 1)];
      if (colors[1][0] - Math.max(colors[0][0], colors[2][0]) < 6) return [];
      return [{ top: edge, bottom: end, colors, score: Math.min(edge.change, -end.change) * Math.min(edge.coverage, end.coverage) }];
    });
  }).sort((a, b) => b.score - a.score);
  return { stripes, peaks, contrast, height };
}

function relatedStripe(a: Stripe, b: Stripe) {
  const width = (stripe: Stripe) => stripe.bottom.y - stripe.top.y;
  const ratio = width(a) / width(b);
  const chroma = a.colors.reduce((sum, color, i) => sum + Math.abs(color[1] - b.colors[i][1]) + Math.abs(color[2] - b.colors[i][2]), 0) / 3;
  const slope = (s: Stripe) => s.top.change / -s.bottom.change;
  return ratio >= .52 && ratio <= 2.1 && chroma <= 12 && Math.abs(slope(a) - slope(b)) <= .46;
}

function readReflection(p: Raster, bounds: Box, reference: readonly Stripe[]): Reflection | undefined {
  const bands = readBands(p, bounds);
  if (!bands || bands.contrast < 26) return;
  const stripe = bands.stripes.find(candidate => reference.some(other => relatedStripe(candidate, other)));
  if (!stripe) return;
  const distance = 2 * (stripe.bottom.y - stripe.top.y);
  const boundaries = bands.peaks.filter(e => Math.abs(e.change) >= 13 &&
    (e.y < stripe.top.y - distance || e.y > stripe.bottom.y + distance));
  if (boundaries.length) return { stripe, boundaries, height: bands.height };
}

function sameReflection(a: Reflection, b: Reflection) {
  const tolerance = Math.max(3, Math.min(a.height, b.height) * .018);
  const sameEdge = (x: Edge, y: Edge) => Math.sign(x.change) === Math.sign(y.change) && Math.abs(x.y - y.y) <= tolerance;
  return sameEdge(a.stripe.top, b.stripe.top) && sameEdge(a.stripe.bottom, b.stripe.bottom) &&
    a.boundaries.some(edge => b.boundaries.some(other => sameEdge(edge, other)));
}

function reflectableLeaves(face: Face, p: Raster): Box[] {
  const box = boxInPixels(face.bbox, p), count = face.count ?? 1;
  if (count === 1) return [box];
  const step = (box[2] - box[0]) / count, height = box[3] - box[1];
  if (face.repeat !== 'x' || step < 30 || height < 75) return [];
  const seams = [box[0]];
  for (let i = 1; i < count; i++) {
    const expected = box[0] + step * i, reach = Math.max(2, Math.floor(step * .055));
    const observed = Array.from({ length: 2 * reach + 1 }, (_, j) => Math.round(expected) - reach + j).map(x => ({
      x, ...photoSeam(p, 0, x, box[1] + height * .12, box[3] - height * .12),
    })).filter(line => line.coverage >= .55 && line.strength >= 7).sort((a, b) => b.coverage * b.strength - a.coverage * a.strength)[0];
    if (!observed) return [];
    seams.push(observed.x);
  }
  seams.push(box[2]);
  return seams.slice(1).map((end, i) => [seams[i], box[1], end, box[3]]);
}

/** A finish correction needs an independent mirror and the same reflected scene in the signed number of leaves. */
export function recoverReflectedMirrorDoors(layout: FastPerception, original: FastPerception, raster: Raster,
  required: number, authored: ReadonlyMap<Face, string>) {
  const doors = original.blocks.flatMap(block => block.faces.filter(face => face.kind === 'door' || face.kind === 'mirror'));
  const independent = (b: Box) => {
    const area = (b[2] - b[0]) * (b[3] - b[1]);
    return area > 0 && doors.every(({ bbox }) => [0, 1].reduce((overlap, axis) => overlap *
      Math.max(0, Math.min(b[axis + 2], bbox[axis + 2]) - Math.max(b[axis], bbox[axis])), 1) < area * .24);
  };
  const parents = new Set(original.blocks.map(block => block.id));
  for (const item of original.accessories) if (parents.has(item.parentId) && ['panel', 'slats'].includes(item.kind)) parents.add(item.id);
  const references = original.accessories.filter(item => item.kind === 'mirror' && parents.has(item.parentId) && independent(item.bbox));
  const samples = references.flatMap(item => {
    const bands = readBands(raster, boxInPixels(item.bbox, raster));
    return bands && bands.contrast >= 14 ? bands.stripes.slice(0, 3) : [];
  });
  if (!samples.length) return;
  const candidates = layout.blocks.flatMap(block => block.faces.flatMap(face => {
    if (face.kind !== 'door' || face.surface && face.surface !== 'front' ||
        face.pull?.evidence === 'brief' && face.pull.kind === 'recessed' ||
        authored.has(face) && authored.get(face) !== 'front-mirror-silver-4') return [];
    const leaves = reflectableLeaves(face, raster);
    const observations = leaves.map(box => readReflection(raster, box, samples));
    return observations.length && observations.every((item): item is Reflection => item !== undefined) ? [{ face, observations }] : [];
  }));
  const observed = candidates.flatMap(item => item.observations);
  if (observed.length !== required || observed.some((item, i) => observed.slice(i + 1).some(other => !sameReflection(item, other)))) return;
  for (const { face } of candidates) {
    face.kind = 'mirror';
    if (face.pull?.kind === 'recessed') face.pull = { ...face.pull, kind: 'edge', milling: undefined,
      openEdge: undefined, form: undefined, throughNotch: undefined };
  }
}
