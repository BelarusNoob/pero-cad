import { z } from 'zod';
import { fastAppearanceSchema, fastPerceptionSchema, type FastImageSize, type FastPerception } from './fast-perception.js';
import type { ProviderMessage } from './go.js';
import type { StepContext } from './model-steps.js';
import type { WebTurnInput } from './planner.js';
import { imageContent, notesText, type SourceNote } from './reference-context.js';
import { modelError } from './spec.js';
import { constructionVisionGuide } from './construction-evidence.js';
import { declaredSchemaPath } from './cad-schema-diagnostic.js';
import { describeObservationRejection, markObservationRejection } from './provider-receipt.js';

const coordinates = 'normalized-1000';
const repairBlock = fastAppearanceSchema.shape.blocks.element;
const repairFace = repairBlock.shape.faces.element;
const repairSchema = fastAppearanceSchema.extend({ visualImage: z.literal(1), coordinates: z.literal(coordinates),
  partial:z.literal(true).optional(), blocks:z.array(repairBlock.extend({
    faces:z.array(repairFace.extend({ basis:repairFace.shape.basis.catch(undefined) })),
  })) });
type Accessory = FastPerception['accessories'][number];
type Face = FastPerception['blocks'][number]['faces'][number];

function correctedArea(box: Face['bbox'], updates: readonly Face[]) {
  const clipped=updates.map(({bbox})=>[Math.max(box[0],bbox[0]),Math.max(box[1],bbox[1]),
    Math.min(box[2],bbox[2]),Math.min(box[3],bbox[3])]).filter(([x,y,right,bottom])=>x<right&&y<bottom);
  const stops=[...new Set(clipped.flatMap(rect=>[rect[0],rect[2]]))].sort((a,b)=>a-b);
  let area=0;
  for(let i=1;i<stops.length;i++) {
    let end=-Infinity;
    for(const [,top,,bottom] of clipped.filter(rect=>rect[0]<stops[i]&&rect[2]>stops[i-1]).sort((a,b)=>a[1]-b[1])) {
      area+=(stops[i]-stops[i-1])*Math.max(0,bottom-Math.max(top,end));
      end=Math.max(end,bottom);
    }
  }
  return area/((box[2]-box[0])*(box[3]-box[1]));
}

function hasMeasuredDetails(item: Accessory) {
  return [item.widthMm, item.heightMm, item.depthMm, item.thicknessMm, item.slatPitchMm, item.slatWidthMm, item.finish]
    .some(value => value !== undefined);
}

function projectPartial(value:unknown, previous:FastPerception) {
  if(!value||typeof value!=='object'||Array.isArray(value))return value;
  const row=value as Record<string,unknown>;
  if(row.partial!==true||!Array.isArray(row.blocks)||!Array.isArray(row.accessories))return value;
  const pieces=[...row.accessories];
  const blocks=row.blocks.filter(block=>{
    if(!block||typeof block!=='object'||typeof block.id!=='string'||previous.blocks.some(old=>old.id===block.id)||block.kind!=='panel')return true;
    const named=/реечн\p{L}*\s+панел|вертикальн\p{L}*\s+рейк|\bslat(?:ted)?\s+panel/iu.test([block.name,block.basis,
      ...(Array.isArray(block.faces)?block.faces.map((face:{note?:string;basis?:string})=>face?.note??face?.basis):[])].filter(Boolean).join(' '));
    const candidate=z.tuple([z.number(),z.number(),z.number(),z.number()]).safeParse(block.bbox);
    if(!named||!candidate.success)return true;
    const [l,t,r,b]=candidate.data;
    if(r<=l||b<=t)return true;
    const owners=previous.blocks.filter(old=>Math.max(0,Math.min(r,old.bbox[2])-Math.max(l,old.bbox[0]))>.70*(r-l)&&
      Math.max(0,Math.min(b,old.bbox[3])-Math.max(t,old.bbox[1]))>.65*(b-t));
    if(owners.length!==1)return true;
    if(!pieces.some(piece=>piece?.id===block.id))pieces.push({id:block.id,kind:'slats',bbox:candidate.data,parentId:owners[0].id});
    return false;
  });
  return {...row,blocks,accessories:pieces.map(part=>part&&typeof part==='object'?{...part,
    ...(part.kind==='hook-rail'&&{kind:'hooks'}),...(part.projection==='front'&&{projection:'projecting'})}:part)};
}

function readRepair(message: ProviderMessage, previous: FastPerception) {
  try {
    const text=message.content??'', fenced=/^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/iu.exec(text);
    const output = repairSchema.parse(projectPartial(JSON.parse(fenced?.[1]??text),previous));
    const correctedBlocks = new Map(output.blocks.map(block => [block.id, block]));
    if (correctedBlocks.size!==output.blocks.length||output.blocks.some(block=>!previous.blocks.some(old=>old.id===block.id))||
      !output.partial&&previous.blocks.some(block=>!correctedBlocks.has(block.id))||output.partial&&!output.blocks.length&&!output.accessories.length)
      throw markObservationRejection(new Error('Нарушена идентификация блоков'), { rejectionKind: 'unmatched-source', schemaPath: 'blocks' });
    const blocks = previous.blocks.map(block => {
      const correction = correctedBlocks.get(block.id);
      if (!correction || !output.partial) return { ...block, ...correction };
      // A close-up reply can give the full outer box but describe only a few fronts.
      // Split/merged observations can replace their own region, never a separate row or bay.
      const untouched = block.faces.filter(old => correctedArea(old.bbox,correction.faces)<.6);
      return { ...block, ...correction, ...(untouched.length && { bbox:block.bbox }),
        faces:[...untouched, ...correction.faces] };
    });
    const correctedParts = new Map(output.accessories.map(item => [item.id, item]));
    if (correctedParts.size !== output.accessories.length)
      throw markObservationRejection(new Error('Повтор идентификатора детали'), { rejectionKind: 'unmatched-source', schemaPath: 'accessories' });
    const accessories = previous.accessories.flatMap(item => {
      const corrected = correctedParts.get(item.id);
      if (hasMeasuredDetails(item) && (corrected ? item.kind!==corrected.kind : !output.partial))
        throw markObservationRejection(new Error('Утрачена деталь с подтверждёнными параметрами'), { rejectionKind: 'unmatched-source', schemaPath: 'accessories' });
      correctedParts.delete(item.id);
      return corrected ? [item.kind === corrected.kind ? { ...item, ...corrected } : corrected] : output.partial?[item]:[];
    });
    accessories.push(...correctedParts.values());
    // Technical data remains attached to its original source and ID. This parse checks every normalized box.
    return fastPerceptionSchema.parse({ ...previous, blocks, accessories });
  } catch (error) {
    const rejection = describeObservationRejection(error);
    const schemaPath = rejection.schemaPath ?? declaredSchemaPath(error, repairSchema, fastPerceptionSchema);
    throw markObservationRejection(modelError('MODEL_INVALID', 'Уточнённая разметка не прошла проверку координат или подтверждённых деталей.'),
      { ...rejection, schemaPath });
  }
}

const guide = [
  'Уточни видимые поля по одному приложенному кадру. Его локальный номер и visualImage — строго 1. Исходный номер приведён только для привязки на сервере.',
  'В ответе coordinates="normalized-1000". Все bbox — четыре целых числа от 0 до 1000 в порядке [лево,верх,право,низ]. Верх и лево — 0, нижняя и правая границы кадра — 1000, независимо от W/H. Предыдущие bbox уже в этой шкале.',
  'Исправь указанное расхождение, сохрани идентификаторы прежних блоков и подтверждённых деталей. Один bbox с count охватывает все повторения. Не угадывай скрытое открывание и не пересказывай размеры.',
  'Ответ — один JSON {visualImage:1, coordinates:"normalized-1000", blocks, accessories}. Для блока верни id,kind,bbox,faces. Поле фасада содержит kind,bbox и при наличии count,repeat,pull. Деталь содержит id,parentId,kind,bbox и при наличии count.',
  'Если уточняешь только отдельные поля или детали, добавь partial:true и перечисли только затронутые поля. Как исходные координаты используй весь кадр. Остальные поля сохраняются на сервере.',
  constructionVisionGuide,
].join('\n');

export async function repairAppearanceOnOriginal(input: Pick<WebTurnInput, 'images'>, size: FastImageSize | undefined, ctx: StepContext,
  notes: readonly SourceNote[], previous: FastPerception, problem: string): Promise<FastPerception> {
  const source = previous.visualImage, image = input.images[source - 1];
  if (!image || !size || !Number.isSafeInteger(size.width) || !Number.isSafeInteger(size.height) || size.width < 1 || size.height < 1)
    throw modelError('MODEL_INVALID', 'Для уточнения фасадов отсутствует исходный визуальный кадр.');
  const observations = { canvas: { visualImage: 1, sourceImage: source, coordinates, pixels: size },
    blocks: previous.blocks.map(({ id, kind, bbox, faces }) => ({ id, kind, bbox,
      faces: faces.map(({ kind, bbox, count, repeat, pull }) => ({ kind, bbox, count, repeat, pull })) })),
    accessories: previous.accessories.map(({ id, parentId, kind, bbox, count }) => ({ id, parentId, kind, bbox, count })),
  };
  const reply = await ctx.call({ session: ctx.session, deadline: ctx.deadline, retryConnection: false,
    tools: [], jsonObject:true, outputValidator: { operation: 'furniture_perceive_casework',
      validate: message => { readRepair(message, previous); return true; } },
    messages: [{ role: 'system', content: guide }, { role: 'user', content: [
      { type: 'text', text: 'Приложенный кадр №1 — исходное изображение №' + source + '.\nЗамечание проверки: ' + problem +
        '\nПодтверждающие источники:\n' + notesText(notes) + '\nПредыдущие видимые поля:\n' + JSON.stringify(observations) },
      imageContent(image),
    ] }],
  }, 'reference', 'split');
  return readRepair(reply, previous);
}
