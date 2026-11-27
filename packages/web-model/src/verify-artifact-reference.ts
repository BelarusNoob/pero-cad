import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { explicitEnvelope } from './dimensions.js';
import { visiblePhotoWidthBasis, type DimensionReviewDraft, type DimensionValue } from './dimension-review-types.js';
import type { DrawingProfile } from './drawing-detail.js';
import { readVerticalStroke, type DrawingStroke } from './drawing-ink.js';
import type { CaseworkInput } from './fast-casework.js';
import { readVisibleCabinetFrame } from './photo-cabinet-frame.js';
import { requestedProductDimensions } from './reference-measurements.js';
import type { Scene, Vec2, WebSpec } from './spec.js';
import { verifyPhotoProjection, type FrozenPhotoReference } from './verify-photo-projection.js';

type Box = [number, number, number, number];
type Source = Pick<CaseworkInput, 'layout' | 'brief' | 'views'>;
type Images = ReadonlyMap<number, Buffer>;
type Drawing = NonNullable<Source['views']>[number] & { profile?: DrawingProfile };
type DrawingBinding = { view: Drawing; datum: {x:number;y:number}; blockId: string; partIds?: string[] };
export type ArtifactReferenceInput = {
  spec: WebSpec;
  scene: Scene;
  glb: Buffer;
  caseworkSource?: Source;
  images: Images;
  approvedDraft?: DimensionReviewDraft;
  reference?: { image: number; observation: FrozenPhotoReference };
  drawingsOnly?: boolean;
};

const fitSide = 384, checkSide = 768;
const sha = (buffer: Buffer) => createHash('sha256').update(buffer).digest('hex');
const span = (box: Box, axis: 0 | 1) => box[axis + 2] - box[axis];
const loop = ([l, t, r, b]: Box): Vec2[] => [[l, t], [r, t], [r, b], [l, b]];
function fitFront(
  image: Buffer, imageSize: FrozenPhotoReference['imageSize'], datum: { x: number; y: number; width: number; height: number },
  fit: Box, hold: Box, evidence: Vec2[][] = [loop(hold)],
): FrozenPhotoReference {
  const kx = span(fit, 0) / datum.width, ky = span(fit, 1) / datum.height;
  const [l, t, r, b] = hold;
  const held: Vec2[] = [[(l + r) / 2, t], [r, (t + b) / 2], [(l + r) / 2, b], [l, (t + b) / 2]];
  return {
    imageSha256: sha(image), imageSize, fitLongSide: fitSide, checkLongSide: checkSide,
    camera: [[kx, 0, 0, fit[0] - kx * datum.x], [0, -ky, 0, fit[3] + ky * datum.y], [0, 0, 0, 1]],
    fitLandmarkIds: ['top-left', 'top-right', 'bottom-left', 'bottom-right'],
    heldOut: held.map((imagePx, i) => ({ id: 'edge-' + i, imagePx })),
    contours: evidence,
  };
}

function groupDatum(spec: WebSpec, caseworkSource: Source) {
  if (caseworkSource.layout.blocks.length !== 1 || !spec.modules.length || spec.assemblies?.length ||
      spec.modules.some(module => module.yaw !== 0)) return;
  const anchor = caseworkSource.layout.blocks[0].dimensions;
  return { x: anchor?.xMm ?? Math.min(...spec.modules.map(module => module.x)),
    y: anchor?.yMm ?? Math.min(...spec.modules.map(module => module.y)) };
}

function drawingBindings(spec: WebSpec, source: Source, scene: Scene): DrawingBinding[] | undefined {
  const { views, layout } = source;
  if (!views?.length || views.length !== layout.blocks.length || spec.assemblies?.length) return;
  if (views.length === 1) {
    const datum = groupDatum(spec, source);
    return datum && [{ view: views[0], datum, blockId: layout.blocks[0].id }];
  }
  const drawingImages = new Set(layout.sources.filter(entry => entry.role === 'drawing').map(entry => entry.image));
  const used = new Set<Drawing>();
  const bindings: DrawingBinding[] = [];
  for (const block of layout.blocks) {
    const dimensions = block.dimensions;
    const linkedImage = dimensions?.sourceImage;
    const linkedDrawing = linkedImage !== undefined && drawingImages.has(linkedImage);
    if (!dimensions || !linkedDrawing && (!dimensions.widthMm || !dimensions.heightMm)) return;
    const matching = views.filter(view => view.image !== undefined && drawingImages.has(view.image) &&
      (!linkedDrawing || view.image === linkedImage) &&
      (dimensions.widthMm === undefined || Math.abs(dimensions.widthMm - view.widthMm) <= .5) &&
      (dimensions.heightMm === undefined || Math.abs(dimensions.heightMm - view.heightMm) <= .5));
    if (matching.length !== 1 || used.has(matching[0])) return;
    const modules = spec.modules.filter(module => module.id === block.id || module.id.startsWith(block.id + '-b') &&
      /^\d+$/u.test(module.id.slice(block.id.length + 2)));
    if (!modules.length || modules.some(module => module.yaw !== 0)) return;
    const owners = new Set(modules.map(module => module.id));
    if (layout.blocks.some(other => other !== block && owners.has(other.id))) return;
    for (const run of spec.sharedRuns ?? []) {
      if (run.moduleIds.every(id => owners.has(id))) owners.add(run.id);
    }
    const partIds = [...scene.panels, ...scene.solids ?? []].filter(part => owners.has(part.moduleId)).map(part => part.id);
    if (!partIds.length) return;
    used.add(matching[0]);
    bindings.push({ view: matching[0], blockId: block.id, partIds,
      datum: { x: dimensions.xMm ?? Math.min(...modules.map(module => module.x)),
        y: dimensions.yMm ?? Math.min(...modules.map(module => module.y)) } });
  }
  return bindings;
}

async function drawingReference({ view, datum, blockId, partIds }: DrawingBinding, images: Images) {
  const bytes = view.image !== undefined && images.get(view.image);
  const shells = view.shells;
  // Interior dimensions can remain unresolved while the exterior still has a complete outline.
  if (!bytes || !shells?.length ||
      !(view.widthMm > 0 && view.heightMm > 0) || view.image === undefined) return;
  const native = sharp(bytes, { limitInputPixels: 40_000_000 });
  const metadata = await native.metadata();
  if (!metadata.width || !metadata.height || (metadata.orientation ?? 1) > 1) return;
  const imageSize = { width: metadata.width, height: metadata.height };
  const { left, top, right, bottom } = view.bounds;
  const frame: Box = [left, top, right, bottom];
  if (left < 0 || top < 0 || right > metadata.width || bottom > metadata.height ||
      Math.min(span(frame, 0), span(frame, 1)) * checkSide / Math.max(metadata.width, metadata.height) < 100) return;
  const xAt = (x: number) => left + x * span(frame, 0) / view.widthMm;
  const yAt = (y: number) => bottom - y * span(frame, 1) / view.heightMm;
  const ordered = [...shells].sort((a, b) => a.leftMm - b.leftMm);
  if (Math.abs(ordered[0].leftMm) > .2 || Math.abs(ordered.at(-1)!.rightMm - view.widthMm) > .2 ||
      ordered.some((box, i) => box.topMm > view.heightMm + .2 || box.topMm <= 0 ||
        box.rightMm <= box.leftMm || i > 0 && box.leftMm < ordered[i - 1].rightMm - .2)) return;
  const measured = view.profile?.steps;
  const widthPx = span(frame, 0), heightPx = span(frame, 1);
  const completeProfile = measured?.length && measured.every((step, i) =>
    step.to > step.from && step.height > 0 && step.height <= 1 &&
    Math.abs(step.from - (i === 0 ? 0 : measured[i - 1].to)) * widthPx < 1.5) &&
    Math.abs(measured.at(-1)!.to - 1) * widthPx < 1.5;
  const boxes: Box[] = completeProfile ? measured.map((step, i) => {
    const next = measured[i + 1];
    const last = next ? (step.to + next.from) / 2 : 1;
    const previous = measured[i - 1];
    const first = previous ? (step.from + previous.to) / 2 : 0;
    return [left + first * widthPx, bottom - step.height * heightPx, left + last * widthPx, bottom];
  }) : ordered.map(shell => [xAt(shell.leftMm), yAt(shell.topMm), xAt(shell.rightMm), bottom]);
  const drawingStrokes: DrawingStroke[] = [];
  if (completeProfile && boxes.length > 1) {
    const { data, info } = await native.flatten({ background: '#fff' }).greyscale().raw().toBuffer({ resolveWithObject: true });
    const raster = { data, width: info.width, height: info.height };
    const radius = Math.max(5, Math.min(12, widthPx * .015));
    for (let i = 1; i < boxes.length; i++) {
      const previous = boxes[i - 1], next = boxes[i];
      const stroke = readVerticalStroke(raster, next[0], Math.min(previous[1], next[1]), Math.max(previous[1], next[1]), radius);
      if (!stroke) continue;
      const center = (stroke.minPx + stroke.maxPx) / 2;
      if (center <= previous[0] || center >= next[2]) continue;
      previous[2] = center;
      next[0] = center;
      drawingStrokes.push({ id: 'drawing-stroke-' + i, ...stroke, outward: previous[1] < next[1] ? 'right' : 'left' });
    }
  }
  const loops = boxes.map(loop);
  const observation = fitFront(bytes, imageSize, { ...datum, width: view.widthMm, height: view.heightMm }, frame, frame, loops);
  // Intermediate points on each independently measured top edge, whether or not it is the tallest shell.
  observation.heldOut = boxes.map(([l, t, r], i) => ({
    id: 'drawing-shell-' + i, imagePx: [(l + r) / 2, t],
  }));
  observation.partIds = partIds;
  if (drawingStrokes.length) observation.drawingStrokes = drawingStrokes;
  return { image: view.image, blockId, observation, bytes };
}

async function separatedForeground(bytes: Buffer, longSide: number) {
  const decoded = await sharp(bytes, { limitInputPixels: 40_000_000 }).rotate().resize({
    width: longSide, height: longSide, fit: 'inside',
  }).flatten({ background: '#fff' }).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  const { width, height } = decoded.info, data = decoded.data;
  const corners = [[4, 4], [width - 5, 4], [4, height - 5], [width - 5, height - 5]]
    .map(([x, y]) => [...data.subarray(3 * (y * width + x), 3 * (y * width + x) + 3)]);
  const bg = corners[0];
  if (corners.some(rgb => rgb.some((value, channel) => Math.abs(value - bg[channel]) > 10))) return;
  const pixels = new Uint8Array(width * height);
  const bounds: Box = [width, height, 0, 0];
  let count = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const at = y * width + x;
    if (Math.max(...bg.map((value, c) => Math.abs(value - data[at * 3 + c]))) < 24) continue;
    pixels[at] = 1;
    bounds[0] = Math.min(bounds[0], x); bounds[1] = Math.min(bounds[1], y);
    bounds[2] = Math.max(bounds[2], x + 1); bounds[3] = Math.max(bounds[3], y + 1);
    count++;
  }
  if (bounds[0] < 3 || bounds[1] < 3 || bounds[2] > width - 3 || bounds[3] > height - 3 ||
      span(bounds, 0) < width * .20 || span(bounds, 1) < height * .20 ||
      count / (span(bounds, 0) * span(bounds, 1)) < .98) return;
  return { width, height, bounds, pixels };
}

async function frontPhotoReference(spec: WebSpec, source: Source, images: Images) {
  const image = source.layout.visualImage;
  if (!source.layout.sources.some(entry => entry.image === image && entry.role === 'appearance')) return;
  const bytes = images.get(image), datum = groupDatum(spec, source);
  // The stock size comes from the brief, so a wrong candidate fragment cannot rescale the camera.
  const dimensions = explicitEnvelope(source.brief);
  if (!bytes || !datum || !dimensions.width || !dimensions.height) return;
  const metadata = await sharp(bytes, { limitInputPixels: 40_000_000 }).metadata();
  if (!metadata.width || !metadata.height || (metadata.orientation ?? 1) > 1) return;
  const [fit, held] = await Promise.all([separatedForeground(bytes, fitSide), separatedForeground(bytes, checkSide)]);
  if (!fit || !held) return;
  const { width, height } = metadata;
  const inSource = (box: Box, raster: { width: number; height: number }) =>
    box.map((value, i) => value * (i % 2 ? height / raster.height : width / raster.width)) as Box;
  const fitted = inSource(fit.bounds, fit), control = inSource(held.bounds, held);
  const physicalAspect = dimensions.width / dimensions.height;
  if (Math.abs(span(fitted, 0) / span(fitted, 1) / physicalAspect - 1) > .02 ||
      fitted.some((edge, i) => Math.abs(edge - control[i]) > Math.min(span(fitted, 0), span(fitted, 1)) * .012)) return;
  const [left, top, right, bottom] = source.layout.blocks[0].bbox;
  const roi = [left * width / 1000, top * height / 1000, right * width / 1000, bottom * height / 1000];
  // The proposed ROI only confirms the object identity. It does not supply any fitted edges.
  if (roi.some((edge, i) => Math.abs(edge - fitted[i]) > Math.max(width, height) * .115)) return;
  const observation = fitFront(bytes, { width, height }, { ...datum, width: dimensions.width, height: dimensions.height }, fitted, control);
  observation.evaluationMask = { width: held.width, height: held.height, pixels: held.pixels };
  return { image, observation, bytes };
}

const visibleShellRoles = new Set(['side-l','side-r','top','bottom','back','plinth','front','drawer-front','fixed-fascia']);
const visibleCheckSide = 1024;

function acceptedVisibleWidth(width: DimensionValue | undefined, height: DimensionValue, image: number) {
  const scale = width?.scale;
  if (width?.source !== 'estimated' || scale?.anchorId !== height.id || !(scale.factor > 0 && Number.isFinite(scale.factor)) ||
      !Number.isFinite(width.valueMm) ||
      Math.abs(width.valueMm - height.valueMm * scale.factor) > .051) return false;
  if (scale.optical) return scale.optical.scope === 'visible-width' && scale.optical.sourceImage === image;
  // Legacy cards only had the public basis and numeric dependency. Both must refer to this view.
  return width.basis === visiblePhotoWidthBasis(height.valueMm, image);
}

async function approvedVisibleFront(spec: WebSpec, scene: Scene, source: Source, images: Images, draft: DimensionReviewDraft) {
  const { snapshot } = draft, layout = source.layout, image = layout.visualImage;
  if (snapshot.kind !== 'casework' || snapshot.perception?.overview.image !== image || layout.blocks.length !== 1 ||
      spec.modules.length !== 1 || !layout.sources.some(item => item.image === image && item.role === 'appearance')) return;
  const [block] = layout.blocks, [shell] = spec.modules, picture = snapshot.perception;
  if (block.kind !== 'cabinet' || block.id !== shell.id || shell.hanging || block.mounting?.support === 'wall' ||
      block.mounting?.support === 'legs' || layout.accessories.some(part => part.kind === 'seat')) return;
  const literal = explicitEnvelope(source.brief), named = requestedProductDimensions(source.brief, picture.subject).envelope;
  const size = draft.groups.find(group => group.id === 'product')?.dimensions;
  const height = size?.find(row => row.id === 'height'), width = size?.find(row => row.id === 'width');
  if (literal.width !== undefined || named.width !== undefined || width?.source === 'user' || width?.source === 'measured' ||
      height?.source !== 'user' || !(height.valueMm > 0 && Number.isFinite(height.valueMm))) return;
  const view = picture.overview;
  // A cut edge is a positional datum only when the user accepted building the portion shown by this photo.
  const isCropped = view.framing === 'side-cropped';
  if (isCropped && !acceptedVisibleWidth(width, height, image)) return;
  if (!(isCropped && width?.scale?.optical) && height.valueMm !== (named.height ?? literal.height)) return;
  const bytes = images.get(image), datum = groupDatum(spec, source);
  if (!bytes || !datum) return;
  const optical = await readVisibleCabinetFrame(bytes, view);
  if (!optical) return;
  const { imageSize, bounds: [l, t, r, b], clipped } = optical;
  const savedSize = snapshot.imageSizes[image - 1];
  if (savedSize?.width !== imageSize.width || savedSize.height !== imageSize.height ||
      Math.min(r - l, b - t) * visibleCheckSide / Math.max(imageSize.width,imageSize.height) < 100) return;
  const partIds = scene.panels.filter(part => part.moduleId === shell.id && visibleShellRoles.has(part.role)).map(part => part.id);
  if (!partIds.length) return;
  // The literal height is the only physical scale. Use an isotropic camera;
  // using the candidate width here would conceal exactly the error we check.
  const k = (b - t) / height.valueMm;
  const camera: FrozenPhotoReference['camera'] = [[k,0,0,l-k*datum.x],[0,-k,0,b+k*datum.y],[0,0,0,1]];
  const margin = Math.max(2, Math.max(imageSize.width, imageSize.height) * .0025);
  const ignored = clipped === 'left' ? [loop([0, 0, margin, imageSize.height])] : clipped === 'right' ?
    [loop([imageSize.width - margin, 0, imageSize.width, imageSize.height])] : undefined;
  const heldOut: FrozenPhotoReference['heldOut'] = clipped === 'right' ?
    [{ id: 'roof-right-of-datum', imagePx: [l + (r-l) * .74, t] }, { id: 'base-right-of-datum', imagePx: [l + (r-l) * .74, b] }] :
    [.25, .50, .75].map((band, i) => ({ id: 'visible-right-' + i, imagePx: [r, t + band * (b-t)] }));
  const observation: FrozenPhotoReference = { imageSha256: sha(bytes), imageSize, camera, fitLongSide: 1200, checkLongSide: visibleCheckSide,
    fitLandmarkIds: ['signed-height', 'left-registration'], contours: [loop([l,t,r,b])], ignored, heldOut, partIds, exteriorOnly: true };
  return { image, observation, bytes };
}

/** Ordinary projects can use independently measured drawings or a clear frontal silhouette. */
export async function verifyArtifactReference(input: ArtifactReferenceInput) {
  const { spec, scene, glb, caseworkSource, images, reference, approvedDraft } = input;
  if (reference) {
    const bytes = images.get(reference.image);
    if (!bytes) throw Error('Для независимой проверки отсутствует исходное изображение.');
    return { kind: 'compared' as const, method: 'frozen-projection' as const, image: reference.image,
      ...verifyPhotoProjection(glb, reference.observation, bytes, scene) };
  }
  if (caseworkSource && images.size) {
    const bindings = drawingBindings(spec, caseworkSource, scene);
    if (bindings) {
      const drawings = await Promise.all(bindings.map(binding => drawingReference(binding, images)));
      if (drawings.every(drawing => drawing !== undefined)) {
        const results = drawings.map(({ image, blockId, observation, bytes }) =>
          ({ image, blockId, ...verifyPhotoProjection(glb, observation, bytes, scene) }));
        const summary = results.find(result => !result.pass) ?? results[0];
        return { kind: 'compared' as const, method: 'bounded-drawing' as const, ...summary,
          ...(results.length > 1 && { views: results.map(({ image, blockId, pass, silhouetteIoU, boundaryFraction }) =>
            ({ image, blockId, pass, silhouetteIoU, boundaryFraction })) }) };
      }
    }
    if (!input.drawingsOnly) {
      const photo = await frontPhotoReference(spec, caseworkSource, images);
      if (photo) return { kind: 'compared' as const, method: 'front-silhouette' as const, image: photo.image,
        ...verifyPhotoProjection(glb, photo.observation, photo.bytes, scene) };
      const visible=approvedDraft&&await approvedVisibleFront(spec,scene,caseworkSource,images,approvedDraft);
      if(visible)return {kind:'compared' as const,method:'visible-front-frame' as const,image:visible.image,
        ...verifyPhotoProjection(glb,visible.observation,visible.bytes,scene)};
    }
  }
  return { kind: 'insufficient-evidence' as const, review: 'furniture_compare_geometry' as const };
}
