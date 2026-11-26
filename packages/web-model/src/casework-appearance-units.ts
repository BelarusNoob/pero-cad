import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { FastPerception } from './fast-perception.js';
import type { FastCaseworkView } from './fast-casework.js';
import type { ProviderMessage } from './go.js';
import { isProviderError, isProviderInputLimit } from './model-limit.js';
import type { StepContext } from './model-steps.js';
import type { WebTurnInput } from './planner.js';
import { imageContent } from './reference-context.js';
import { checkpointKey, readTurnCheckpoint, saveTurnCheckpoint } from './validated-step-cache.js';

type Block=FastPerception['blocks'][number];
type Box=Block['bbox'];
type Face=Block['faces'][number];
const cover=(boxes:readonly Box[]):Box=>[Math.min(...boxes.map(b=>b[0])),Math.min(...boxes.map(b=>b[1])),
  Math.max(...boxes.map(b=>b[2])),Math.max(...boxes.map(b=>b[3]))];
const overlap=(a:Box,b:Box)=>Math.max(0,Math.min(a[2],b[2])-Math.max(a[0],b[0]));
const w=(b:Box)=>b[2]-b[0], h=(b:Box)=>b[3]-b[1];

/** Reconcile facade groups with independently dimensioned cabinets on the drawing. */
export function restorePhotographicUnits(layout:FastPerception, widths:readonly number[]):FastPerception|undefined {
  if(layout.blocks.length===widths.length)return layout;
  if(layout.blocks.length>widths.length)return foldObservedSections(layout,widths);
  if(layout.blocks.length!==1||widths.length<2||widths.length>8)return;
  const [body]=layout.blocks;
  if(body.faces.length<widths.length*2)return;
  const groups:Face[][]=[];
  const tolerance=Math.max(6,w(body.bbox)*.028);
  let right=-1;
  for(const face of [...body.faces].sort((a,b)=>a.bbox[0]-b.bbox[0])){
    if(face.bbox[0]>right+tolerance||!groups.length)groups.push([]);
    groups.at(-1)!.push(face);right=Math.max(right,face.bbox[2]);
  }
  if(groups.length!==widths.length)return;
  const zones=groups.map(group=>cover(group.map(face=>face.bbox)));
  const scales=zones.map((zone,i)=>w(zone)/widths[i]);
  if(zones.some(zone=>h(zone)<h(body.bbox)*.55)||Math.max(...scales)>Math.min(...scales)*1.48)return;
  const assigned=new Map<string,number>();
  for(const item of layout.accessories){
    const scores=zones.map(zone=>overlap(item.bbox,zone)/w(item.bbox));
    const best=scores.indexOf(Math.max(...scores));
    if(scores[best]<.63||scores.some((share,i)=>i!==best&&share>.24))return;
    assigned.set(item.id,best);
  }
  const blocks=groups.map((faces,i):Block=>{
    const attached=layout.accessories.filter(item=>assigned.get(item.id)===i);
    const bbox=cover([zones[i],...attached.map(item=>item.bbox)]);
    return {id:body.id.slice(0,26)+'-'+(i+1),kind:body.kind,name:body.name,faces,bbox};
  });
  const accessories=layout.accessories.map(item=>({...item,parentId:item.parentId===body.id?blocks[assigned.get(item.id)!].id:item.parentId}));
  return {...layout,blocks,accessories};
}

function bboxArea(box:Box){return w(box)*h(box);}
function sharesBox(a:Box,b:Box){return overlap(a,b)*Math.max(0,Math.min(a[3],b[3])-Math.max(a[1],b[1]))/Math.min(bboxArea(a),bboxArea(b));}

function canBelongTo(body:Block, section:Block) {
  return !(body===section || section.dimensions || section.profiledFront || section.drawerBank || section.shelfGrid ||
    section.frontCorners?.round || !body.faces.length || !section.faces.length ||
    body.mounting?.support && section.mounting?.support && body.mounting.support!=='unknown' &&
      section.mounting.support!=='unknown' && body.mounting.support!==section.mounting.support);
}

function enclosesSection(body:Block, section:Block) {
  if(!canBelongTo(body,section))return false;
  // A separate product photographed inside an opening does not share the parent cabinet's frontage.
  const box=body.bbox, inner=section.bbox;
  if(bboxArea(inner)>.80*bboxArea(box) || sharesBox(box,inner)<.98) return false;
  const flushX=[0,2].some(i=>Math.abs(box[i]-inner[i])<=Math.max(2,w(box)*.025));
  const flushY=[1,3].some(i=>Math.abs(box[i]-inner[i])<=Math.max(2,h(box)*.025));
  return flushX && flushY && section.faces.every(face=>sharesBox(face.bbox,inner)>=.95 &&
    body.faces.every(existing=>sharesBox(face.bbox,existing.bbox)<.20));
}

function mergeSections(layout:FastPerception, roots:readonly Block[], owners:ReadonlyMap<string,Block>):FastPerception|undefined {
  const blocks:Block[]=[];
  for(const root of roots) {
    const children=layout.blocks.filter(block=>owners.get(block.id)===root);
    if(!children.length){blocks.push(root);continue;}
    const faces=[...root.faces];
    const pockets=[...root.pockets??[]];
    for(const child of children){
      if(child.faces.some(face=>faces.some(prior=>sharesBox(prior.bbox,face.bbox)>=.20)) ||
        child.pockets?.some(pocket=>pockets.some(prior=>prior.id===pocket.id)))return;
      faces.push(...child.faces);
      pockets.push(...child.pockets??[]);
    }
    blocks.push({...root,faces,...(pockets.length&&{pockets})});
  }
  return {...layout,blocks,accessories:layout.accessories.map(item=>{
    const owner=owners.get(item.parentId);
    return owner?{...item,parentId:owner.id}:item;
  })};
}

function coherentRoots(layout:FastPerception,owners:ReadonlyMap<string,Block>,widths:readonly number[]) {
  const roots=layout.blocks.filter(block=>!owners.has(block.id)).sort((a,b)=>a.bbox[0]-b.bbox[0]);
  if(roots.length!==widths.length || [...owners.values()].some(root=>owners.has(root.id)) ||
     roots.some((root,i)=>i>0 && overlap(root.bbox,roots[i-1].bbox)>.10*Math.min(w(root.bbox),w(roots[i-1].bbox))))return;
  const scales=roots.map((root,i)=>w(root.bbox)/widths[i]);
  if(Math.max(...scales)>Math.min(...scales)*1.45)return;
  return roots;
}

function foldObservedSections(layout:FastPerception, widths:readonly number[]):FastPerception|undefined {
  if(!widths.length || widths.some(size=>!Number.isFinite(size)||size<=0))return;
  const owners=new Map<string,Block>();
  for(const section of layout.blocks) {
    const possible=layout.blocks.filter(body=>enclosesSection(body,section));
    if(possible.length>1)return;
    if(possible.length)owners.set(section.id,possible[0]);
  }
  const roots=coherentRoots(layout,owners,widths);
  return roots&&mergeSections(layout,roots,owners);
}

const operation='furniture_reconcile_casework_units';
const id=z.string().trim().min(1).max(32);
const coordinate=z.number().int().min(0).max(1000);
const point=z.tuple([coordinate,coordinate]);
const ownership=z.discriminatedUnion('status',[
  z.object({status:z.literal('associated'),sections:z.array(z.object({sectionId:id,ownerId:id,
    edge:z.tuple([point,point])}).strict()).min(1).max(24)}).strict(),
  z.object({status:z.literal('unresolved'),sectionId:id.optional(),reason:z.enum(['independent','unclear'])}).strict(),
]);
type DrawingUnits=readonly FastCaseworkView[];
type Join=z.infer<typeof ownership>;

function coverage(inner:Box,outer:Box) {
  return overlap(inner,outer)*Math.max(0,Math.min(inner[3],outer[3])-Math.max(inner[1],outer[1]))/bboxArea(inner);
}

function possibleOwner(body:Block,section:Block) {
  if(!canBelongTo(body,section) || coverage(section.bbox,body.bbox)<.93 ||
    bboxArea(section.bbox)>bboxArea(body.bbox)*.85) return false;
  const elevation=section.mounting?.floorElevationMm;
  if(elevation!==undefined&&elevation!==body.mounting?.floorElevationMm)return false;
  return section.faces.every(face=>coverage(face.bbox,section.bbox)>=.95&&coverage(face.bbox,body.bbox)>=.91);
}

function edgeIsShared([a,b]:[[number,number],[number,number]],child:Box,owner:Box) {
  const axis=Math.abs(a[0]-b[0])>=Math.abs(a[1]-b[1])?0:1;
  const normal=1-axis, span=child[axis+2]-child[axis], thickness=child[normal+2]-child[normal];
  const margin=Math.max(4,Math.min(20,thickness*.08));
  return Math.abs(a[axis]-b[axis])>=Math.max(8,span*.36)&&
    [child[normal],child[normal+2]].some(edge=>[a,b].every(p=>Math.abs(p[normal]-edge)<=margin))&&
    [a,b].every(p=>p[axis]>=child[axis]-margin&&p[axis]<=child[axis+2]+margin&&
      p.every((value,i)=>value>=owner[i]-margin&&value<=owner[i+2]+margin));
}

function verifiedOwnership(layout:FastPerception,views:DrawingUnits,observed:Extract<Join,{status:'associated'}>) {
  if(observed.sections.length!==layout.blocks.length-views.length)return;
  const byId=new Map(layout.blocks.map(block=>[block.id,block]));
  const owners=new Map<string,Block>();
  for(const {sectionId,ownerId,edge} of observed.sections){
    const section=byId.get(sectionId), owner=byId.get(ownerId);
    if(!section||!owner||owners.has(sectionId)||!possibleOwner(owner,section)||!edgeIsShared(edge,section.bbox,owner.bbox))return;
    owners.set(sectionId,owner);
  }
  const roots=coherentRoots(layout,owners,views.map(view=>view.widthMm));
  if(!roots)return;
  if(roots.some(({dimensions},i)=>dimensions&&(
    dimensions.sourceImage!==undefined&&dimensions.sourceImage!==views[i].image ||
    dimensions.widthMm!==undefined&&Math.abs(dimensions.widthMm-views[i].widthMm)>.2 ||
    dimensions.heightMm!==undefined&&Math.abs(dimensions.heightMm-views[i].heightMm)>.2 ||
    dimensions.depthMm!==undefined&&views[i].depthMm!==undefined&&Math.abs(dimensions.depthMm-views[i].depthMm!)>.2)))return;
  const heights=roots.map((root,i)=>h(root.bbox)/views[i].heightMm);
  if(Math.max(...heights)>Math.min(...heights)*1.45)return;
  return mergeSections(layout,roots,owners);
}

function unitQuestion(layout:FastPerception,views:DrawingUnits,observed?:Join) {
  const sizes=views.map(view=>[view.widthMm,view.heightMm,view.depthMm].filter(value=>value!==undefined).join(' × ')+' мм');
  const known='На чертеже '+(views.length===1?'подписан корпус ':'слева направо подписаны корпуса ')+sizes.join(' и ')+'. ';
  const physical=[...layout.blocks].sort((a,b)=>a.bbox[0]+a.bbox[2]-b.bbox[0]-b.bbox[2]);
  const focusId=observed?.status==='unresolved'?observed.sectionId:observed?.sections[0]?.sectionId;
  const focus=physical.findIndex(block=>block.id===focusId);
  if(focus<0)return known+'Отметьте на общем виде, где заканчиваются эти корпуса и к какому относится лишняя секция.';
  const place=focus===0?'слева':focus===physical.length-1?'справа':'в средней части';
  if(observed?.status==='unresolved'&&observed.reason==='independent')
    return known+'Отдельный блок '+place+' нужно включить в модель? Если да, укажите его размеры.';
  return known+(views.length===1?'Секция '+place+' входит в этот корпус на общем виде?':
    'К какому из них относится секция '+place+' на общем виде?')+' Если она отдельная, укажите её размеры.';
}

function readOwnership(message:ProviderMessage) {
  const content=message.content?.trim()??'';
  const fenced=/^\x60\x60\x60(?:json)?\s*([\s\S]+?)\s*\x60\x60\x60$/iu.exec(content);
  return ownership.parse(JSON.parse(fenced?.[1]??content));
}

/** Recheck only the affiliation of already observed sections on their original visual frame. */
export async function reviewPhotographicUnitOwnership(input:Pick<WebTurnInput,'images'|'text'|'modelId'>,layout:FastPerception,
  views:DrawingUnits,ctx:StepContext):Promise<{layout:FastPerception}|{question:string}> {
  const image=input.images[layout.visualImage-1],sheet=views[0]?.image;
  const validSheet=sheet!==undefined&&layout.sources.some(source=>source.image===sheet&&source.role==='drawing')&&
    views.every(view=>view.image===sheet&&view.widthMm>0&&view.heightMm>0);
  if(!image||!validSheet||layout.blocks.length<=views.length||
    !layout.sources.some(source=>source.image===layout.visualImage&&source.role==='appearance'))return {question:unitQuestion(layout,views)};
  const facts={
    drawingImage:sheet,originalImage:layout.visualImage,
    dimensions:views.map(({widthMm,heightMm,depthMm})=>({widthMm,heightMm,depthMm})),
    blocks:layout.blocks.map(({id,bbox,kind,dimensions,mounting,faces})=>({id,bbox,kind,dimensions,
      support:mounting?.support,fields:faces.map(({kind,bbox,count})=>({kind,bbox,count}))})),
  };
  const hash=image.contentHash??createHash('sha256').update(image.data).digest('hex');
  const key=checkpointKey(operation,'ownership-v1',input.modelId,input.text,hash,facts);
  let observed=readTurnCheckpoint(key,ownership);
  if(!observed){
    try{
      ctx.report?.({stage:'detail',title:'Сверяю границы отдельных корпусов на общем виде'});
      const reply=await ctx.call({session:ctx.session,deadline:ctx.deadline,retryConnection:false,tools:[],
        jsonObject:true,recovery:{reasoningEffort:'low'},outputValidator:{operation,validate:message=>!!readOwnership(message)},
        messages:[{role:'system',content:[
          'Операция '+operation+'. На одном чертеже подписаны независимые корпуса слева направо. На общем виде больше распознанных блоков.',
          'Оцени только принадлежность уже размеченных блоков. Вложенная секция должна быть частью непрерывного собственного корпуса. Проверь видимый край её соединения с этой оболочкой. Отдельное изделие, даже стоящее в нише другого, не становится секцией.',
          'Не меняй фасады, размеры, материалы и границы. Если все лишние блоки доказанно вложены, верни один объект {"status":"associated","sections":[{"sectionId":"...","ownerId":"...","edge":[[x,y],[x,y]]}]}.',
          'sectionId и ownerId — существующие идентификаторы из задания. edge — видимый соединяющий участок вдоль края секции, не точка в середине. Координаты целые, 0…1000 по ширине и высоте полного кадра.',
          'Если виден независимый блок или край не различим, ответ {"status":"unresolved","sectionId":"...","reason":"independent" или "unclear"}. Не добавляй новый блок и не отбрасывай существующий.',
        ].join('\n')},{role:'user',content:[
          {type:'text',text:'Задание: '+input.text+'\nПодписанные габариты и уже прочитанные области:\n'+JSON.stringify(facts)},
          imageContent(image),
        ]}],
      },'detail','split');
      observed=readOwnership(reply);
      await saveTurnCheckpoint(key,observed);
    }catch(error){
      if(!(error instanceof z.ZodError||error instanceof SyntaxError||isProviderError(error)&&error.code==='MODEL_INVALID'||
        isProviderInputLimit(error)))throw error;
    }
  }
  const result=observed?.status==='associated'?verifiedOwnership(layout,views,observed):undefined;
  return result?{layout:result}:{question:unitQuestion(layout,views,observed)};
}

export function addObservedUnits(previous:FastPerception, additional:FastPerception, count:number):FastPerception|undefined {
  if(previous.visualImage!==additional.visualImage||previous.blocks.length+additional.blocks.length!==count||
    additional.blocks.some(block=>previous.blocks.some(base=>sharesBox(block.bbox,base.bbox)>.22)))return;
  const taken = new Set([...previous.blocks,...previous.accessories].map(item=>item.id)), rename=new Map<string,string>();
  for(const item of [...additional.blocks,...additional.accessories]){
    let id=item.id;
    for(let i=2;taken.has(id);i++)id=item.id.slice(0,26)+'-'+i;
    taken.add(id);rename.set(item.id,id);
  }
  return {...previous,blocks:[...previous.blocks,...additional.blocks.map(item=>({...item,id:rename.get(item.id)!}))],
    accessories:[...previous.accessories,...additional.accessories.map(item=>({...item,id:rename.get(item.id)!,parentId:rename.get(item.parentId)!}))]};
}
