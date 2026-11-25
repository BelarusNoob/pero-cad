import sharp from 'sharp';
import type { FastImageSize } from './fast-perception.js';
import { DEFAULT_WEB_MODEL } from './model-catalog.js';
import type { WebTurnInput } from './planner.js';
import { referencesFitInline } from './reference-budget.js';
import { imageContent } from './reference-context.js';
import type { PhotoDimensionPerception } from './photo-dimension-perception.js';

export type ConstructionPhotoDetail = {
  image: number;
  boundsPx: [number, number, number, number];
  size: FastImageSize;
  file: WebTurnInput['images'][number];
  markLegend?: string;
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

/** Give the existing visual recheck the locations it proposed on the original photo. */
export async function markConstructionReview(input: WebTurnInput, sizes: readonly FastImageSize[],
  base: Extract<PhotoDimensionPerception,{kind:'cabinet'}>, details: ConstructionPhotoDetail[]) {
  const body=base.cabinet, image=base.overview.image, source=sizes[image-1], original=input.images[image-1];
  if(!body||!source||!original||(original.byteLength??0)>4_000_000||(input.modelId&&input.modelId!==DEFAULT_WEB_MODEL))return;
  type Box=[number,number,number,number];
  const marks:{area:Box;label:string;color:string}[]=[];
  for(const face of body.faces){
    marks.push({area:face.bbox,label:face.kind,color:'#69d9e9'});
    if(face.pull?.bbox)marks.push({area:face.pull.bbox,label:'pull',color:'#f7bc50'});
  }
  for(const pocket of body.pockets??[])marks.push({area:pocket.opening,label:'opening',color:'#ee82e4'});
  for(const part of body.accessories??[])if(['seat','shelf','light','hooks'].includes(part.kind))
    marks.push({area:part.bbox,label:part.kind,color:'#ffbc57'});
  if(body.mounting?.gap)marks.push({area:body.mounting.gap,label:'floor gap',color:'#8ddd7d'});
  if(!marks.length)return;
  const factor=Math.min(1,850/Math.max(source.width,source.height));
  const w=Math.max(1,Math.round(source.width*factor)),h=Math.max(1,Math.round(source.height*factor));
  const font=Math.max(10,Math.round(Math.min(w,h)*.019));
  const elements=marks.map(({area,color},i)=>{
    const [x,y,r,b]=area.map((v,axis)=>v*(axis%2?h/source.height:w/source.width));
    const labelY=Math.min(h-font-1,Math.max(0,y-font));
    return `<rect x="${x}" y="${y}" width="${Math.max(1,r-x)}" height="${Math.max(1,b-y)}"
                  fill="none" stroke="${color}" stroke-width="1.3"/>
            <rect x="${x}" y="${labelY}" width="${font*1.6}" height="${font+1}" fill="${color}"/>
            <text x="${x+1}" y="${labelY+font-1}" font-size="${font}" font-family="sans-serif" fill="#101010">${i+1}</text>`;
  }).join('');
  try{
    const bytes=Buffer.from(original.data,'base64');
    if(!bytes.length||bytes.length>4_000_000)return;
    const sourceImage=sharp(bytes,{limitInputPixels:40_000_000});
    const metadata=await sourceImage.metadata(), canvas=metadata.autoOrient??metadata;
    if(canvas.width!==source.width||canvas.height!==source.height)return;
    const raster=await sourceImage.rotate().resize(w,h,{fit:'fill'}).flatten({background:'white'})
      .composite([{input:Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${elements}</svg>`)}])
      .jpeg({quality:84}).toBuffer();
    const file={mimeType:'image/jpeg' as const,data:raster.toString('base64'),byteLength:raster.length};
    const images=[...input.images,...details.map(part=>part.file),file];
    if(!referencesFitInline({images},images.map((_,i)=>i+1)))return;
    details.push({image,boundsPx:[0,0,source.width,source.height],size:{width:w,height:h},file,
      markLegend:marks.map((mark,i)=>(i+1)+'='+mark.label).join(', ')});
  }catch{ /* The original and its detail views remain available. */ }
}

export function constructionDetailContent(details: readonly ConstructionPhotoDetail[], active: readonly number[]) {
  return details.filter(item => active.includes(item.image)).flatMap(item => [{ type: 'text', text:
    item.markLegend ? 'Проверочный вид исходного фото №'+item.image+'. Номера и цветные рамки нанесены программой по первому ответу. '+item.markLegend+
      '. Сверь их с настоящими кромками на чистом фото и крупных планах. Исправь неверные границы, принадлежность и направление повторов. Возвращай координаты чистого исходника '+item.boundsPx[2]+'×'+item.boundsPx[3]+'.' :
    'Увеличенный фрагмент изображения №' + item.image + ', не новый источник. Его рамка в исходных пикселях ' +
    JSON.stringify(item.boundsPx) + '; размер фрагмента ' + item.size.width + '×' + item.size.height + '. ' +
    'Смотри здесь на стыки, рельеф, кромки, опоры и откосы. Все выходные координаты привязывай только к исходному кадру.' }, imageContent(item.file)]);
}
