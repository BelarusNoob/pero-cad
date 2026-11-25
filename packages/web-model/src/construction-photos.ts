import sharp from 'sharp';
import type { FastImageSize } from './fast-perception.js';
import { DEFAULT_WEB_MODEL } from './model-catalog.js';
import type { WebTurnInput } from './planner.js';
import { referencesFitInline } from './reference-budget.js';
import { imageContent } from './reference-context.js';

export type ConstructionPhotoDetail = {
  image: number;
  boundsPx: [number, number, number, number];
  size: FastImageSize;
  file: WebTurnInput['images'][number];
};
export type ConstructionPhotoRegion = Pick<ConstructionPhotoDetail, 'image' | 'boundsPx'>;

/** Overlapping detail views are taken from the same photograph and keep its actual source mapping. */
export async function constructionPhotoDetails(input: WebTurnInput, sizes: readonly FastImageSize[]): Promise<ConstructionPhotoDetail[]> {
  if (input.images.length !== 1 || input.modelId && input.modelId !== DEFAULT_WEB_MODEL) return [];
  const [original] = input.images, source = sizes[0];
  if (!source || Math.min(source.width, source.height) < 320 ||
      /черт[её]ж|эскиз|схем|подпис|характеристик|спецификац|drawing|sketch|sample|swatch|образец/iu.test(original.name ?? '')) return [];
  return localizedConstructionDetails(input, sizes, [[.07, .7], [.44, 1]].map(([y0, y1]) => ({ image: 1,
    boundsPx: [Math.floor(source.width * .06), Math.floor(source.height * y0), Math.ceil(source.width * .96), Math.ceil(source.height * y1)] })));
}

export async function localizedConstructionDetails(input: WebTurnInput, sizes: readonly FastImageSize[], regions: readonly ConstructionPhotoRegion[]): Promise<ConstructionPhotoDetail[]> {
  const image = regions[0]?.image, source = image && sizes[image - 1], original = image && input.images[image - 1];
  if (!source || !original || !referencesFitInline(input, input.images.map((_, index) => index + 1))) return [];
  const bytes = Buffer.from(original.data, 'base64');
  if (!bytes.length || bytes.length > 4_000_000) return [];
  try {
    const { data, info } = await sharp(bytes, { limitInputPixels: 40_000_000 }).rotate()
      .flatten({ background: 'white' }).jpeg({ quality: 94 }).toBuffer({ resolveWithObject: true });
    if (info.width !== source.width || info.height !== source.height) return [];
    const result: ConstructionPhotoDetail[] = [];
    for (const region of regions.filter(region => region.image === image).slice(0, 3)) {
      const [left, top, right, bottom] = region.boundsPx;
      if (left < 0 || top < 0 || right > info.width || bottom > info.height || right - left < 24 || bottom - top < 24) continue;
      const crop = await sharp(data).extract({ left, top, width: right - left, height: bottom - top })
        .resize({ width: 1050, height: 850, fit: 'inside' }).jpeg({ quality: 86 }).toBuffer({ resolveWithObject: true });
      const file = { mimeType: 'image/jpeg' as const, data: crop.data.toString('base64'), byteLength: crop.data.length };
      const images = [...input.images, ...result.map(item => item.file), file];
      if (!referencesFitInline({ images }, images.map((_, index) => index + 1))) break;
      result.push({ image, boundsPx: [left, top, right, bottom], size: { width: crop.info.width, height: crop.info.height }, file });
    }
    return result;
  } catch {
    // The original remains part of the intended request if a detail cannot be prepared.
    return [];
  }
}

export function constructionDetailContent(details: readonly ConstructionPhotoDetail[], active: readonly number[]) {
  return details.filter(item => active.includes(item.image)).flatMap(item => [{ type: 'text', text:
    'Увеличенный фрагмент изображения №' + item.image + ', не новый источник. Его рамка в исходных пикселях ' +
    JSON.stringify(item.boundsPx) + '; размер фрагмента ' + item.size.width + '×' + item.size.height + '. ' +
    'Смотри здесь на стыки, рельеф, кромки, опоры и откосы. Все выходные координаты привязывай только к исходному кадру.' }, imageContent(item.file)]);
}
