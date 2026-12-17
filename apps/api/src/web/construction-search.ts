import type { FastifyInstance, FastifyRequest } from 'fastify';
import { readFile, stat } from 'node:fs/promises';
import { z } from 'zod';
import { constructionTerms } from '../../../../packages/web-model/src/construction-library.js';
import { searchConstructions, type ConstructionCard } from '../../../../packages/web-model/src/construction-search.js';
import { WebError } from './types.js';
import { panelLayout } from '../../../../packages/web-model/src/construction-reuse.js';
import { userEnvelope } from '../../../../packages/web-model/src/product-parameters.js';

const key=z.string().regex(/^[0-9a-f]{20}$/);
const term=z.string().refine(value=>constructionTerms.has(value));
const mm=z.number().finite().nonnegative();
const count=z.number().int().nonnegative();
const cardSchema=z.object({
  id:key,source:key,kind:z.enum(['skp','b3d']),scope:z.enum(['component','model','assembly']),
  family:term,completed:z.boolean(),materialized:z.boolean().optional(),coverage:z.enum(['partial','panels']),
  width:mm,height:mm,depth:mm,examples:count.positive(),pattern:key,
  materials:z.array(term),tags:z.array(term),boxes:z.array(z.object({
    min:z.array(mm).length(3),max:z.array(mm).length(3),thickness:mm,role:term,stock:term,
    rectangular:z.boolean(),edges:count,cuts:count,
  }).strict()).min(1),
}).strict();
const indexSchema=z.object({version:z.literal(1),cards:z.array(cardSchema)}).strict();
let cache: {path:string;modified:number;size:number;items:ConstructionCard[]} | undefined;

export async function constructionIndex():Promise<ConstructionCard[]> {
  const path=process.env.PERO_CONSTRUCTION_INDEX;
  if(!path)throw new WebError(503,'Каталог конструкций не подключён.');
  try {
    const file=await stat(path);
    if(!file.isFile()||file.size>64*1024*1024)throw Error('Размер каталога');
    if(cache?.path===path&&cache.modified===file.mtimeMs&&cache.size===file.size)return cache.items;
    const items=indexSchema.parse(JSON.parse(await readFile(path,'utf8'))).cards;
    if(new Set(items.map(item=>item.id)).size!==items.length)throw Error('Повтор карточки');
    cache={path,modified:file.mtimeMs,size:file.size,items};
    return items;
  }catch{throw new WebError(503,'Не удалось проверить индекс конструкций.');}
}

const usable=new WeakMap<ConstructionCard,boolean>();
export function canReuse(card:ConstructionCard) {
  if(!usable.has(card)){
    try { panelLayout(card,card); usable.set(card,true); }
    catch { usable.set(card,false); }
  }
  return usable.get(card)!;
}

export async function suggestions(text:string) {
  if(!process.env.PERO_CONSTRUCTION_INDEX)return [];
  let list:ConstructionCard[];
  try { list=await constructionIndex(); } catch { return []; }
  const words=text.toLowerCase().match(/[а-яё]+/giu)??[];
  const terms=[...constructionTerms].filter(word=>word.length>=4&&words.some(w=>w.startsWith(word.toLowerCase().slice(0,4))));
  const sizes=userEnvelope(text);
  if(!terms.length&&!Object.keys(sizes).length)return [];
  const options=list.filter(c=>canReuse(c) && (!terms.length || terms.some(t=>c.family===t || c.tags.includes(t))));
  const seen=new Set<string>();
  return searchConstructions(options,sizes).filter(c=>{
    if(seen.has(c.pattern))return false;
    seen.add(c.pattern);return true;
  }).slice(0,3).map(({id,family,width,height,depth,boxes})=>({
    id,label:family+' · '+[width,height,depth].join(' × ')+' мм',
    reason:'Из завершённого изделия, проверены стыки. Панелей в узле '+boxes.length+'.',
  }));
}

const positive=z.coerce.number().positive().finite().optional();
const filters=z.object({
  q:z.string().trim().max(200).optional(),scope:z.enum(['component','model','assembly']).optional(),
  width:positive,height:positive,depth:positive,thickness:positive,
  completed:z.literal('1').optional(),reusable:z.literal('1').optional(),offset:z.coerce.number().int().nonnegative().default(0),
}).strict();

export function registerConstructionSearch(app:FastifyInstance,requireOwner:(request:FastifyRequest)=>Promise<string>) {
  const path='/cad/planner/knowledge';
  app.get(path,async(request,reply)=>{
    await requireOwner(request);
    reply.header('Cache-Control','private, no-store');
    const query=filters.safeParse(request.query);
    if(!query.success)throw new WebError(422,'Проверьте параметры поиска.');
    const {q,scope,offset,completed,reusable,...dimensions}=query.data;
    const list=searchConstructions((await constructionIndex()).filter(item=>
      (!scope||scope===item.scope)&&(!completed||item.completed)&&(!reusable||canReuse(item))),{...dimensions,query:q});
    const items=list.slice(offset,offset+20).map(({boxes,...item})=>({...item,parts:boxes.length}));
    return {items,total:list.length};
  });
  app.get<{Params:{id:string}}>(path+'/:id',async(request,reply)=>{
    await requireOwner(request);
    reply.header('Cache-Control','private, no-store');
    const card=(await constructionIndex()).find(item=>item.id===request.params.id);
    if(!card)throw new WebError(404,'Карточка не найдена.');
    return {card,canReuse:canReuse(card)};
  });
}
