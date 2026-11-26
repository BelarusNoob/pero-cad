import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { z } from 'zod';
import { DEFAULT_WEB_MODEL } from './model-catalog.js';
import { createStepContext, furnitureTool, readStep, type StepContext } from './model-steps.js';
import { imageContent } from './reference-context.js';
import { referencesFitInline } from './reference-budget.js';
import { isProviderError, isProviderInputLimit } from './model-limit.js';
import { checkpointKey,readTurnCheckpoint,saveTurnCheckpoint } from './validated-step-cache.js';
import { readGuidedCasterView, type MountedCasterGuide } from './caster-mounted-view.js';
import type { CasterSource } from './caster-photo-sources.js';
import type { ProviderMessage } from './go.js';
import type { WebTurnInput } from './planner.js';
import type { Vec2 } from './spec.js';

const operation='furniture_locate_mounted_casters';
const coordinate=z.number().finite().nonnegative().max(40_000);
const point=z.tuple([coordinate,coordinate]);
const bbox=z.tuple([coordinate,coordinate,coordinate,coordinate]).refine(([l,t,r,b])=>l<r&&t<b);
const visibility=z.enum(['clear','occluded','unknown']);
const wheel=z.object({
  side:z.enum(['left','right']), bbox, rubber:visibility, attachment:visibility, floor:visibility,
}).strict();
const observation=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('mounted'),space:z.enum(['pixels','normalized']),
    visibleSide:z.enum(['left','right','neither','unknown']),
    supportSurface:z.enum(['continuous','grid','unknown']).default('unknown'),
    front:z.tuple([point,point,point,point]),wheels:z.array(wheel).max(2)}).strict(),
  z.object({kind:z.literal('unresolved'),reason:z.enum(['different-item','body-cropped','casters-cropped','not-a-mounted-view','unreadable'])}).strict(),
]);
const tool=furnitureTool(operation,'Найти проверяемые границы корпуса и установленных передних опор на новом снимке.',observation);
const observationBatch=z.object({observations:z.array(z.object({image:z.number().int().positive(),observation}))});
const batchTool=furnitureTool(operation,'Найти проверяемые границы корпуса и передних опор на каждом указанном снимке.',observationBatch);
const object=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?
  value as Record<string,unknown>:{};

function normalizeObservation(payload:unknown) {
  const raw=object(payload);
  if(raw.kind!=='mounted')return observation.parse({kind:raw.kind,reason:raw.reason});
  const shared=object(raw.casters);
  const grouped=object(raw.wheels);
  const listed=Array.isArray(raw.wheels)?raw.wheels:
    ['left','right'].flatMap(side=>grouped[side]===undefined?[]:[{side,bbox:grouped[side]}]);
  const coverage=(value:unknown, inherited:unknown)=>visibility.safeParse(value).data??(inherited==='occluded'?'occluded':'unknown');
  const wheels=listed.map(item=>{
    const {side,bbox,rubber,attachment,floor}=object(item);
    return {side,bbox,rubber:coverage(rubber,shared.rubber),attachment:coverage(attachment,shared.attachment),floor:coverage(floor,shared.floor)};
  });
  return observation.parse({kind:raw.kind,space:raw.space,front:raw.front,
    visibleSide:raw.visibleSide??'unknown',supportSurface:raw.supportSurface,wheels});
}

function decoded(message:ProviderMessage,go:boolean) {
  if(!go)return readStep(message,operation,observation);
  const content=message.content?.trim();
  const fenced=typeof content==='string'?/^\x60\x60\x60(?:json)?\s*([\s\S]+?)\s*\x60\x60\x60$/iu.exec(content):null;
  return normalizeObservation(JSON.parse(fenced?.[1]??content??''));
}

function sourceGuide(value:z.infer<typeof observation>,size:{width:number;height:number},shown:{width:number;height:number}):MountedCasterGuide|undefined {
  if(value.kind!=='mounted')return;
  const {width,height}=size, scale=value.space==='normalized'?[width/1000,height/1000]:[width/shown.width,height/shown.height];
  const pair=([x,y]:Vec2):Vec2=>[x*scale[0],y*scale[1]];
  const inside=([x,y]:Vec2)=>x>=0&&x<=width&&y>=0&&y<=height;
  const front=value.front.map(pair);
  const order=front.map((a,i)=>{
    const b=front[(i+1)%4],c=front[(i+2)%4];
    return (b[0]-a[0])*(c[1]-b[1])-(b[1]-a[1])*(c[0]-b[0]);
  });
  if(front.some(point=>!inside(point))||order.some(cross=>cross<=0)||front[1][0]<=front[0][0]||
    front[2][0]<=front[3][0]||front[3][1]<=front[0][1]||front[2][1]<=front[1][1])return;
  const ordered=[value.wheels.find(item=>item.side==='left'),value.wheels.find(item=>item.side==='right')];
  if(ordered.some(item=>!item))return;
  const wheels=ordered.map(item=>{
    const {bbox:[l,t,r,b],rubber,attachment,floor}=item!,a=pair([l,t]),c=pair([r,b]);
    return {bounds:[...a,...c] as [number,number,number,number],rubber,attachment,
      floor:value.supportSurface==='continuous'?floor:floor==='occluded'||value.supportSurface==='grid'?'occluded' as const:'unknown' as const};
  }) as MountedCasterGuide['wheels'];
  if(wheels.some(({bounds:[l,t,r,b]})=>!inside([l,t])||!inside([r,b]))||
    wheels[0].bounds[2]>=wheels[1].bounds[0])return;
  return {front,wheels,visibleSide:value.visibleSide,supportSurface:value.supportSurface};
}

type Body={width:number;height:number;depth:number;lift:number};
type Target=Body&{drawers:number};
type Reading=z.infer<typeof observation>;
type Located=Awaited<ReturnType<typeof readGuidedCasterView>>|{reason:Extract<Reading,{kind:'unresolved'}>['reason']};
type Prepared={source:CasterSource;shown:{width:number;height:number};upload:WebTurnInput['images'][number];key:string};

async function prepare(source:CasterSource,key:string):Promise<Prepared> {
  const bytes=Buffer.from(source.image.data,'base64');
  const preview=await sharp(bytes,{limitInputPixels:40_000_000}).rotate().resize({
    width:1400,height:1400,fit:'inside',withoutEnlargement:true,
  }).jpeg({quality:88}).toBuffer({resolveWithObject:true});
  return {source,key,shown:preview.info,upload:{mimeType:'image/jpeg',data:preview.data.toString('base64'),byteLength:preview.data.length}};
}

function decodeViews(message:ProviderMessage,go:boolean,ids:number[]):Map<number,Reading> {
  if(ids.length===1)return new Map([[ids[0],decoded(message,go)]]);
  const raw=go?JSON.parse((message.content??'').trim().replace(/^```(?:json)?\s*|\s*```$/giu,'')):
    readStep(message,operation,z.record(z.unknown()));
  const rows=Array.isArray(raw)?raw:object(raw).observations;
  const readings=new Map<number,Reading>(), seen=new Set<number>();
  if(!Array.isArray(rows))return readings;
  for(const row of rows){
    const item=object(row), id=Number(item.image);
    if(!ids.includes(id))continue;
    if(seen.has(id)){readings.delete(id);continue;}
    seen.add(id);
    try {readings.set(id,normalizeObservation(item.observation??item));}catch{/* Retain independently valid frames. */}
  }
  return readings;
}

async function locate(input:WebTurnInput,photos:Prepared[],body:Target,ctx:StepContext) {
  const go=!input.modelId||input.modelId===DEFAULT_WEB_MODEL;
  const batch=photos.length>1,ids=photos.map(photo=>photo.source.index);
  const messages=[
    { role:'system',content:[
      'Операция '+operation+'. Рассмотри только новый установочный ракурс уже собранного корпуса с поворотными роликами.',
      'Выбери тумбу, о которой говорит заказчик. Если видны разные экземпляры и непонятно какой нужен, верни unresolved с reason=different-item.',
      'При mounted укажи front из четырёх точек НАРУЖНОЙ передней плоскости корпуса, включая его рамку. Порядок верхний левый, верхний правый, нижний правый, нижний левый. Исключи боковину, крышку, ролики и контуры вкладных ящиков.',
      'Укажи visibleSide: left, right, neither или unknown. В wheels запиши bbox только действительно видимых ПЕРЕДНИХ роликов выбранного корпуса с очередностью left/right по фронту. У каждого bbox порядок [left,top,right,bottom].',
      'Отдельно оцени rubber, attachment, floor значениями clear, occluded или unknown. attachment clear только когда видно место сопряжения самой площадки и дна. floor clear только когда видна точка контакта на опорной плоскости. Решётка, тени и соседние детали могут закрывать контакт. Внешний кожух не доказывает положение скрытой шины.',
      'Для пола укажи supportSurface continuous (сплошная опора), grid (решётка, сетка), unknown. При решётке не считай пересечение с её тенью точной опорной точкой.',
      'Предпочитай space=normalized, одинаковая сетка 0–1000 по ширине и высоте ПРИЛОЖЕННОГО изображения. При space=pixels используй только фактическое разрешение приложенного изображения, указанное в задании. Поля front и wheels относятся к той же сетке. Итог не содержит новых размеров или команд.',
      'Если исходник не показывает установленную опору и общий вид или изделие обрезано, верни kind=unresolved, reason=not-a-mounted-view, body-cropped, casters-cropped или unreadable.',
      go?'Верни JSON с ключами kind, space, visibleSide, supportSurface, front ([[x,y],[x,y],[x,y],[x,y]]) и wheels (массив объектов с ключами side, bbox, rubber, attachment, floor). Для unresolved верни только kind и reason.':'Вызови только '+operation+'.',
      batch?'Обработай каждый снимок отдельно. Верни список {"observations":[{"image":номер исходного снимка,"observation":результат для этого снимка}]}. Сохраняй номера исходных снимков.':'',
    ].join('\n') },
    { role:'user',content:[
      {type:'text',text:'Запрос: '+input.text+'\nСохранённый корпус: '+[body.width,body.height,body.depth].join(' × ')+
        ' мм. Ящиков: '+body.drawers+'.'},
      ...photos.flatMap(({source,shown,upload})=>[{type:'text',text:'Новый снимок №'+source.index+' показан целиком. Приложение '+shown.width+' × '+shown.height+' пикселей.'},imageContent(upload)]),
    ]},
  ];
  const response=await ctx.call({session:ctx.session,deadline:ctx.deadline,retryConnection:false,messages,
    tools:go?[]:[batch?batchTool:tool],...(go ? {jsonObject:true,recovery:{reasoningEffort:'low' as const},
      outputValidator:{operation,validate:(message:ProviderMessage)=>decodeViews(message,go,ids).size>0}} : {forceTool:operation}),
  },'detail','split');
  return decodeViews(response,go,ids);
}

async function checkView(photo:Prepared,reading:Reading,body:Target):Promise<Located> {
  if(reading.kind==='unresolved')return {reason:reading.reason};
  const guide=sourceGuide(reading,photo.source.fingerprint!,photo.shown);
  if(!guide)return {reason:'casters-cropped' as const};
  return readGuidedCasterView(Buffer.from(photo.source.image.data,'base64'),guide,body);
}

/** Keep each original's identity and evidence even when a neighbouring view is occluded or unreadable. */
export async function readNewMountedCasterPhotos(input:WebTurnInput,sources:readonly CasterSource[],body:Target,context?:StepContext) {
  const results=new Map<number,Located>();
  const ctx=context??createStepContext(input.modelId,input.sessionId??randomUUID(),Infinity,input.onActivity);
  async function inspect(photos:Prepared[],retryMissing=true):Promise<void> {
    if(!photos.length)return;
    let evidence=new Map<number,Reading>();
    try{evidence=await locate(input,photos,body,ctx);}
    catch(error){
      if(photos.length>1&&(isProviderInputLimit(error)||isProviderError(error)&&error.code==='PROVIDER_OUTPUT_LIMIT')){
        const split=Math.ceil(photos.length/2);
        await inspect(photos.slice(0,split),retryMissing);await inspect(photos.slice(split),retryMissing);return;
      }
      if(!(isProviderError(error)&&error.code==='MODEL_INVALID'||error instanceof SyntaxError||error instanceof z.ZodError))throw error;
    }
    const missing:Prepared[]=[];
    for(const photo of photos){
      const reading=evidence.get(photo.source.index);
      if(!reading){missing.push(photo);continue;}
      await saveTurnCheckpoint(photo.key,reading);
      results.set(photo.source.index,await checkView(photo,reading,body));
    }
    if(retryMissing&&photos.length>1&&missing.length<photos.length)await inspect(missing,false);
    else for(const photo of missing)results.set(photo.source.index,{reason:'unreadable'});
  }
  let group:Prepared[]=[];
  for(const source of sources){
    if(!source.fingerprint){results.set(source.index,{reason:'unreadable'});continue;}
    const key=checkpointKey(operation,'original-frame-v1',source.hash,input.modelId,input.text,body);
    const photo=await prepare(source,key).catch(()=>undefined);
    if(!photo){results.set(source.index,{reason:'unreadable'});continue;}
    const cached=readTurnCheckpoint(key,observation);
    if(cached){results.set(source.index,await checkView(photo,cached,body));continue;}
    const next=[...group,photo].map(row=>row.upload);
    if(group.length&&!referencesFitInline({images:next},next.map((_,i)=>i+1))) {await inspect(group);group=[];}
    group.push(photo);
  }
  await inspect(group);
  return results;
}

export async function readNewMountedCasterPhoto(input:WebTurnInput,source:CasterSource,body:Target,context?:StepContext) {
  return (await readNewMountedCasterPhotos(input,[source],body,context)).get(source.index)!;
}
