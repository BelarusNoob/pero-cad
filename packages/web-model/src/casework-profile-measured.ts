import { createHash } from 'node:crypto';
import { z } from 'zod';
import { facadeQuadSchema, locatedProfiledFrontSchema, profiledFrontPartsSchema, type ProfiledFront } from './casework-front-relief.js';
import { profiledRunnerCount } from './casework-profile-construction.js';
import { signedRings } from './casework-profile-perception.js';
import { measuredRepeatedRelief, registerReliefPlane } from './casework-relief-optics.js';
import { readCaseworkMountDatum } from './casework-mount-datum.js';
import { readConstructionInstructions } from './construction-evidence.js';
import { explicitEnvelope } from './dimensions.js';
import { facadeLinePlanes, facadeSearchWindow } from './facade-line-plane.js';
import { fastPerceptionSchema, type FastImageSize, type FastPerception } from './fast-perception.js';
import type { FastSources } from './fast-sources.js';
import type { ProviderMessage } from './go.js';
import type { StepContext } from './model-steps.js';
import { isProviderError } from './model-limit.js';
import type { WebTurnInput } from './planner.js';
import { parseProviderJson } from './provider-json.js';
import { rectifyReferencePlane } from './reference-detail.js';
import { verifiedReferenceCounts } from './reference-intent.js';
import { imageContent } from './reference-context.js';
import { checkpointKey, readTurnCheckpoint, saveTurnCheckpoint } from './validated-step-cache.js';

type Options = { roles?: FastPerception['sources']; prior?: FastPerception; authored: string };
type Point = [number, number];
type Box = FastPerception['blocks'][number]['bbox'];
const operation = 'furniture_read_profile_visual_facts';
const relief = profiledFrontPartsSchema.shape.relief.unwrap().pick({style:true,corners:true});
const pull = profiledFrontPartsSchema.shape.pull.unwrap();
const facts = z.discriminatedUnion('status', [
  z.object({status:z.literal('row'),kind:z.enum(['drawers','doors']),...relief.shape,pull:pull.nullable()}).strict(),
  z.object({status:z.literal('other')}).strict(),
]);
const savedResult = z.object({layout:fastPerceptionSchema,details:locatedProfiledFrontSchema});
const spans = (box:Box) => [box[2]-box[0],box[3]-box[1]];
const area = (box:Box) => (box[2]-box[0])*(box[3]-box[1]);
const overlap = (a:Box,b:Box) => Math.max(0,Math.min(a[2],b[2])-Math.max(a[0],b[0]))*
  Math.max(0,Math.min(a[3],b[3])-Math.max(a[1],b[1]));
const unsupported = /(?<!\p{L})(?:два|две|оба|обе|все|несколько|комплект)\s+(?:подвесн\p{L}*\s+)?(?:корпус|издели|тумб|консол|комод|шкаф|предмет)\p{L}*|открыт\p{L}*\s+ниш|отдельн\p{L}*\s+(?:секци|накладк|панел|полк|столешниц)|фальш[- ]?панел|неподвижн\p{L}*\s+(?:панел|накладк|фасад)|смешан\p{L}*\s+(?:фасад|отделк)|\b(?:fixed\s+fascia|open\s+niche)\b/iu;
const includesLighting = /подсветк|светильник|\bLED\b/iu;
const addressedFinish=/(?<!\p{L})(?:лев|прав|верхн|нижн)\p{L}*\s+(?:фасад|створк|двер|ящик)\p{L}*[^.!?\n]{0,38}(?:эмал|краск|цвет|шпон|отделк)|(?:разн|чередующ)\p{L}*\s+(?:цвет|покрыти|материал|отделк)\p{L}*/iu;
const noHandle=/(?:без\s+(?:(?:накладн|выступающ)\p{L}*\s+)?ручек|ручк\p{L}*\s+не\s+(?:нужн|стави|предусматр))/iu;
const selectedHandle=/(?:ручк\p{L}*\s*(?:[:—–-]\s*|\s+)(?:на\s+выбор|накладн|латун|деревян|металлическ)|(?:накладн|выступающ)\p{L}*\s+ручк)/iu;

function bbox(plane:readonly Point[],size:FastImageSize):Box {
  return [Math.min(...plane.map(([x])=>x)),Math.min(...plane.map(([,y])=>y)),
    Math.max(...plane.map(([x])=>x)),Math.max(...plane.map(([,y])=>y))]
    .map((v,i)=>Math.max(0,Math.min(1000,Math.round(v*1000/(i%2?size.height:size.width))))) as Box;
}

function searchWindows(size:FastImageSize,aspect:number,known?:Box) {
  // Image-space search bands follow the approximate aspect from the signed width
  // and height. Neither the window nor the camera supplies a cabinet dimension.
  const h=Math.min(620,Math.max(160,2000*size.width/(size.height*aspect)));
  const trials=Math.ceil((1000-h)/(h*.52))+1;
  const bands=Array.from({length:trials},(_,index):Box=>{
    const y=Math.min(1000-h,index*h*.52);
    return [0,y,1000,y+h];
  }).filter(box=>!known||overlap(box,known)>area(known)*.48);
  return [...new Map([...(known?[known]:[]),...bands].map(box=>{
    const window=facadeSearchWindow(box);
    return [window.join(','),window];
  })).values()];
}

async function locateProfiledRow(bytes:Buffer,size:FastImageSize,kind:ProfiledFront['kind'],count:number,
  aspect:number,known?:Box) {
  const measured:{plane:Point[];box:Box;arrangement:'x'|'y';rings:number;insetRatio?:number;stepRatio?:number}[]=[];
  const examine=async(proposed:Point[], snap=true)=>{
    const plane=snap?await registerReliefPlane(bytes,proposed,size)??proposed:proposed;
    if(plane.some(([x,y])=>x<0||y<0||x>size.width||y>size.height))return;
    const box=bbox(plane,size), [w,h]=spans(box);
    if(known&&overlap(box,known)<area(box)*.87||w*size.width<82_000||h*size.height<34_000)return;
    const width=((plane[1][0]-plane[0][0])+(plane[2][0]-plane[3][0]))/2;
    const height=((plane[3][1]-plane[0][1])+(plane[2][1]-plane[1][1]))/2;
    if(width<aspect*height*.46||width>aspect*height*1.65)return;
    const normalized=plane.map(([x,y]):Point=>[x*1000/size.width,y*1000/size.height]);
    const flat=await rectifyReferencePlane(bytes,normalized);
    if(!flat)return;
    for(const arrangement of (kind==='doors'?['x'] as const:['x','y'] as const)){
      const reading=await measuredRepeatedRelief(flat,{count,arrangement});
      if(reading)measured.push({plane,box,arrangement,...reading});
    }
  };
  for(const window of searchWindows(size,aspect,known)){
    const planes=await facadeLinePlanes(bytes,window,size);
    for(const proposed of planes)await examine(proposed);
  }
  if(known&&!measured.length){
    const [l,t,r,b]=known.map((v,i)=>v*(i%2?size.height:size.width)/1000);
    await examine([[l,t],[r,t],[r,b],[l,b]],false);
  }
  const [chosen,...others]=measured;
  if(!chosen||others.some(other=>other.arrangement!==chosen.arrangement||other.rings!==chosen.rings||
    overlap(chosen.box,other.box)<Math.min(area(chosen.box),area(other.box))*.74))return;
  return measured.sort((a,b)=>Number(Boolean(b.insetRatio&&b.stepRatio))-Number(Boolean(a.insetRatio&&a.stepRatio)))[0];
}

/** One narrow evidence read for a signed, optically verified homogeneous row. */
export async function readMeasuredProfiledCasework(input:WebTurnInput,sources:FastSources,ctx:StepContext,
  options:Options):Promise<z.infer<typeof savedResult>|undefined> {
  const {authored,prior}=options;
  const roles=options.roles??prior?.sources;
  const images=roles?.filter(role=>role.role==='appearance');
  if(!roles||roles.length!==input.images.length||images?.length!==1||roles.some(role=>!['appearance','specification'].includes(role.role))||
    sources.views.length||unsupported.test(authored)||includesLighting.test(authored)||addressedFinish.test(authored))return;
  const image=images[0].image, source=input.images[image-1], size=sources.sizes[image-1];
  const {width,height,depth}=explicitEnvelope(input.text), datum=readCaseworkMountDatum(authored);
  if(!source||!size||!width||!height||!depth||!datum||datum.axis==='hardware'||readConstructionInstructions(authored).mounting?.support!=='wall')return;
  const signed=verifiedReferenceCounts(authored), drawers=signed.drawers??profiledRunnerCount(authored), doors=signed.doors;
  const kind=drawers&&!doors?'drawers':doors&&!drawers?'doors':undefined;
  const count=kind==='drawers'?drawers:doors;
  if(!kind||count===undefined||count<2||count>6)return;
  const family=kind==='drawers'?'drawer':'door';
  const previous=prior?.blocks[0], oldFaces=previous?.faces.filter(face=>face.kind===family)??[];
  if(prior&&(prior.blocks.length!==1||prior.visualImage!==image||prior.blocks[0].pockets?.length||
    prior.blocks[0].frontCorners||prior.blocks[0].faces.some(face=>face.kind!==family&&
      !(face.kind==='fixed'&&['top','side','bottom'].includes(face.surface??'')))||
    oldFaces.reduce((sum,face)=>sum+(face.count??1),0)!==count||new Set(oldFaces.map(face=>face.finish).filter(Boolean)).size>1))return;
  const requiredRings=signedRings(authored);
  const requestedPull=!noHandle.test(authored)&&(selectedHandle.test(authored)||oldFaces.some(face=>face.pull&&
    (['bar','knob'].includes(face.pull.kind)||face.pull.kind==='edge'&&face.pull.bbox)));
  const previousDetail=previous?.profiledFront;
  if(prior&&previousDetail?.image===image&&previousDetail.ringEvidence==='rectified-image'&&
    previousDetail.features.count===count&&previousDetail.features.kind===kind&&(!requestedPull||previousDetail.features.pull)&&
    (requiredRings===undefined||previousDetail.features.relief.rings===requiredRings))return {layout:prior,details:previousDetail};
  const originalHash=source.contentHash??createHash('sha256').update(source.data).digest('hex');
  const key=checkpointKey(operation,originalHash,roles,input.modelId,authored,prior,'profile-row-optics-v1');
  const cached=readTurnCheckpoint(key,savedResult);
  if(cached)return cached;
  const bytes=Buffer.from(source.data,'base64');
  const registered=await locateProfiledRow(bytes,size,kind,count,width/height,prior?.blocks[0].bbox).catch(()=>undefined);
  if(!registered||requiredRings!==undefined&&requiredRings!==registered.rings)return;
  const quad=facadeQuadSchema.safeParse(registered.plane);
  if(!quad.success)return;
  if(prior?.accessories.some(part=>overlap(part.bbox,registered.box)>=Math.min(area(part.bbox),area(registered.box))*.15))return;
  ctx.report?.({stage:'detail',title:'Проверяю видимые профиль и ручки на измеренном ряду фасадов'});
  const decode=(message:ProviderMessage)=>facts.parse(parseProviderJson(message.content));
  let visual:z.infer<typeof facts>;
  try{
    visual=decode(await ctx.call({session:ctx.session,deadline:ctx.deadline,tools:[],jsonObject:true,retryConnection:false,
      outputValidator:{operation,validate:message=>Boolean(decode(message))},
      messages:[{role:'system',content:'Операция '+operation+'. Проверь один отмеченный корпус на исходном фото. '+
        'Ответи JSON {status:"row",kind:"drawers"|"doors",style:"stepped"|"v-groove"|"cove",corners:"square"|"rounded",pull:null или '+
        '{kind:"bar"|"knob",section:"round"|"rectangular",orientation:"horizontal"|"vertical",lengthRatio:длина относительно стороны одного фасада,finish:"brass"|"steel"|"black"|"wood"|"unclear"}}. '+
        'Pull:null означает видимое отсутствие наружных ручек. Если отдельные фасады или отделка различаются, есть соседняя неподвижная часть на том же корпусе, '+
        'кромки корпуса изогнуты, место неоднозначно или признак скрыт, ответи {status:"other"}. Размеры и пояса уже считаны с пикселей.'},
        {role:'user',content:[{type:'text',text:'Лицевая плоскость в пикселях '+JSON.stringify(quad.data)+'. Отдельных полей '+count+'.'},imageContent(source)]}],
    },'detail','split'));
  }catch(error){
    if(error instanceof z.ZodError||error instanceof SyntaxError||isProviderError(error)&&error.code==='MODEL_INVALID')return;
    throw error;
  }
  if(visual.status!=='row'||visual.kind!==kind||requestedPull&&!visual.pull)return;
  const details=locatedProfiledFrontSchema.parse({image,facadeQuad:quad.data,ringEvidence:'rectified-image',
    regions:[registered.box.map((v,i)=>Math.round(v*(i%2?size.height:size.width)/1000))],features:{kind,count,arrangement:registered.arrangement,
      relief:{rings:registered.rings,style:visual.style,corners:visual.corners,insetRatio:registered.insetRatio,stepRatio:registered.stepRatio},
      ...(visual.pull&&{pull:visual.pull}),basis:'Замкнутые пояса и отдельные швы зарегистрированы на исходном изображении.'}});
  const layout=prior??fastPerceptionSchema.parse({visualImage:image,sources:roles,accessories:[],blocks:[{id:'profiled-case',kind:'cabinet',
    bbox:registered.box,mounting:{support:'wall',evidence:'brief'},faces:[{kind:family,count,repeat:registered.arrangement,bbox:registered.box}]}]});
  const result={layout,details};
  await saveTurnCheckpoint(key,result);
  return result;
}
