import sharp from 'sharp';
import type { CompoundPhotoPlan } from './compound-design.js';
import { readGlbTriangles } from './glb-artifact.js';
import { modelError, type Scene, type Vec2, type Vec3 } from './spec.js';
import { appearanceLimits, type CameraMatrix } from './verify-photo-projection.js';

type Box = [number, number, number, number];
const span = (box: Box) => Math.max(box[2] - box[0], box[3] - box[1]);

function project(camera: CameraMatrix, point: Vec3): Vec2 | undefined {
  const [x, y, z] = point;
  const [u, v, w] = camera.map(row => row[0] * x + row[1] * y + row[2] * z + row[3]);
  return w > 1e-6 ? [u / w, v / w] : undefined;
}

async function subjectEnvelope(photo: Buffer, size: { width: number; height: number }): Promise<Box | undefined> {
  const { data, info: { width, height } } = await sharp(photo, { limitInputPixels: 40_000_000 }).rotate()
    .resize({ width: 512, height: 512, fit: 'inside' }).flatten({ background: '#fff' }).greyscale().raw().toBuffer({ resolveWithObject: true });
  if (width < 80 || height < 80) return;
  const pixel = (x: number, y: number) => data[y * width + x];
  const border = [[6, 6], [width - 7, 6], [6, height - 7], [width - 7, height - 7]]
    .flatMap(([x, y]) => [pixel(x, y), pixel(x - 3, y), pixel(x, y - 3)]);
  const background = Math.min(...border);
  // The test applies only where the source shows a complete subject against a light, even backdrop.
  if (background < 190 || Math.max(...border) - background > 28) return;
  const rows = new Uint16Array(height), columns = new Uint16Array(width);
  let count = 0;
  for (let y = 2; y < height - 2; y++) for (let x = 2; x < width - 2; x++) {
    if (pixel(x, y) > background - 83) continue;
    count++;
    columns[x]++;
    rows[y]++;
  }
  if (count < width * height * .08 || count > width * height * .7) return;
  const first = (axis: Uint16Array) => axis.findIndex(value => value >= 3);
  const last = (axis: Uint16Array) => {
    let index = axis.length - 1;
    while (index >= 0 && axis[index] < 3) index--;
    return index;
  };
  const bound: Box = [first(columns), first(rows), last(columns) + 1, last(rows) + 1];
  if (bound[0] < 5 || bound[1] < 5 || bound[2] > width - 5 || bound[3] > height - 5) return;
  return bound.map((value, index) => value * (index % 2 ? size.height / height : size.width / width)) as Box;
}

/** A complete isolated subject cannot contain geometry on clear background
 * outside its photographed outline. Interior scenes have no such datum. */
export async function checkCompoundPhotoEnvelope(plan: CompoundPhotoPlan, scene: Scene, glb: Buffer, source: Buffer) {
  if (plan.scope || plan.dimensionChanges?.length || plan.input.nodes.length < 2) return;
  const { camera, imageSize, regions } = plan.evidence;
  const reference = await subjectEnvelope(source, imageSize);
  if (!reference) return;
  const sourcePoints = regions.flatMap(region => region.loops.flat());
  if (!sourcePoints.length) return;
  const declared: Box = [
    Math.min(...sourcePoints.map(p => p[0])), Math.min(...sourcePoints.map(p => p[1])),
    Math.max(...sourcePoints.map(p => p[0])), Math.max(...sourcePoints.map(p => p[1])),
  ];
  // An omitted observation must not hide geometry projecting beyond the visible subject.
  // A much larger declared region can indicate a light part that is indistinguishable from the backdrop.
  const unobservedLightPart = [reference[0] - declared[0], reference[1] - declared[1], declared[2] - reference[2], declared[3] - reference[3]];
  if (unobservedLightPart.some(value => value > span(reference) * .15)) return;
  const spread: Box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { triangle } of readGlbTriangles(glb, scene)) for (const point of triangle) {
    const px = project(camera, point);
    if (!px) throw modelError('MODEL_INVALID', 'Готовую сборку не удалось сопоставить с ракурсом исходного фото.');
    spread[0] = Math.min(spread[0], px[0]);
    spread[1] = Math.min(spread[1], px[1]);
    spread[2] = Math.max(spread[2], px[0]);
    spread[3] = Math.max(spread[3], px[1]);
  }
  const resolutionError = 2 * Math.max(imageSize.width, imageSize.height) / 512;
  const limit = span(reference) * appearanceLimits.boundaryFraction + resolutionError;
  if ([reference[0] - spread[0], reference[1] - spread[1], spread[2] - reference[2], spread[3] - reference[3]].some(value => value > limit))
    throw modelError('MODEL_INVALID', 'Положение деталей выходит за видимые границы мебели на исходном фото. Размеры и вложения сохранены.');
}
