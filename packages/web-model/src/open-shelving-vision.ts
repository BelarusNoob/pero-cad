import { z } from 'zod';
import { openShelvingSchema, type OpenShelving } from './open-shelving-definition.js';
import type { FastPerception } from './fast-perception.js';
import type { WebTurnInput } from './planner.js';
import type { ProviderMessage } from './go.js';
import type { StepContext } from './model-steps.js';
import { imageContent } from './reference-context.js';
import { rectifyMeasuredFace } from './facade-line-plane.js';
import { explicitEnvelope } from './dimensions.js';
import { compileFastCasework } from './fast-casework.js';
import type { FastSources } from './fast-sources.js';
import type { WebTurnResult } from './planner.js';
import { isProviderError } from './model-limit.js';

type Face = FastPerception['blocks'][number]['faces'][number];
const units=z.number().min(1).max(40).int();
const coord=z.number().min(0).max(1000);
const detailSchema=z.object({
  rows:z.array(z.object({cells:units, lower:coord, widths:z.array(z.number().positive()).optional()})).min(1).max(40),
  thickness:z.object({side:coord,top:coord,shelf:coord,divider:coord,plinth:coord}).partial().optional(),
  back:z.enum(['panel','open','unknown']).catch('unknown'), tone:z.enum(['dark','light-wood','natural-wood','white','other']).catch('other'),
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
    const content=answer.content?.trim().replace(/^\x60\x60\x60(?:json)?\s*/iu,'').replace(/\s*\x60\x60\x60$/u,'');
    const raw=unwrap(JSON.parse(content??'')) as Record<string,unknown>;
    const rows=raw.rows??raw.bands;
    if(!Array.isArray(rows))return;
    const records=rows.map((item:Record<string,unknown>)=>({cells:item.cells??item.count??item.openings??item.compartments,
      lower:item.lower??item.bottom??item.end,widths:item.widths}));
    const d=detailSchema.parse({...raw,rows:records});
    const end=d.rows.at(-1)!.lower, scale=end<=1?1:end<=100 && end>=95?100:1000;
    // Optional stock thickness estimates may be absent or ambiguous. The CAD material supplies a nominal thickness.
    const thickness=(n?:number,maximum=.15)=>n!==undefined && n/scale<=maximum ? n/scale : 0;
    return openShelvingSchema.parse({rows:d.rows.map((row,i)=>{
      let spans=row.widths?.length===row.cells?row.widths:Array(row.cells).fill(1) as number[];
      const sum=spans.reduce((a,b)=>a+b,0);let prefix=0;
      return { bottom:i===d.rows.length-1?1:row.lower/scale,dividers:spans.slice(0,-1).map(w=>(prefix+=w)/sum)};
    }),sideFraction:thickness(d.thickness?.side,.22),endFraction:thickness(d.thickness?.top,.22),shelfFraction:thickness(d.thickness?.shelf),
      verticalFraction:thickness(d.thickness?.divider),baseFraction:thickness(d.thickness?.plinth,.25),tone:d.tone??'other',
      back:d.back!=='open',backObserved:d.back==='open'||d.back==='panel'});
  } catch { return; }
}

export function needsOpenShelfReading(layout:FastPerception) {
  const [block]=layout.blocks;
  return layout.blocks.length===1 && block?.faces.length>0 && block.faces.every(f=>f.kind==='open') &&
    block.faces.some(f=>(f.count??1)>1) && !layout.accessories.some(a=>['seat','slats','hooks','mirror','light'].includes(a.kind));
}

export async function readOpenShelfStructure(input:WebTurnInput,layout:FastPerception,ctx:StepContext,
  frontQuad?:[number,number][],size?:{width:number;height:number}, observedBacking?:'panel'|'through'|'unclear'):Promise<FastPerception> {
  const image=input.images[layout.visualImage-1]; if(!image)return layout;
  const normalized=frontQuad&&size?frontQuad.map(([x,y]):[number,number]=>[x/size.width*1000,y/size.height*1000]):undefined;
  const crop=normalized && await rectifyMeasuredFace(Buffer.from(image.data,'base64'),normalized);
  const system='Рассмотри конструкцию открытого стеллажа на общем изображении и фрагменте. Сверху вниз считай только настоящие горизонтальные полки. '+
    'В каждом ярусе считай все физические открытые ячейки между стойками, включая пустые и заполненные вещами. Корешки книг, коробки и предметы внутри — содержимое ячеек. '+
    'Высоту и ширину сравнивай в плоскости передних торцов с поправкой на перспективу. Верни один короткий JSON. '+
    'rows — сверху вниз, для каждого {cells: число ячеек, lower: отметка середины нижней полки в тысячных чистой высоты сверху (у последнего ряда 1000), widths?: относительные ширины ячеек, только при явно неравных ширинах}. '+
    'thickness: {side,top,shelf,divider,plinth} — видимые толщина внешней боковины и вертикальной стойки в тысячных ширины, '+
    'толщина верха, внутренней полки и высота цоколя в тысячных высоты. При отсутствии цоколя 0. '+
    'back=panel, если за содержимым видна сплошная задняя поверхность изделия; open только если сквозь открытые ячейки действительно просматривается комната; иначе unknown. tone: dark|light-wood|natural-wood|white|other.';
  ctx.report?.({stage:'detail',title:'Различаю полки и вертикальные стойки открытых ячеек'});
  const messages=[{role:'system',content:system},{role:'user',content:[{type:'text',text:input.text}, imageContent(image),
      ...(crop?[{type:'text',text:'Увеличенная лицевая область из того же кадра.'},{type:'image_url',image_url:{url:'data:image/png;base64,'+crop.toString('base64')}}]:[])]}],
    request=(retry:boolean)=>ctx.call({session:ctx.session,deadline:ctx.deadline,tools:[],jsonObject:true,recovery:{reasoningEffort:'low'},
      messages:retry?[...messages,{role:'user',content:'Уточни только количество настоящих ячеек и высоту каждого ряда сверху вниз: {"rows":[{"cells":ЧИСЛО,"lower":ОТМЕТКА}]} . Отметки увеличиваются до 1000; последний ряд заканчивается на 1000. Остальные сведения можешь пропустить.'}]:messages,
      outputValidator:{operation:'furniture_read_open_shelves',validate:m=>!!readShelfRows(m)}},'detail','split');
  let answer:ProviderMessage;
  try{answer=await request(false);}catch(e){if(!isProviderError(e)||e.code!=='MODEL_INVALID')throw e;answer=await request(true);}
  const shelfGrid=readShelfRows(answer); if(!shelfGrid)throw Error('Не удалось установить расположение полок.');
  if(!shelfGrid.back && observedBacking && observedBacking!=='through'){
    shelfGrid.back=true;
    shelfGrid.backObserved=observedBacking==='panel';
  }
  const first=layout.blocks[0];
  const faces:Face[]=[];
  let top=0;
  for(const row of shelfGrid.rows){
    const low=top; top=row.bottom;const stops=[0,...row.dividers,1], [l,t,r,b]=first.bbox;
    for(let i=1;i<stops.length;i++)faces.push({kind:'open',openingCell:true,bbox:[Math.round(l+(r-l)*stops[i-1]),Math.round(t+(b-t)*low),
      Math.round(l+(r-l)*stops[i]),Math.round(t+(b-t)*top)]});
  }
  return {...layout,blocks:[{...first,shelfGrid,faces}],accessories:layout.accessories.filter(a=>!['shelf','panel'].includes(a.kind))};
}

/** A named shelving unit has a single low-cost overview. The second read examines the shelf edges, not movable contents. */
export async function designNamedOpenShelf(input:WebTurnInput,sources:FastSources,ctx:StepContext):Promise<WebTurnResult|undefined> {
  if(input.current||!input.images.length||sources.views.length||!/стеллаж|bookcase|bookshelf|open\s+shelving/iu.test(input.text)||
    /с\s+(?:двер|ящик|фасад)|с\s+закрыт|застекл|витрин/iu.test(input.text)) return;
  const {width,height,depth}=explicitEnvelope(input.text);
  if(!width||!height||!depth)return;
  const candidates=input.images.map((_,i)=>i).filter(i=>sources.roles[i]!=='specification'&&sources.roles[i]!=='detail');
  if(candidates.length!==1)return;
  const i=candidates[0],pic=input.images[i];
  const readOverview=(m:ProviderMessage)=>{
    try {
      const raw=JSON.parse((m.content??'').trim().replace(/^\x60\x60\x60(?:json)?\s*/iu,'').replace(/\s*\x60\x60\x60$/u,''));
      const kind=raw.kind??raw.type;if(!['open','mixed','other'].includes(kind))return;
      const q=z.array(z.tuple([coord,coord])).length(4).safeParse(unwrap(raw.quad));
      const backing=['panel','through','unclear'].includes(raw.back)?raw.back as 'panel'|'through'|'unclear':'unclear';
      return {kind,quad:q.success?q.data:undefined,backing};
    }catch{return;}
  };
  ctx.report?.({stage:'reference',title:'Определяю лицевую плоскость стеллажа и тип его секций'});
  const msg=await ctx.call({session:ctx.session,deadline:ctx.deadline,tools:[],jsonObject:true,recovery:{reasoningEffort:'low'},
    messages:[{role:'system',content:'Найди именно заказанное изделие. Верни JSON: kind="open" для открытого стеллажа, "mixed" если есть реальные дверцы/выдвижные ящики, "other" для другого изделия. Книги и коробки в ячейках являются содержимым. quad — четыре угла всей передней плоскости корпуса, сверху слева по часовой стрелке, в координатах 0..1000 всего изображения. back="through" только если сквозь заднюю сторону явно видны элементы комнаты, "panel" при видимой задней стенке, иначе "unclear".'},{role:'user',content:[{type:'text',text:input.text},imageContent(pic)]}],
    outputValidator:{operation:'furniture_locate_shelving',validate:m=>!!readOverview(m)}},'reference','split');
  const overview=readOverview(msg);
  if(overview?.kind!=='open')return;
  const q=overview.quad;
  const bbox:Face['bbox']=q?[Math.min(...q.map(p=>p[0])),Math.min(...q.map(p=>p[1])),Math.max(...q.map(p=>p[0])),Math.max(...q.map(p=>p[1]))]:[0,0,1000,1000];
  const size=sources.sizes[i];
  const layout=await readOpenShelfStructure(input,{visualImage:i+1,sources:input.images.map((_,k)=>({image:k+1,role:k===i?'appearance':'specification'})),
    blocks:[{id:'shelving',kind:'cabinet',name:'Стеллаж',bbox,dimensions:{widthMm:width,heightMm:height,depthMm:depth},faces:[{kind:'open',bbox}]}],
    accessories:[]},ctx,q?.map(([x,y])=>[x*size.width/1000,y*size.height/1000]),size,overview.backing);
  const block=layout.blocks[0], grid=block.shelfGrid!;
  const caseworkSource={layout,brief:input.text,requestText:input.text,notes:sources.notes,views:sources.views,depthDatum:'closed-panels' as const};
  const built=compileFastCasework(caseworkSource);
  const counts=grid.rows.map(r=>r.dividers.length+1);
  return {kind:'propose',execution:'fast-casework',spec:built.spec,caseworkSource,
    text:'Стеллаж '+[width,height,depth].join(' × ')+' мм. Ячеек в рядах сверху вниз — '+counts.join(', ')+'.'};
}
