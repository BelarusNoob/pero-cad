import sharp from 'sharp';
import type { FastImageSize } from './fast-perception.js';
import type { PhotoScaleAnchor } from './photo-dimension-perception.js';
import type { WebTurnInput } from './planner.js';

export type ScaleCrop = {
  image: WebTurnInput['images'][number];
  size: FastImageSize;
  sourceImage: number;
  boundsPx: [number, number, number, number];
  restore(anchor: PhotoScaleAnchor, canvas?: 'sent' | 'native'): PhotoScaleAnchor;
};

/** Zoom into a reference already localized by vision and keep its original pixel frame. */
export async function cropPhotoScale(input: WebTurnInput, anchor: PhotoScaleAnchor, pixels: FastImageSize,
  options: { keepPlacement?: boolean } = {}): Promise<ScaleCrop | undefined> {
  const image = input.images[anchor.image - 1];
  const points = anchor.quad ?? (anchor.span && [anchor.span.from, anchor.span.to]);
  if (!image || !points) return;
  const xs = points.map(point => point[0]), ys = points.map(point => point[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const padX = Math.max(14, Math.ceil((x1 - x0) * .12));
  const padY = Math.max(16, Math.ceil(Math.max(y1 - y0, (x1 - x0) * .7) * .25));
  const left = Math.max(0, x0 - padX), top = Math.max(0, y0 - padY);
  const width = Math.min(pixels.width, x1 + padX) - left, height = Math.min(pixels.height, y1 + padY) - top;
  if (width < 24 || height < 24 || width * height > pixels.width * pixels.height * .55) return;
  try {
    const original = await sharp(Buffer.from(image.data, 'base64'), { limitInputPixels: 40_000_000 }).rotate().png()
      .toBuffer({ resolveWithObject: true });
    if (original.info.width !== pixels.width || original.info.height !== pixels.height) return;
    const scale = Math.min(4, 1100 / Math.max(width, height));
    const { data, info } = await sharp(original.data).extract({ left, top, width, height })
      .resize(Math.round(width * scale), Math.round(height * scale), { fit: 'fill' }).png().toBuffer({ resolveWithObject: true });
    const point = ([x, y]: [number, number], canvas: 'sent' | 'native'): [number, number] => canvas === 'native' ?
      [left + x, top + y] : [left + Math.round(x * width / info.width), top + Math.round(y * height / info.height)];
    return { image: { mimeType: 'image/png', data: data.toString('base64'), sourceImageNumber: image.sourceImageNumber },
      size: { width: info.width, height: info.height }, sourceImage: anchor.image, boundsPx: [left, top, left + width, top + height],
      restore: (observation, canvas = 'sent') => ({ ...observation, image: anchor.image,
        ...(options.keepPlacement !== false && { relation: anchor.relation ?? observation.relation, plane: anchor.plane }),
        quad: observation.quad?.map(value => point(value, canvas)) as PhotoScaleAnchor['quad'],
        span: observation.span && { ...observation.span, from: point(observation.span.from, canvas), to: point(observation.span.to, canvas) } }),
    };
  } catch { return undefined; }
}
