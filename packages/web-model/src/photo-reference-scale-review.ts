import type { FastImageSize } from './fast-perception.js';
import type { ProviderMessage } from './go.js';
import type { DimensionGroup } from './dimension-review-types.js';
import { isProviderError } from './model-limit.js';
import type { StepContext } from './model-steps.js';
import { cropPhotoScale, type ScaleCrop } from './photo-dimension-crop.js';
import { readPhotoDimensions, type PhotoDimensionPerception, type PhotoScaleAnchor } from './photo-dimension-perception.js';
import { refineNamedPhotoSpans } from './photo-anchor-outline.js';
import type { WebTurnInput } from './planner.js';
import { parseProviderJson } from './provider-json.js';
import { samePhotoReference } from './photo-review-calibration.js';
import { imageContent } from './reference-context.js';
import { mentionsPhotoReference, namedReferenceDimensions, quotedLengthMm, requestsReferenceScale } from './reference-measurements.js';

type CabinetPhoto = Extract<PhotoDimensionPerception, { kind: 'cabinet' }>;
type Axis = NonNullable<PhotoScaleAnchor['span']>['axis'];
const planarAxes = ['width', 'height'] as const;

export function namedPhotoReference(anchor: PhotoScaleAnchor) {
  return anchor.label || (anchor.kind === 'door' ? 'дверь' : anchor.kind === 'panel' ? 'панель' : undefined);
}

export function requestedPhotoReference(anchor: PhotoScaleAnchor, text: string) {
  const name = namedPhotoReference(anchor), span = anchor.span;
  if (!name) return false;
  if (Object.keys(namedReferenceDimensions(text, name)).length) return true;
  if (!requestsReferenceScale(text) || !mentionsPhotoReference(text, name)) return false;
  if (span?.valueMm && quotedLengthMm(text, span.quote, span.valueMm)) return true;
  const withoutImageNumbers = text.replace(/(?:на\s+)?(?:фото|сним\p{L}*|кадр\p{L}*|изображени\p{L}*)\s*№?\s*\d+/giu, '');
  return !/\d/u.test(withoutImageNumbers);
}

function verifiedReferenceAxes(anchor: PhotoScaleAnchor, text: string, photo: PhotoDimensionPerception): Axis[] {
  const name = namedPhotoReference(anchor), span = anchor.span;
  const views = [photo.overview, photo.detail].filter(view => view?.image === anchor.image);
  const frontal = views.some(view => view?.pose === 'front');
  const nearby = anchor.relation === 'on-product' || anchor.relation === 'adjacent';
  if (!name || !views.length || anchor.relation === 'unrelated' || anchor.plane !== 'coplanar' && !nearby) return [];
  const stated = namedReferenceDimensions(text, name);
  if (!span) return anchor.quad && (anchor.plane === 'coplanar' || frontal) ? planarAxes.filter(axis => stated[axis]) : [];
  if (span.projection !== 'front-parallel' && anchor.plane !== 'coplanar') return [];
  const explicit = span.axis === 'width' || span.axis === 'height' || span.axis === 'depth' ? stated[span.axis] : undefined;
  const quoted = span.valueMm !== undefined && quotedLengthMm(text, span.quote, span.valueMm);
  if (explicit !== undefined && span.source === 'typical') return [];
  if (span.valueMm !== undefined && explicit !== undefined && Math.abs(span.valueMm - explicit) > .1) return [];
  if (!explicit && !quoted && (Object.keys(stated).length || span.source !== 'typical')) return [];
  if (Math.hypot(span.to[0] - span.from[0], span.to[1] - span.from[1]) < 2) return [];
  if (explicit && anchor.quad && (span.axis === 'width' || span.axis === 'height')) {
    const axis = span.axis === 'height' ? 1 : 0;
    const edges = anchor.quad.map(point => point[axis]);
    const low = Math.min(...edges), high = Math.max(...edges), range = high - low;
    const [start, end] = [span.from[axis], span.to[axis]].sort((a, b) => a - b);
    // An overall dimension requires the whole visible object along that axis.
    if (range < 2 || Math.abs(start - low) > range * .18 || Math.abs(end - high) > range * .18) return [];
  }
  return [span.axis];
}

/** A named measurement must feed a product dimension through the actual solved dependency chain. */
export function usedRequestedPhotoScale(groups: readonly DimensionGroup[], photo: PhotoDimensionPerception, text: string) {
  const requested = (photo.anchors ?? []).filter(anchor => requestedPhotoReference(anchor, text));
  const measurements = new Map<string, number[]>();
  for (const anchor of requested) {
    const named = namedReferenceDimensions(text, namedPhotoReference(anchor)!);
    const aliases = requested.filter(alias => alias.image === anchor.image && alias.relation !== 'unrelated' && samePhotoReference(anchor, alias));
    for (const axis of verifiedReferenceAxes(anchor, text, photo)) {
      const signed = axis === 'width' || axis === 'height' || axis === 'depth' ? named[axis] : undefined;
      const value = signed ?? (anchor.span?.axis === axis ? anchor.span.valueMm : undefined);
      if (value === undefined) continue;
      for (const alias of aliases) {
        const id = alias.kind === 'door' && (axis === 'width' || axis === 'height') ?
          axis === 'height' ? 'anchorDoorHeight' : 'anchorDoorWidth' : `anchor-${alias.id}-${axis}`;
        measurements.set(id, [...(measurements.get(id) ?? []), value]);
      }
    }
  }
  const references = new Set(groups.filter(group => group.id === 'scale-reference').flatMap(group => group.dimensions)
    .filter(row => measurements.get(row.id)?.some(value => Math.abs(row.valueMm - value) <= .1)).map(row => row.id));
  const all = new Map(groups.flatMap(group => group.dimensions.map(row => [row.id, row] as const)));
  return groups.find(group => group.id === 'product')?.dimensions.some(product => {
    const visited = new Set<string>();
    let current = product;
    while (current.scale && current.source === 'estimated' && !visited.has(current.id)) {
      visited.add(current.id);
      const parent = all.get(current.scale.anchorId);
      if (!parent || !Number.isFinite(current.scale.factor) || current.scale.factor <= 0 ||
          Math.abs(current.valueMm - parent.valueMm * current.scale.factor) > .51) break;
      if (references.has(parent.id)) return true;
      current = parent;
    }
    return false;
  }) ?? false;
}

function pointsOf(anchor: PhotoScaleAnchor) {
  return [...(anchor.quad ?? []), ...(anchor.span ? [anchor.span.from, anchor.span.to] : [])];
}

function matchesLocatedObject(anchor: PhotoScaleAnchor, located: PhotoScaleAnchor) {
  const measured = pointsOf(anchor), old = pointsOf(located);
  return [0, 1].every(axis => {
    const edge = (points: ReturnType<typeof pointsOf>) => points.map(point => point[axis]);
    const low = Math.min(...edge(old)), high = Math.max(...edge(old)), length = high - low;
    const left = Math.min(...edge(measured)), right = Math.max(...edge(measured));
    return length >= 2 && right >= left && (left + right) / 2 >= low - length * .12 && (left + right) / 2 <= high + length * .12 &&
      (right - left >= length * .55 || !anchor.quad &&
        axis !== (anchor.span?.axis === 'height' ? 1 : 0));
  });
}

async function registerCropReference(input: WebTurnInput, prior: CabinetPhoto, size: FastImageSize, crop: ScaleCrop,
  located: PhotoScaleAnchor, read: PhotoScaleAnchor[]) {
  const sent = read.map(anchor => crop.restore(anchor));
  const width = crop.boundsPx[2] - crop.boundsPx[0], height = crop.boundsPx[3] - crop.boundsPx[1];
  const fits = (point: [number, number]) => point[0] >= 0 && point[0] < width && point[1] >= 0 && point[1] < height;
  const native = width === crop.size.width && height === crop.size.height ? [] :
    read.filter(anchor => pointsOf(anchor).every(fits)).map(anchor => crop.restore(anchor, 'native'));
  const sentAnchors = sent.filter(anchor => matchesLocatedObject(anchor, located));
  const nativeAnchors = native.filter(anchor => matchesLocatedObject(anchor, located));
  const sameReference = (anchors: PhotoScaleAnchor[]) => anchors.length === 1 ? [{ ...anchors[0], id: located.id }] : anchors;
  if (!nativeAnchors.length) return sameReference(sentAnchors);
  // Upsampling can leave the provider in the original crop's pixel frame.
  // Use the original raster to prove which mapping reaches the object's boundaries.
  const verify = async (anchors: PhotoScaleAnchor[]) => {
    const measured = await refineNamedPhotoSpans(input, { ...prior, anchors }, [size]);
    return (measured.anchors ?? []).filter((anchor, i) => anchor !== anchors[i] && matchesLocatedObject(anchor, located));
  };
  const [sentVerified, nativeVerified] = await Promise.all([verify(sentAnchors), verify(nativeAnchors)]);
  if (!!sentVerified.length === !!nativeVerified.length) return [];
  return sameReference(sentVerified.length ? sentVerified : nativeVerified);
}

function expandReferenceSpans(values: readonly unknown[]) {
  return values.flatMap(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const anchor = value as Record<string, unknown>;
    const spans = Array.isArray(anchor.span) ? anchor.span :
      anchor.span === undefined && Array.isArray(anchor.spans) ? anchor.spans : undefined;
    return spans ? spans.flatMap(span => span && typeof span === 'object' && !Array.isArray(span) ? [{ ...anchor, span }] : []) : [anchor];
  });
}

type OutlineAxis = 'width' | 'height';
type OutlineRequest = { axes: OutlineAxis[]; quote?: string };

function describedExtent(row: Record<string, unknown>, text: string): OutlineRequest | undefined {
  if (typeof row.label !== 'string' || !mentionsPhotoReference(text, row.label) || !Array.isArray(row.quad) ||
    row.occluded === true || row.fullyVisible === false || row.framing === 'partial' || row.framing === 'clipped' ||
    row.plane !== 'parallel-offset' && row.plane !== 'coplanar' || row.relation !== 'on-product' && row.relation !== 'adjacent') return;
  const named = namedReferenceDimensions(text, row.label);
  const axes = planarAxes.filter(axis => named[axis] !== undefined);
  if (!axes.length) return;
  if (row.span === undefined) return { axes };
  if (!row.span || typeof row.span !== 'object') return;
  const value = row.span as Record<string, unknown>, axis = value.axis;
  const mm = typeof value.valueMm === 'number' ? value.valueMm :
    typeof value.valueMm === 'string' && /^\d+(?:[.,]\d+)?$/u.test(value.valueMm.trim()) ? Number(value.valueMm.replace(',','.')) : undefined;
  const description = (endpoint: unknown) => endpoint === undefined || typeof endpoint === 'string' && /\p{L}/u.test(endpoint);
  if ((axis !== 'height' && axis !== 'width') || !named[axis] || value.projection !== 'front-parallel' || value.source !== 'user' ||
    !description(value.from) || !description(value.to) ||
    value.valueMm !== undefined && (mm === undefined || !Number.isFinite(mm) || Math.abs(mm - named[axis]!) > .1)) return;
  const quote = typeof value.quote === 'string' ? value.quote : undefined;
  // The second named dimension can inherit its unit from the first in the same user clause.
  // Keep that parsed value; attach a short quote only if it proves the value on its own.
  return { axes: [axis], quote: quote && quotedLengthMm(text, quote, named[axis]!) ? quote : undefined };
}

function fullExtentSeed(anchor: PhotoScaleAnchor, axis: OutlineAxis, valueMm: number, quote?: string): PhotoScaleAnchor {
  const coord = axis === 'height' ? 1 : 0, points = anchor.quad!;
  const along = points.map(point => point[coord]), across = points.map(point => point[1-coord]);
  const centre = (Math.min(...across) + Math.max(...across)) / 2;
  const point = (position: number): [number, number] => coord ? [centre, position] : [position, centre];
  return { ...anchor, id: anchor.id + '-' + axis, span: { axis, source: 'user', valueMm, quote, projection: 'front-parallel',
    from: point(Math.min(...along)), to: point(Math.max(...along)) } };
}

/** The product geometry is already registered. Observe only the new reference on that same photo. */
export async function readPhotoScaleReference(input: WebTurnInput, prior: CabinetPhoto, size: FastImageSize, ctx: StepContext) {
  const original = input.images[0];
  if (input.images.length !== 1 || prior.overview.image !== 1 || !original) return [];
  const known = prior.anchors?.filter(anchor => anchor.image === 1 && anchor.quad && requestedPhotoReference(anchor, input.text)) ?? [];
  const crop = known.length === 1 ? await cropPhotoScale(input, known[0], size, { keepPlacement: false }) : undefined;
  const canvas = crop?.size ?? size;
  const parse = (message: ProviderMessage) => {
    const value: unknown = parseProviderJson(message.content);
    if (!value || typeof value !== 'object' || !('anchors' in value) || !Array.isArray(value.anchors))
      throw Error('Expected observed reference anchors.');
    const requests = new Map<string, OutlineRequest>();
    const inputs = expandReferenceSpans(value.anchors).map((row, index) => {
      const extent = describedExtent(row, input.text);
      if (!extent) return row;
      const id = 'extent-seed-' + (index + 1);
      requests.set(id, extent);
      return { ...row, id, span: undefined };
    });
    const anchors = readPhotoDimensions({ role: 'assistant', content: JSON.stringify({ kind: 'other', subject: prior.subject,
      sources: prior.sources, anchors: inputs }) }, [canvas], 'json').anchors ?? [];
    const seeds = anchors.flatMap(anchor => {
      const extent = requests.get(anchor.id);
      if (!extent || !anchor.label || !anchor.quad || prior.overview.pose !== 'front') return [];
      const [a,b,c,d] = anchor.quad, xs = anchor.quad.map(point => point[0]), ys = anchor.quad.map(point => point[1]);
      const w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys);
      // A tilted local frame needs measured endpoints; its axis-aligned silhouette encloses a different segment.
      if (Math.max(Math.abs(a[0]-d[0]),Math.abs(b[0]-c[0])) > w*.12 ||
        Math.max(Math.abs(a[1]-b[1]),Math.abs(d[1]-c[1])) > h*.12) return [];
      const dims = namedReferenceDimensions(input.text, anchor.label);
      return extent.axes.flatMap(axis => dims[axis] ? [fullExtentSeed(anchor, axis, dims[axis]!, extent.quote)] : []);
    });
    return { numeric: anchors.filter(anchor => !requests.has(anchor.id)), seeds };
  };
  ctx.report?.({ stage: 'reference', title: 'Уточняю указанный ориентир масштаба на фото' });
  let answer: ProviderMessage;
  try {
    answer = await ctx.call({ session: ctx.session, deadline: ctx.deadline, retryConnection: false, tools: [], jsonObject: true,
      outputValidator: { operation: 'furniture_locate_photo_scale_reference', validate: message => !!parse(message) },
      messages: [{ role: 'system', content: 'Найди только предмет, названный как ориентир масштаба. Геометрия изделия уже известна. ' +
        'Верни один JSON {anchors:[{label,image,quad,plane,relation,basis,span}]}. Назови ориентир словами заказчика. image=1; quad — четыре угла целого предмета в пикселях фото. ' +
        'plane: coplanar|parallel-offset|different|unknown; relation: on-product|adjacent|unrelated. ' +
        'span:{axis,from:[x,y],to:[x,y],projection,source,valueMm,quote}; from и to — численные точки в пикселях. axis: width|height|length|diameter|depth|thickness, ' +
        'projection: front-parallel|foreshortened|uncertain. Размер в мм укажи только если он дан, с source="user" и буквальной цитатой. ' +
        'Для остальных размеров дай лишь видимые концы отрезка. Если предмет или концы неразличимы, верни {"anchors":[]}.' },
        { role: 'user', content: [{ type: 'text', text: input.text + '\nФото: ' + canvas.width + ' × ' + canvas.height +
          ' px. Передний контур изделия в оригинале: ' + JSON.stringify(prior.overview.quad) + '.' + (crop ?
            ' Данный фрагмент исходного фото: ' + JSON.stringify(crop.boundsPx) + '. Укажи концы в пикселях фрагмента.' : '') },
          imageContent(crop?.image ?? original)] }],
    }, 'reference', 'split');
  } catch (error) {
    if (isProviderError(error) && ['MODEL_INVALID', 'PROVIDER_CONTEXT_LIMIT', 'PROVIDER_OUTPUT_LIMIT', 'PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE'].includes(error.code)) return [];
    throw error;
  }
  const packet = parse(answer);
  const read = packet.numeric.filter(anchor => {
    if (!crop || !anchor.span || (anchor.span.axis !== 'height' && anchor.span.axis !== 'width')) return true;
    const axis = anchor.span.axis === 'height' ? 1 : 0, limit = axis ? canvas.height : canvas.width;
    return [anchor.span.from, anchor.span.to].every(point => point[axis] > 3 && point[axis] < limit - 3);
  }).filter(anchor => {
    const { label, span } = anchor;
    if (!label || !span || !mentionsPhotoReference(input.text, label) || anchor.relation === 'unrelated') return false;
    const dimensions = namedReferenceDimensions(input.text, label);
    const named = span.axis === 'width' || span.axis === 'height' || span.axis === 'depth' ? dimensions[span.axis] : undefined;
    return named !== undefined || !!span.valueMm && span.source === 'user' && quotedLengthMm(input.text, span.quote, span.valueMm);
  });
  const register = (anchors: PhotoScaleAnchor[]) => crop ? registerCropReference(input, prior, size, crop, known[0], anchors) : Promise.resolve(anchors);
  const result = await register(read);
  if (!packet.seeds.length) return result;
  // Bounding corners and endpoint descriptions are only segmentation hints.
  // A requested physical size may use them after two source masks independently locate the same extent.
  const seeds = await register(packet.seeds);
  const measured = await refineNamedPhotoSpans(input, { ...prior, anchors: seeds }, [size], { includeCoplanar: true });
  for (const [i, anchor] of (measured.anchors ?? []).entries()) {
    if (anchor === seeds[i] || !anchor.span || !verifiedReferenceAxes(anchor, input.text, prior).includes(anchor.span.axis) ||
      result.some(existing => existing.span?.axis === anchor.span!.axis && samePhotoReference(existing, anchor))) continue;
    result.push(anchor);
  }
  return result;
}
