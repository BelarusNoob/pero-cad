import { z } from 'zod';
import { openShelvingSchema, type OpenShelving } from './open-shelving-definition.js';
import type { FastPerception } from './fast-perception.js';
import type { WebTurnInput } from './planner.js';
import type { ProviderMessage } from './go.js';
import type { StepContext } from './model-steps.js';
import { imageContent } from './reference-context.js';
import { rectifyMeasuredFace } from './facade-line-plane.js';
import { isPhotoQuad, type PhotoQuad } from './photo-dimension-perception.js';
import { refineOpenShelfPhoto } from './open-shelving-optics.js';
import { explicitEnvelope } from './dimensions.js';
import { compileFastCasework } from './fast-casework.js';
import type { FastSources } from './fast-sources.js';
import type { WebTurnResult } from './planner.js';
import { isProviderError } from './model-limit.js';
import { parseProviderJson } from './provider-json.js';

type Face = FastPerception['blocks'][number]['faces'][number];
const units=z.number().min(1).max(40).int();
const coord=z.number().min(0).max(1000);
const shelfItem=String.raw`(?:яч[её](?:ек|йк\p{L}*)|секци\p{L}*|секций|отделени\p{L}*|стой(?:к\p{L}*|ек)|перегород(?:к\p{L}*|ок)|разделител\p{L}*|пол(?:ок|к\p{L}*)|(?:cells?|cubbies|bays?|dividers?|shelves|uprights?))(?!\p{L})`;
const shelfQuantity=String.raw`(?:\d+|од(?:ин|на|ну|но)|дв[ае]|три|четыре|пять|шесть|семь|восемь|девять|десять|one|two|three|four|five|six|seven|eight|nine|ten)`;
const shelfExclusion=String.raw`(?:без|исключи\p{L}*|убер\p{L}*|убрат\p{L}*|удал\p{L}*|не\s+(?:добав\p{L}*|став\p{L}*|устанавл\p{L}*)|without|omit|remove)`;
const authoredTopology=new RegExp(String.raw`(?<!\p{L})(?:${shelfQuantity}\s+(?:[\p{L}-]+\s+){0,2}${shelfItem}|${shelfItem}\s*(?:[:=–—]|по\s+)\s*${shelfQuantity}|${shelfExclusion}\s+(?:[\p{L}-]+\s+){0,3}${shelfItem}|${shelfItem}\s+${shelfExclusion}(?!\p{L}))`,'iu');
const tone=z.enum(['dark','light-wood','natural-wood','white','other']);
const compactSchema=z.object({cells:z.array(units).min(2).max(40),tone});
const detailSchema=z.object({
  rows:z.array(z.object({cells:units, lower:coord, widths:z.array(z.number().positive()).optional()})).min(1).max(40),
  thickness:z.object({side:coord,top:coord,shelf:coord,divider:coord,plinth:coord,plinthSetback:coord}).partial().optional(),
  back:z.enum(['panel','open','unknown']).catch('unknown'), tone:tone.catch('other'),
});
function unwrap(v:unknown):unknown {
  if(Array.isArray(v))return v.map(unwrap);
  if(v&&typeof v==='object')return Object.fromEntries(Object.entries(v).map(([k,value])=>[k,unwrap(value)]));
  if(typeof v!=='string')return v;
  if(/^\s*[\[{]/u.test(v)){try{return unwrap(JSON.parse(v));}catch{return v;}}
  return /^\s*\d+(?:[.,]\d+)?\s*$/u.test(v)?Number(v.replace(',','.')):v;
}
export function readShelfRows(answer:ProviderMessage):OpenShelving|undefined {
  try {
    const raw=unwrap(parseProviderJson(answer.content)) as Record<string,unknown>;
    const rows=raw.rows??raw.bands;
    if(!Array.isArray(rows))return;
    const records=rows.map((item:Record<string,unknown>)=>({cells:item.cells??item.count??item.openings??item.compartments,
      lower:item.lower??item.bottom??item.end,widths:item.widths}));
    const d=detailSchema.parse({...raw,rows:records});
    const end=d.rows.at(-1)!.lower, scale=end<=1?1:end<=100 && end>=95?100:1000;
    // Optional stock thickness estimates may be absent or ambiguous. The CAD material supplies a nominal thickness.
    const thickness=(n?:number,maximum=.15)=>{
      const fraction=n===undefined?0:n<1?n:n/scale;
      return fraction<=maximum?fraction:0;
    };
    return openShelvingSchema.parse({rows:d.rows.map((row,i)=>{
      let spans=row.widths?.length===row.cells?row.widths:Array(row.cells).fill(1) as number[];
      const sum=spans.reduce((a,b)=>a+b,0);let prefix=0;
      return { bottom:i===d.rows.length-1?1:row.lower/scale,dividers:spans.slice(0,-1).map(w=>(prefix+=w)/sum)};
    }),sideFraction:thickness(d.thickness?.side,.22),endFraction:thickness(d.thickness?.top,.22),shelfFraction:thickness(d.thickness?.shelf),
      verticalFraction:thickness(d.thickness?.divider),baseFraction:thickness(d.thickness?.plinth,.25),tone:d.tone??'other',
      ...(d.thickness?.plinthSetback!==undefined && {baseSetbackFraction:thickness(d.thickness.plinthSetback,.35)}),
      back:d.back!=='open',backObserved:d.back==='open'||d.back==='panel'});
  } catch { return; }
}

export function needsOpenShelfReading(layout:FastPerception) {
  const [block]=layout.blocks;
  return layout.blocks.length===1 && block?.faces.length>0 && block.faces.every(f=>f.kind==='open') &&
    block.faces.some(f=>(f.count??1)>1) && !layout.accessories.some(a=>['seat','slats','hooks','mirror','light'].includes(a.kind));
}

type ImageSize = {width:number;height:number};

function shelfPoints(value:unknown,size:ImageSize,space?:unknown):PhotoQuad|undefined {
  const point=z.tuple([z.number().finite().nonnegative(),z.number().finite().nonnegative()]);
  const unpacked=unwrap(value);
  const object=unpacked&&typeof unpacked==='object'&&!Array.isArray(unpacked)?unpacked as Record<string,unknown>:undefined;
  const corners=object?['topLeft','topRight','bottomRight','bottomLeft'].map(name=>
    object[name]??object[name.replace(/[A-Z]/gu,letter=>'_'+letter.toLowerCase())]):unpacked;
  const points=Array.isArray(corners)?corners.map(p=>p&&typeof p==='object'&&'x' in p&&'y' in p?[p.x,p.y]:p):corners;
  const quad=z.tuple([point,point,point,point]).safeParse(points);
  if(!quad.success||size.width<=0||size.height<=0)return;
  const pixels=space==='pixels'||space==='native'||space==='px'||
    (space!=='normalized'&&quad.data.some(p=>p.some(n=>n>1000)));
  const normalized=quad.data.map(([x,y]):[number,number]=>pixels?[1000*x/size.width,1000*y/size.height]:[x,y]) as PhotoQuad;
  if(normalized.every(p=>p.every(n=>n<=1000)))return normalized;
}

function orderedShelfQuad(normalized:PhotoQuad):PhotoQuad|undefined {
  const [a,b,c,d]=normalized;
  if(!isPhotoQuad(normalized)||b[0]<=a[0]||c[0]<=d[0]||d[1]<=a[1]||c[1]<=b[1]||
    (b[0]+c[0]-a[0]-d[0])*.5<90||(c[1]+d[1]-a[1]-b[1])*.5<65)return;
  return normalized;
}

/** Optical coordinates refer to the uploaded frame, including its actual pixel dimensions. */
export function normalizedShelfQuad(value:unknown,size:ImageSize,space?:unknown):PhotoQuad|undefined {
  const points=shelfPoints(value,size,space);
  return points&&orderedShelfQuad(points);
}

type RecordValue = Record<string,unknown>;
const objectRecord = (value:unknown):RecordValue|undefined =>
  value&&typeof value==='object'&&!Array.isArray(value)?value as RecordValue:undefined;

function shelfFrameRecords(raw:RecordValue) {
  return [raw,...['front','frontFace','front_face','body','carcass','unit','overview','frame','product']
    .flatMap(field=>{const child=objectRecord(raw[field]);return child?[child]:[];})];
}

export function locateShelfFront(raw:RecordValue,size:ImageSize) {
  for(const section of shelfFrameRecords(raw)){
    const space=section.coordinateSpace??section.units??raw.coordinateSpace??raw.units;
    for(const candidate of [section.frontQuad,section.front_quad,section.quad]){
      const normalized=normalizedShelfQuad(candidate,size,space);
      if(normalized)return normalized;
    }
  }
}

const rectangle=z.tuple([z.number(),z.number(),z.number(),z.number()]);
const explicitSpace=(space:unknown)=>typeof space==='string'&&['pixels','native','px','normalized'].includes(space);

/** Partial observations locate the item only. A repaired frame must pass the complete optical check before it can drive CAD. */
export function recoverShelfFront(raw:RecordValue,size:ImageSize,image:number) {
  if((raw.kind??raw.type)!=='open')return;
  const frames=shelfFrameRecords(raw);
  if(frames.some(section=>section.kind==='mixed'||section.clipped===true||section.cropped===true||
    [section.framing,section.status].some(value=>typeof value==='string'&&/crop|partial|obscur|unclear|unknown|unresolved/iu.test(value))||
    [section.image,section.visualImage].some(source=>source!==undefined&&source!==image)))return;
  const found:{quad:PhotoQuad;kind:'corners'|'box'}[]=[];
  for(const section of frames){
    const space=section.coordinateSpace??section.units??raw.coordinateSpace??raw.units;
    if(space!==undefined&&!explicitSpace(space))return;
    for(const rawCorners of [section.frontQuad,section.front_quad,section.quad]){
      const value=unwrap(rawCorners);
      // Named corner claims carry their own orientation. Do not silently reorder them.
      if(objectRecord(value))return;
      if(!Array.isArray(value))continue;
      if(value.some(point=>{const record=objectRecord(point);return record&&['corner','label','name','position'].some(key=>key in record);}))return;
      const points=shelfPoints(value,size,space);
      if(!points||(!explicitSpace(space)&&!value.flatMap(p=>Array.isArray(p)?p:[]).some(n=>typeof n==='number'&&n>1000)))continue;
      const [a,b,c,d]=[...points].sort((a,b)=>a[1]-b[1]);
      if(c[1]-b[1]<.30*(d[1]-a[1]))return;
      const [tl,tr]=a[0]<=b[0]?[a,b]:[b,a], [bl,br]=c[0]<=d[0]?[c,d]:[d,c];
      const quad=orderedShelfQuad([tl,tr,br,bl]);
      if(!quad)return;
      found.push({quad,kind:'corners'});
    }
    for(const rawBox of [section.bbox,section.bounds,section.frontQuad,section.front_quad,section.quad]){
      const value=unwrap(rawBox), labelled=objectRecord(value);
      const parsed=rectangle.safeParse(labelled?[labelled.left,labelled.top,labelled.right,labelled.bottom]:value);
      if(!parsed.success||!explicitSpace(space)&&!parsed.data.some(n=>n>1000))continue;
      const [l,t,r,b]=parsed.data;
      const quad=normalizedShelfQuad([[l,t],[r,t],[r,b],[l,b]],size,space);
      if(!quad)return;
      found.push({quad,kind:'box'});
    }
  }
  const winner=found.find(candidate=>candidate.kind==='corners')??found[0];
  if(!winner||winner.quad.some(point=>point.some(value=>value<5||value>995)))return;
  const envelope=boundsOfQuad(winner.quad);
  if(found.some(other=>boundsOfQuad(other.quad).some((v,i)=>Math.abs(v-envelope[i])>1)||
    other.kind==='corners'&&other.quad.some((point,i)=>point.some((v,axis)=>Math.abs(v-winner.quad[i][axis])>1))))return;
  return winner.quad;
}

export async function readOpenShelfStructure(input:WebTurnInput,layout:FastPerception,ctx:StepContext,
  frontQuad?:[number,number][],size?:{width:number;height:number}, observedBacking?:'panel'|'through'|'unclear'):Promise<FastPerception> {
  const image=input.images[layout.visualImage-1]; if(!image)return layout;
  const normalized=frontQuad&&size?normalizedShelfQuad(frontQuad,size,'pixels'):undefined;
  const original=normalized&&Buffer.from(image.data,'base64');
  const crop=normalized&&original&&await rectifyMeasuredFace(original,normalized).catch(()=>undefined);
  const authored=authoredTopology.test(input.text);
  const system='Рассмотри конструкцию открытого стеллажа на общем изображении и фрагменте. Сверху вниз считай только настоящие горизонтальные полки. '+
    'В каждом ярусе считай все физические открытые ячейки между стойками, включая пустые и заполненные вещами. Корешки книг, коробки и предметы внутри — содержимое ячеек. '+
    'Высоту и ширину сравнивай в плоскости передних торцов с поправкой на перспективу. Верни один короткий JSON. '+
    'rows — сверху вниз, для каждого {cells: число ячеек, lower: отметка середины нижней полки в тысячных чистой высоты сверху (у последнего ряда 1000), widths?: относительные ширины ячеек, только при явно неравных ширинах}. '+
    'thickness: {side,top,shelf,divider,plinth} — видимые толщина внешней боковины и вертикальной стойки в тысячных ширины, '+
    'толщина верха, внутренней полки и высота цоколя в тысячных высоты. При отсутствии цоколя 0. Только если у цоколя видна ступенька в глубину, укажи plinthSetback в тысячных глубины. '+
    'back=panel, если за содержимым видна сплошная задняя поверхность изделия; open только если сквозь открытые ячейки действительно просматривается комната; иначе unknown. tone: dark|light-wood|natural-wood|white|other.'+
    (authored?' Сохрани заданные числа и явно исключённые стойки в схеме rows. Используй фото для остальных пропорций.':'');
  ctx.report?.({stage:'detail',title:'Различаю полки и вертикальные стойки открытых ячеек'});
  const messages=[{role:'system',content:system},{role:'user',content:[{type:'text',text:input.text}, imageContent(image),
      ...(crop?[{type:'text',text:'Увеличенная лицевая область из того же кадра.'},{type:'image_url',image_url:{url:'data:image/png;base64,'+crop.toString('base64')}}]:[])]}],
    request=(retry:boolean)=>ctx.call({session:ctx.session,deadline:ctx.deadline,tools:[],jsonObject:true,
      messages:retry?[...messages,{role:'user',content:'Уточни только количество настоящих ячеек и высоту каждого ряда сверху вниз: {"rows":[{"cells":ЧИСЛО,"lower":ОТМЕТКА}]} . Отметки увеличиваются до 1000; последний ряд заканчивается на 1000. Остальные сведения можешь пропустить.'}]:messages,
      outputValidator:{operation:'furniture_read_open_shelves',validate:m=>!!readShelfRows(m)}},'detail','split');
  let answer:ProviderMessage;
  try{answer=await request(false);}catch(e){if(!isProviderError(e)||e.code!=='MODEL_INVALID')throw e;answer=await request(true);}
  const estimated=readShelfRows(answer); if(!estimated)throw Error('Не удалось установить расположение полок.');
  const measured=!authored&&normalized&&original?await refineOpenShelfPhoto(original,normalized,estimated).catch(()=>undefined):undefined;
  const shelfGrid=measured?.grid??estimated;
  if(!shelfGrid.back && observedBacking && observedBacking!=='through'){
    shelfGrid.back=true;
    shelfGrid.backObserved=observedBacking==='panel';
  }
  return layoutWithShelfGrid(layout,shelfGrid,measured&&boundsOfQuad(measured.quad));
}

function layoutWithShelfGrid(layout:FastPerception,shelfGrid:OpenShelving,bbox=layout.blocks[0].bbox):FastPerception {
  const first=layout.blocks[0];
  const faces:Face[]=[];
  let top=0;
  for(const row of shelfGrid.rows){
    const low=top; top=row.bottom;const stops=[0,...row.dividers,1], [l,t,r,b]=bbox;
    for(let i=1;i<stops.length;i++)faces.push({kind:'open',openingCell:true,bbox:[Math.round(l+(r-l)*stops[i-1]),Math.round(t+(b-t)*low),
      Math.round(l+(r-l)*stops[i]),Math.round(t+(b-t)*top)]});
  }
  return {...layout,blocks:[{...first,bbox,shelfGrid,faces}],accessories:layout.accessories.filter(a=>!['shelf','panel'].includes(a.kind))};
}

function boundsOfQuad(quad:PhotoQuad):Face['bbox'] {
  const xs=quad.map(p=>p[0]),ys=quad.map(p=>p[1]);
  const clamp=(n:number)=>Math.min(1000,Math.max(0,Math.round(n)));
  return [clamp(Math.min(...xs)),clamp(Math.min(...ys)),clamp(Math.max(...xs)),clamp(Math.max(...ys))];
}

/** Read physical row membership on the overview and measure the board positions in the photographed front plane. */
export async function designNamedOpenShelf(input:WebTurnInput,sources:FastSources,ctx:StepContext):Promise<WebTurnResult|undefined> {
  if(input.current||!input.images.length||sources.views.length||!/стеллаж|bookcase|bookshelf|open\s+shelving/iu.test(input.text)||
    /с\s+(?:двер|ящик|фасад)|с\s+закрыт|застекл|витрин/iu.test(input.text)) return;
  const {width,height,depth}=explicitEnvelope(input.text);
  if(!width||!height||!depth)return;
  const candidates=input.images.map((_,i)=>i).filter(i=>sources.roles[i]!=='specification'&&sources.roles[i]!=='detail');
  if(candidates.length!==1)return;
  const i=candidates[0],pic=input.images[i],size=sources.sizes[i];
  const documented=sources.notes.filter(note=>note.role==='specification'&&note.transcribed&&!note.needsOriginal)
    .flatMap(note=>[...note.requirements,...note.layout].filter(line=>authoredTopology.test(line)));
  const detailInput=documented.length?{...input,text:[input.text,...documented].join('\n')}:input;
  const canMeasure=!authoredTopology.test(detailInput.text);
  const readOverview=(m:ProviderMessage)=>{
    try {
      const raw=objectRecord(unwrap(parseProviderJson(m.content)));
      if(!raw)return;
      const kind=raw.kind??raw.type;
      if(kind!=='open'&&kind!=='mixed'&&kind!=='other')return;
      const quad=locateShelfFront(raw,size);
      const back=raw.back??objectRecord(raw.body)?.back??objectRecord(raw.unit)?.backPanel;
      const backing:'panel'|'through'|'unclear'=back==='panel'||back==='through'?back:'unclear';
      const rows=compactSchema.safeParse(raw);
      const partial=kind==='open'&&!quad&&canMeasure&&rows.success ? recoverShelfFront(raw,size,i+1) : undefined;
      return {kind,quad:quad??partial,partial:!!partial,backing,rows:rows.success?rows.data:undefined};
    }catch{return;}
  };
  ctx.report?.({stage:'reference',title:'Определяю лицевую плоскость стеллажа и тип его секций'});
  const locate=(repair:boolean)=>ctx.call({session:ctx.session,deadline:ctx.deadline,tools:[],jsonObject:true,
    ...(repair&&{visualRead:'review' as const}),
    messages:[{role:'system',content:'Верни один JSON о заказанном изделии. kind="open" для открытого стеллажа, "mixed" при дверцах или ящиках, "other" для другого изделия. '+
      'quad — четыре пары [x,y] передних углов корпуса, от верхнего левого по часовой стрелке. Включи цоколь до пола. coordinateSpace="pixels". '+
      'Для полного вида добавь cells: число открытых ячеек в каждом ряду сверху вниз. Ряд без стойки даёт 1. Считай пустые ячейки и ячейки с вещами. '+
      'Книги и коробки являются содержимым. При обрезанном крае или неразличимом ряде пропусти cells. Доли и толщины не нужны. '+
      'back="through" только при сквозном обзоре комнаты, "panel" при видимой задней стенке, иначе "unclear". tone: dark|light-wood|natural-wood|white|other.'+
      (repair?' Сверь только четыре передних угла. Для kind="open" quad обязателен в корне.':'')},
      {role:'user',content:[{type:'text',text:input.text+'\nИсходная сетка фото: '+size.width+' × '+size.height+' пикселей.'},imageContent(pic)]}],
    outputValidator:{operation:'furniture_locate_shelving',validate:m=>{
      const observed=readOverview(m);
      return !!observed&&(observed.kind!=='open'||!!observed.quad);
    }}},'reference','split');
  const build=(layout:FastPerception):WebTurnResult=>{
    const caseworkSource={layout,brief:input.text,requestText:input.text,notes:sources.notes,views:sources.views,depthDatum:'closed-panels' as const};
    const built=compileFastCasework(caseworkSource);
    const counts=layout.blocks[0].shelfGrid!.rows.map(r=>r.dividers.length+1);
    return {kind:'propose',execution:'fast-casework',spec:built.spec,caseworkSource,
      text:'Стеллаж '+[width,height,depth].join(' × ')+' мм. Ячеек в рядах сверху вниз — '+counts.join(', ')+'.'};
  };
  for(const repair of [false,true]){
    let msg:ProviderMessage;
    try{msg=await locate(repair);}catch(error){
      if(!isProviderError(error)||error.code!=='MODEL_INVALID')throw error;
      continue;
    }
    const overview=readOverview(msg);
    if(overview?.kind!=='open'||!overview.quad)return;
    const q=overview.quad, bbox=boundsOfQuad(q);
    const initial:FastPerception={visualImage:i+1,sources:input.images.map((_,k)=>({image:k+1,role:k===i?'appearance':'specification'})),
      blocks:[{id:'shelving',kind:'cabinet',name:'Стеллаж',bbox,dimensions:{widthMm:width,heightMm:height,depthMm:depth},faces:[{kind:'open',bbox}]}],
      accessories:[]};
    if(overview.rows&&canMeasure){
      const {cells,tone}=overview.rows;
      // These evenly indexed placeholders encode only the requested count. The measured mode never uses their coordinates.
      const hint:OpenShelving={rows:cells.map((count,row)=>({bottom:(row+1)/cells.length,
        dividers:Array.from({length:count-1},(_,i)=>(i+1)/count)})),sideFraction:0,endFraction:0,verticalFraction:0,
        shelfFraction:0,baseFraction:0,tone,back:overview.backing!=='through',backObserved:overview.backing!=='unclear'};
      const measured=await refineOpenShelfPhoto(Buffer.from(pic.data,'base64'),q,hint,{requireComplete:true,recoverDividerCounts:true}).catch(()=>undefined);
      if(measured){
        try{return build(layoutWithShelfGrid(initial,measured.grid,boundsOfQuad(measured.quad)));}
        catch(error){if(!(error instanceof z.ZodError)&&!(isProviderError(error)&&error.code==='MODEL_INVALID'))throw error;}
      }
    }
    if(overview.partial)continue;
    return build(await readOpenShelfStructure(detailInput,initial,ctx,q.map(([x,y])=>[x*size.width/1000,y*size.height/1000]),size,overview.backing));
  }
}
