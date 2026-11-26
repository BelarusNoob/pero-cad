import sharp from 'sharp';
import type { FastImageSize } from './fast-perception.js';
import type { PhotoDimensionPerception, PhotoScaleAnchor } from './photo-dimension-perception.js';
import { photographicSeatEdges } from './photo-raster-edges.js';
import type { WebTurnInput } from './planner.js';

type Cabinet = Extract<PhotoDimensionPerception, { kind: 'cabinet' }>;
type Body = NonNullable<Cabinet['cabinet']>;
type Accessory = NonNullable<Body['accessories']>[number];
type Box = Accessory['bbox'];
const width = (box: Box) => box[2] - box[0];
const height = (box: Box) => box[3] - box[1];
const xOverlap = (a: Box, b: Box) => Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
const yOverlap = (a: Box, b: Box) => Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
const enclosure = (points: readonly [number, number][]): Box => [
  Math.min(...points.map(point => point[0])), Math.min(...points.map(point => point[1])),
  Math.max(...points.map(point => point[0])), Math.max(...points.map(point => point[1])),
];
const saddle = /(?:^|[^\p{L}])(?:сидень\p{L}*|сидушк\p{L}*|подушк\p{L}*\s+(?:для\s+)?(?:сидень|скамь)|seat|seat cushion|bench cushion)(?!\p{L})/iu;
const separate = /(?:отдельн|соседн|посторонн)\p{L}*\s+(?:тумб|скам|лавк|диван|подушк|сидень)|(?:отдельно|рядом)\s+(?:с|от)\s+(?:шкаф|корпус|издели)|(?:separate|adjacent|unrelated)\s+(?:seat|cushion|bench)/iu;
const lining = /задн\p{L}*\s+(?:панел|стенк|облицов)|(?:панел|стенк|облицов)\p{L}*[^.!?]{0,36}крюч|(?:back panel|hook panel|niche lining)/iu;
export const excludesObservedSeat = (brief:string) =>
  /(?:^|[^\p{L}])(?:без|убер\p{L}*|удал\p{L}*|не\s+добавля\p{L}*)\s+(?:мягк\p{L}*\s+|тканев\p{L}*\s+)?(?:сидень|сидушк|подушк)|\b(?:without|remove|omit)\s+(?:the\s+)?(?:seat|cushion)\b/iu.test(brief);

/** A bench cushion sits below an opening and is supported by the next part down. */
export function ownsSeatBelowOpening(cabinet: Cabinet, seat: Box, matchOpenBase=false) {
  const body = enclosure(cabinet.overview.quad), h = height(body), w = width(body);
  const slack = Math.max(6, h * .045), depth = height(seat);
  if (depth < h * .013 || depth > h * .13 || width(seat) < Math.max(26, w * .13) || width(seat) > w * .71 ||
      seat[1] < body[1] + h * .51 || seat[3] > body[3] - h * .023 || xOverlap(seat, body) < width(seat) * .94) return false;
  const faces = cabinet.cabinet?.faces ?? [];
  if (faces.some(face => (face.kind === 'door' || face.kind === 'mirror' || face.kind === 'flap') &&
      xOverlap(seat, face.bbox) > width(seat) * .23 && yOverlap(seat, face.bbox) > depth * .37)) return false;
  const bayAbove = faces.some(face => face.kind === 'open' && xOverlap(seat, face.bbox) >= width(seat) * .70 &&
    face.bbox[1] < seat[1] - depth && face.bbox[3] >= seat[1] - slack);
  const baseBelow = faces.some(face => (face.kind === 'drawer' || face.kind === 'fixed') &&
    xOverlap(seat, face.bbox) >= Math.max(width(seat) * .73, width(face.bbox) * .61) &&
    face.bbox[1] >= seat[1] - slack && face.bbox[1] <= seat[3] + slack && face.bbox[3] >= seat[3] + h * .022);
  const openBase = matchOpenBase && faces.some(face=>face.kind==='open' &&
    xOverlap(seat,face.bbox)>=width(seat)*.84 && yOverlap(seat,face.bbox)>=depth*.70 &&
    Math.abs(face.bbox[3]-seat[3])<=slack);
  return bayAbove && (baseBelow || openBase);
}

function anchorBox(anchor: PhotoScaleAnchor, body: Box): Box | undefined {
  if (anchor.quad) return enclosure(anchor.quad);
  const span = anchor.span;
  if (!span || !['width', 'length'].includes(span.axis) || span.projection !== 'front-parallel') return;
  const [left, right] = [span.from[0], span.to[0]].sort((a, b) => a - b);
  if (Math.abs(span.from[1] - span.to[1]) > (right - left) * .09) return;
  // A horizontal span supplies the lane. Both actual fabric boundaries still have to be read.
  const middle = (span.from[1] + span.to[1]) / 2, padding = height(body) * .033;
  return [left, middle - padding, right, middle + padding];
}

function panelBehindSeat(cabinet: Cabinet, seat: Box) {
  const parts = cabinet.cabinet?.accessories ?? [];
  if (parts.some(part => (part.kind === 'panel' || part.kind === 'slats') && xOverlap(part.bbox, seat) >= width(seat) * .65))
    return;
  const own = cabinet.anchors?.flatMap(anchor => {
    if (anchor.image !== cabinet.overview.image || anchor.relation !== 'on-product' || anchor.kind !== 'panel' || !anchor.quad ||
        anchor.plane === 'different' || !lining.test([anchor.label, anchor.basis].join(' ')) ||
        separate.test([anchor.label, anchor.basis].join(' '))) return [];
    const box = enclosure(anchor.quad);
    if (height(box) < height(enclosure(cabinet.overview.quad)) * .16 || box[3] > seat[1] ||
        xOverlap(box, seat) < .78 * Math.min(width(box), width(seat))) return [];
    const open = cabinet.cabinet?.faces.some(face => face.kind === 'open' && xOverlap(box, face.bbox) >= width(box) * .84 &&
      yOverlap(box, face.bbox) >= height(box) * .82);
    const supported = parts.some(part => part.kind === 'hooks' && xOverlap(box, part.bbox) >= width(part.bbox) * .79 &&
      yOverlap(box, part.bbox) >= height(part.bbox) * .8);
    return open && supported ? [{ box, basis: anchor.basis }] : [];
  }) ?? [];
  return own.length === 1 ? own[0] : undefined;
}

/** Reconcile a locally visible seat read as an anchor, without using an anchor as a physical size. */
export async function recoverCabinetAccessories(observation: PhotoDimensionPerception,
  images: readonly WebTurnInput['images'][number][], sizes: readonly FastImageSize[], brief=''): Promise<PhotoDimensionPerception> {
  if (observation.kind !== 'cabinet' || !observation.cabinet || excludesObservedSeat(brief) ||
      observation.cabinet.accessories?.some(part => part.kind === 'seat') ||
      !observation.sources.some(source => source.image === observation.overview.image && source.role === 'appearance')) return observation;
  const { overview } = observation, body = enclosure(overview.quad), original = images[overview.image - 1], size = sizes[overview.image - 1];
  if (!original?.data || !size || overview.framing === 'partial' || overview.pose === 'uncertain') return observation;
  const candidates = observation.anchors?.flatMap(anchor => {
    const evidence = [anchor.label, anchor.basis].join(' ');
    if (anchor.image !== overview.image || anchor.relation !== 'on-product' || !['coplanar', 'parallel-offset'].includes(anchor.plane) ||
        !saddle.test(evidence) || separate.test(evidence)) return [];
    const box = anchorBox(anchor, body);
    return box && ownsSeatBelowOpening(observation, box) ? [box] : [];
  }) ?? [];
  if (!candidates.length) return observation;
  const sampled = await sharp(Buffer.from(original.data, 'base64'), { limitInputPixels: 40_000_000 }).rotate()
    .resize({ width: 1500, height: 1300, fit: 'inside', withoutEnlargement: true }).removeAlpha().toColourspace('srgb')
    .raw().toBuffer({ resolveWithObject: true }).catch(() => undefined);
  if (!sampled) return observation;
  const { data, info } = sampled;
  const scaleX = info.width / size.width, scaleY = info.height / size.height;
  const raster = { data, width: info.width, height: info.height };
  const matched = candidates.flatMap(box => {
    const hint: Box = [box[0] * scaleX, box[1] * scaleY, box[2] * scaleX, box[3] * scaleY];
    const margins = width(hint) * .14;
    const edges = photographicSeatEdges(raster, hint, Math.max(0, hint[0] + margins),
      Math.min(raster.width - 1, hint[2] - margins), height(body) * scaleY);
    if (!edges) return [];
    const seat: Box = [box[0], Math.round(edges[0] / scaleY), box[2], Math.round(edges[1] / scaleY)];
    return ownsSeatBelowOpening(observation, seat) ? [seat] : [];
  });
  const [seat] = matched;
  if (!seat || matched.some(box => xOverlap(seat, box) < .85 * Math.max(width(seat), width(box)) ||
      yOverlap(seat, box) < .8 * Math.max(height(seat), height(box)))) return observation;
  const accessories = [...(observation.cabinet.accessories ?? [])];
  const next = (name: string) => {
    let id = name;
    for (let i = 2; accessories.some(part => part.id === id); i++) id = name + '-' + i;
    return id;
  };
  accessories.push({ id: next('observed-seat'), kind: 'seat', bbox: seat,
    basis: 'Две границы мягкого сиденья подтверждены в кадре над опорой открытого отсека.' });
  const backing = panelBehindSeat(observation, seat);
  if (backing) accessories.push({ id: next('observed-lining'), kind: 'panel', bbox: backing.box, basis: backing.basis });
  return { ...observation, cabinet: { ...observation.cabinet, accessories } };
}
