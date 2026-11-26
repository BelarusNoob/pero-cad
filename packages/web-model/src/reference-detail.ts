import sharp from 'sharp';
import type { WebTurnInput } from './planner.js';
import type { ReferenceIntent } from './reference-intent.js';

type Pt = [number, number];
const distance = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);
// Map the unit square to four observed corners. It is a perspective rectification of image pixels, not a size measurement.
function homography([a, b, c, d]: Pt[]) {
  const dx1 = b[0] - c[0],
    dx2 = d[0] - c[0],
    dx3 = a[0] - b[0] + c[0] - d[0];
  const dy1 = b[1] - c[1],
    dy2 = d[1] - c[1],
    dy3 = a[1] - b[1] + c[1] - d[1];
  const det = dx1 * dy2 - dx2 * dy1;
  if (Math.abs(det) < 1) return;
  const g = (dx3 * dy2 - dx2 * dy3) / det,
    h = (dx1 * dy3 - dx3 * dy1) / det;
  return [
    b[0] - a[0] + g * b[0],
    d[0] - a[0] + h * d[0],
    a[0],
    b[1] - a[1] + g * b[1],
    d[1] - a[1] + h * d[1],
    a[1],
    g,
    h,
  ];
}

/** Map a point from a rectified unit square back to the actual original photograph. */
export function projectReferencePlane(quad:Pt[],point:Pt):Pt|undefined {
  const h=homography(quad);
  if(!h)return;
  const [u,v]=point,den=h[6]*u+h[7]*v+1;
  if(Math.abs(den)<1e-8)return;
  return [(h[0]*u+h[1]*v+h[2])/den,(h[3]*u+h[4]*v+h[5])/den];
}
export async function rectifyReferencePlane(bytes: Buffer, quad: Pt[]) {
  const { data, info } = await sharp(bytes, { limitInputPixels: 40_000_000 })
    .rotate()
    .resize({
      width: 1800,
      height: 1800,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .removeAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  const points = quad.map(
    ([x, y]) =>
      [(x * (info.width - 1)) / 1000, (y * (info.height - 1)) / 1000] as Pt,
  );
  const h = homography(points);
  if (!h) return;
  const a =
      (distance(points[0], points[1]) + distance(points[3], points[2])) / 2,
    b = (distance(points[0], points[3]) + distance(points[1], points[2])) / 2;
  if (Math.min(a, b) < 12 || a * b < 900) return;
  const scale = Math.min(1350 / Math.max(a, b), 4);
  const w = Math.max(2, Math.round(a * scale)),
    height = Math.max(2, Math.round(b * scale)),
    rgb = Buffer.alloc(w * height * 3);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < w; x++) {
      const u = x / (w - 1),
        v = y / (height - 1),
        den = h[6] * u + h[7] * v + 1;
      const sx = Math.max(
          0,
          Math.min(info.width - 1, (h[0] * u + h[1] * v + h[2]) / den),
        ),
        sy = Math.max(
          0,
          Math.min(info.height - 1, (h[3] * u + h[4] * v + h[5]) / den),
        );
      const i = Math.floor(sx),
        j = Math.floor(sy),
        ii = Math.min(i + 1, info.width - 1),
        jj = Math.min(j + 1, info.height - 1);
      const fx = sx - i,
        fy = sy - j;
      for (let k = 0; k < 3; k++) {
        const top =
          data[(j * info.width + i) * 3 + k] * (1 - fx) +
          data[(j * info.width + ii) * 3 + k] * fx;
        const bottom =
          data[(jj * info.width + i) * 3 + k] * (1 - fx) +
          data[(jj * info.width + ii) * 3 + k] * fx;
        rgb[(y * w + x) * 3 + k] = Math.round(top * (1 - fy) + bottom * fy);
      }
    }
  return sharp(rgb, { raw: { width: w, height, channels: 3 } })
    .png()
    .toBuffer();
}

export async function detailViews(
  images: WebTurnInput['images'],
  intent: ReferenceIntent,
) {
  const views: { caption: string; data: Buffer }[] = [];
  const regions = [...(intent.detailRegions ?? [])];
  if (!regions.length && images.length) {
    // A portrait interior often gives the furniture only a small part of the frame.
    // Overlapping crops give the second inspection coverage even when no exact quad was returned.
    for (const [top, bottom] of [
      [0, 600],
      [400, 1000],
    ]) {
      regions.push({ image: 1, box: [0, top, 1000, bottom] });
    }
  }
  for (const region of regions.slice(0, 2)) {
    const im = images[region.image - 1];
    if (!im) continue;
    const src = Buffer.from(im.data, 'base64'),
      normalized = await sharp(src, { limitInputPixels: 40_000_000 })
        .rotate()
        .toBuffer();
    const { width, height } = await sharp(normalized).metadata();
    if (!width || !height) continue;
    const [x, y, xx, yy] = region.box;
    const left = Math.max(0, Math.floor((x * width) / 1000)),
      top = Math.max(0, Math.floor((y * height) / 1000));
    const right = Math.min(width, Math.ceil((xx * width) / 1000)),
      bottom = Math.min(height, Math.ceil((yy * height) / 1000));
    if (right - left < 6 || bottom - top < 6) continue;
    const data = await sharp(normalized)
      .extract({ left, top, width: right - left, height: bottom - top })
      .resize({ width: 1350, height: 950, fit: 'inside' })
      .jpeg({ quality: 96 })
      .toBuffer();
    views.push({
      caption: 'Увеличенный фрагмент исходного изображения ' + region.image,
      data,
    });
    if (region.quad) {
      const flat = await rectifyReferencePlane(normalized, region.quad);
      if (flat)
        views.push({
          caption: 'Та же плоскость фасада после исправления перспективы',
          data: flat,
        });
    }
  }
  return views;
}
