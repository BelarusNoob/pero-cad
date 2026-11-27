import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type * as OpenCV from '@techstark/opencv-js';
import { openCv } from './facade-line-plane.js';
import { refitPull } from './fast-appearance.js';
import { commonPullSeam, visiblePull } from './measured-casework-photo-facts.js';
import { checkedMeasuredPlacement, measuredHandleDraft } from './measured-handle-review.js';
import type { DimensionReviewDraft, MeasuredHandleReview } from './dimension-review-types.js';
import type { WebTurnInput } from './planner.js';
import type { PhotoRaster } from './photo-raster-edges.js';

type Box = MeasuredHandleReview['hint'];
type Point = [number, number];
type Mat = OpenCV.Mat;

async function photo(bytes: Buffer): Promise<PhotoRaster> {
  const { data, info } = await sharp(bytes, { limitInputPixels: 40_000_000 }).rotate()
    .resize({ width: 1400, height: 1400, fit: 'inside', withoutEnlargement: true })
    .removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

function nearPoints(cv: typeof OpenCV, matcher: OpenCV.BFMatcher, a: Mat, b: Mat) {
  const pairs = new cv.DMatchVectorVector();
  const result = new Map<number, number>();
  try {
    matcher.knnMatch(a, b, pairs, 2);
    for (let i = 0; i < pairs.size(); i++) {
      const pair = pairs.get(i);
      try {
        if (pair.size() < 2) continue;
        const best = pair.get(0), next = pair.get(1);
        if (best.distance < next.distance * .75) result.set(best.queryIdx, best.trainIdx);
      } finally { pair.delete(); }
    }
  } finally { pairs.delete(); }
  return result;
}

/** Register the new exposure against the original photo, requiring independent matches on both leaves. */
function align(cv: typeof OpenCV, original: PhotoRaster, close: PhotoRaster, leaves: Box[], hint: Box) {
  const detector = new cv.ORB(3500, 1.2, 10, 19, 0, 2, cv.ORB_HARRIS_SCORE, 31, 12);
  const matcher = new cv.BFMatcher(cv.NORM_HAMMING, false), empty = new cv.Mat();
  const allocations: Mat[] = [empty];
  const keypoints: OpenCV.KeyPointVector[] = [];
  const keep = (mat: Mat) => { allocations.push(mat); return mat; };
  try {
    const features = (image: PhotoRaster) => {
      const rgb = keep(cv.matFromArray(image.height, image.width, cv.CV_8UC3, image.data));
      const gray = keep(new cv.Mat()), descriptors = keep(new cv.Mat()), keys = new cv.KeyPointVector();
      keypoints.push(keys);
      cv.cvtColor(rgb, gray, cv.COLOR_RGB2GRAY);
      detector.detectAndCompute(gray, empty, keys, descriptors);
      return { rgb, descriptors, keys };
    };
    const ref = features(original), detail = features(close);
    if (ref.keys.size() < 18 || detail.keys.size() < 18) return;
    const forward = nearPoints(cv, matcher, detail.descriptors, ref.descriptors);
    const backward = nearPoints(cv, matcher, ref.descriptors, detail.descriptors);
    const from: Point[] = [], to: Point[] = [];
    const inside = (b: Box, [x, y]: Point, margin = 0) => x > b[0] + margin && x < b[2] - margin && y > b[1] + margin && y < b[3] - margin;
    const hintHeight = hint[3] - hint[1], centerY = (hint[1] + hint[3]) * .5;
    for (const [query, train] of forward) {
      if (backward.get(train) !== query) continue;
      const { pt: a } = detail.keys.get(query), { pt: b } = ref.keys.get(train);
      const target: Point = [b.x, b.y];
      if (!leaves.some(leaf => inside(leaf, target, 3)) || Math.abs(target[1] - centerY) > hintHeight * 1.3 + 60) continue;
      if (inside([hint[0] - 8, hint[1] - 12, hint[2] + 8, hint[3] + 12], target)) continue;
      from.push([a.x, a.y]); to.push(target);
    }
    if (from.length < 18) return;
    const a = keep(cv.matFromArray(from.length, 1, cv.CV_32FC2, from.flat()));
    const b = keep(cv.matFromArray(to.length, 1, cv.CV_32FC2, to.flat()));
    const inliers = keep(new cv.Mat()), transform = keep(cv.findHomography(a, b, cv.RANSAC, 2.2, inliers, 1200, .995));
    const supported = to.filter((_, i) => inliers.data[i]);
    if (transform.empty() || supported.length < 16 || supported.length < from.length * .65) return;
    for (const leaf of leaves) {
      const points = supported.filter(point => inside(leaf, point, 4));
      if (points.filter(point => point[1] < centerY - 6).length < 3 || points.filter(point => point[1] > centerY + 6).length < 3 ||
          Math.max(...points.map(p => p[0])) - Math.min(...points.map(p => p[0])) < 12) return;
    }
    // The overlap must be a front-facing, non-mirrored exposure of the same region.
    const h = transform.data64F;
    if (h.some(value => !Number.isFinite(value)) || (h[0] * h[4] - h[1] * h[3]) <= 0) return;
    const size = new cv.Size(original.width, original.height), warped = keep(new cv.Mat()), mask = keep(new cv.Mat());
    const white = keep(new cv.Mat(close.height, close.width, cv.CV_8UC1, new cv.Scalar(255)));
    cv.warpPerspective(detail.rgb, warped, transform, size, cv.INTER_LINEAR);
    cv.warpPerspective(white, mask, transform, size, cv.INTER_NEAREST);
    return { pixels: { ...original, data: Buffer.from(warped.data) }, mask: Buffer.from(mask.data) };
  } finally {
    for (const keys of keypoints) keys.delete();
    for (const mat of allocations.reverse()) mat.delete();
    matcher.delete(); detector.delete();
  }
}

export async function useMeasuredHandleCloseup(input: WebTurnInput, draft: DimensionReviewDraft): Promise<
  { status: 'registered'; draft: DimensionReviewDraft } | { status: 'multiple' | 'unlinked' | 'unclear' | 'changed-source' }
> {
  const current = input.images.filter(image => image.source !== 'project');
  if (!measuredHandleDraft(draft) || current.length !== 1) return { status: 'multiple' };
  const saved = draft.snapshot.measuredHandle, count = draft.snapshot.imageSizes.length;
  const originals = input.images.slice(0, count);
  const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  const reference = originals.map(image => Buffer.from(image.data, 'base64'));
  if (reference.length !== count || input.images.length !== count + 1 || originals.some(image => image.source !== 'project') ||
      !draft.sourceHashes || reference.some((bytes, i) => digest(bytes) !== draft.sourceHashes?.[i])) return { status: 'changed-source' };
  const bytes = Buffer.from(current[0].data, 'base64');
  const [original, close, { cv }] = await Promise.all([photo(reference[saved.image - 1]), photo(bytes), openCv()]);
  const sx = original.width / saved.pixelSize.width, sy = original.height / saved.pixelSize.height;
  const scaled = (box: Box, x: number, y: number): Box => [box[0] * x, box[1] * y, box[2] * x, box[3] * y];
  const [left, right] = saved.leaves.map(leaf => scaled(leaf.bbox, sx, sy));
  const hint = scaled(saved.hint, sx, sy);
  const seam = commonPullSeam(original, left, right, hint);
  if (seam === undefined) return { status: 'unlinked' };
  const aligned = align(cv, original, close, [left, right], hint);
  if (!aligned) return { status: 'unlinked' };
  const unit = draft.snapshot.layout.blocks.find(block => block.id === saved.unit);
  if (!unit) return { status: 'changed-source' };
  // Transparent borders from the warp must never stand in for the end of a pull.
  const candidates = saved.leaves.flatMap((leaf, i) => {
    if (unit.faces[leaf.faceIndex]?.pull) return [];
    const face = [left, right][i];
    // The initial reading may have stopped at an occlusion. Use the old hint to locate the feature,
    // then test the newly visible endpoints on the registered close-up.
    const candidate = saved.kind === 'knob' ? hint : refitPull(aligned.pixels, face, hint) ?? hint;
    const box = visiblePull(aligned.pixels, face, { slot: leaf.side, kind: saved.kind, bbox: candidate, sameFinish: saved.sameFinish }, seam);
    if (!box) return [];
    for (let y = Math.floor(box[1]) - 5; y <= Math.ceil(box[3]) + 5; y++) {
      for (let x = Math.floor(box[0]) - 6; x <= Math.ceil(box[2]) + 6; x++) {
        if (x < 0 || x >= original.width || aligned.mask[y * original.width + x] !== 255) return [];
      }
    }
    return [{ side: leaf.side, faceIndex: leaf.faceIndex, bbox: scaled(box, 1 / sx, 1 / sy) }];
  });
  if (candidates.length !== 1) return { status: 'unclear' };
  const resolved = checkedMeasuredPlacement(draft, candidates[0], 'closeup', count + 1);
  if (!resolved) return { status: 'unclear' };
  const metadata = await sharp(bytes).metadata();
  return { status: 'registered', draft: { ...resolved, sourceHashes: [...draft.sourceHashes, digest(bytes)],
    snapshot: { ...resolved.snapshot, imageSizes: [...resolved.snapshot.imageSizes, { width: metadata.autoOrient.width, height: metadata.autoOrient.height }] } } };
}
