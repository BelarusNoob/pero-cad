import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { UsageLedger } from '../usage/ledger.js';
import { expenseCsv, summarize } from '../usage/report.js';
import type { Expense } from '../usage/types.js';

type Service={
  pool: Pool;
  authorize:(request:FastifyRequest)=>Promise<{workspaceId:string;userId:string;admin:boolean}|null>;
  origin:string;
};

const key=z.string().min(1).max(255);
const timestamp=z.string().datetime().transform(value=>new Date(value));
const filters=z.object({
  from:timestamp.optional(),until:timestamp.optional(),userId:key.optional(),itemId:key.optional(),
  model:key.optional(),provider:key.optional(),
}).strict().refine(q=>!q.from||!q.until||q.from<q.until);
const uuid=z.string().uuid();
type Item={title:string;revisions:Map<string,number>};
type Link={item_id:string;title:string|null;revision_id:string|null;revision_no:number};

// Одна и та же редакция может упоминаться в нескольких ответах.
// Нумерация совпадает с историей студии по первому завершённому ходу.
const linksSql=`
  WITH initial AS (
    SELECT DISTINCT ON (item_id) item_id,
        left(coalesce(event->'input'->>'text',event->>'text'),90) AS title
    FROM studio_session_events
    WHERE workspace_id=$1 AND item_id=ANY($2::text[]) AND event->>'kind'='input'
    ORDER BY item_id,seq
  ), editions AS (
    SELECT item_id,event->>'revisionId' AS revision_id,min(seq) AS first_seq
    FROM studio_session_events
    WHERE workspace_id=$1 AND item_id=ANY($2::text[]) AND event->>'kind'='end'
      AND event->>'status'='completed' AND event->>'ref' IS NOT NULL AND event->>'revisionId' IS NOT NULL
    GROUP BY item_id,event->>'revisionId'
  )
  SELECT initial.item_id,title,revision_id,
    (row_number() OVER (PARTITION BY initial.item_id ORDER BY first_seq))::int AS revision_no
  FROM initial LEFT JOIN editions USING(item_id)`;

async function itemsFor(pool:Pool,workspace:string,ids:(string|null)[]){
  const items=new Map<string,Item>();
  if(!ids.length)return items;
  const {rows}=await pool.query<Link>(linksSql,[workspace,ids.filter(id=>id!==null)]);
  for(const row of rows){
    if(!uuid.safeParse(row.item_id).success)continue;
    const item=items.get(row.item_id)??{
      title:row.title?.trim().replace(/\s+/gu,' ')||'Изделие по фото',revisions:new Map<string,number>(),
    };
    if(uuid.safeParse(row.revision_id).success && row.revision_id)item.revisions.set(row.revision_id,row.revision_no);
    items.set(row.item_id,item);
  }
  return items;
}

function totals(rows:Expense[]){
  const total=summarize(rows).total;
  const known=rows.filter(row=>row.usage!==null);
  const unknownUsage=rows.length-known.length;
  // Пропуски не должны скрывать расход остальных запросов. Полностью неизвестные суммы остаются пустыми.
  const counted=unknownUsage && known.length?summarize(known).total:total;
  return {...total,unknownUsage,tokens:counted.tokens,started:rows.filter(r=>r.status==='started').length};
}

const modelKey=(r:Expense)=>JSON.stringify([r.provider,r.actualModel??r.model]);
function summary(rows:Expense[],period:Expense[],items:Map<string,Item>){
  function label(key:string|null){
    const item=key?items.get(key):undefined;
    return {
      title:key===null?'Служебные вызовы':item?.title??'Архивное изделие',
      available:!!item,
    };
  }
  function model(r:Expense){return {provider:r.provider,key:r.actualModel??r.model};}
  function group(key:(r:Expense)=>string|null){
    const groups=new Map<string|null,Expense[]>();
    for(const row of rows){
      const id=key(row);
      const current=groups.get(id);
      if(current)current.push(row);
      else groups.set(id,[row]);
    }
    return Array.from(groups.values(),values=>({row:values[0],stats:totals(values)}));
  }
  return {
    total:totals(rows),
    byUser:group(r=>r.userId).map(({row,stats})=>({key:row.userId,...stats})),
    byModel:group(modelKey).map(({row,stats})=>({...model(row),...stats})),
    byItem:group(r=>r.itemId).map(({row,stats})=>({key:row.itemId,...label(row.itemId),...stats})),
    byRevision:group(r=>JSON.stringify([r.itemId,r.revisionId])).map(({row:r,stats})=>{
      const number=r.itemId && r.revisionId ? items.get(r.itemId)?.revisions.get(r.revisionId)??null : null;
      return {key:r.revisionId,itemId:r.itemId,title:label(r.itemId).title,number,available:number!==null,...stats};
    }),
    options:{
      users:[...new Set(period.map(r=>r.userId))].sort(),
      models:Array.from(new Map(period.map(r=>[modelKey(r),model(r)])).values()),
      items:Array.from(new Set(period.map(r=>r.itemId).filter(id=>id!==null)),key=>({key,...label(key)})),
    },
  };
}

export function registerExpenses(app:FastifyInstance,service:Service):void{
  const {pool,authorize,origin}=service;
  const base=new URL(origin);
  if(!['https:','http:'].includes(base.protocol)||base.username||base.password||/[?#]/.test(origin))
    throw new Error('Для ссылок на редакции нужен адрес студии.');
  if(!base.pathname.endsWith('/'))base.pathname+='/';
  const ledger=new UsageLedger(pool);
  for(const csv of [false,true]){
    app.get('/studio-api/expenses'+(csv?'.csv':''),async(request,reply)=>{
      reply.header('Cache-Control','private, no-store');
      try{
        const principal=await authorize(request);
        if(!principal?.admin)return reply.code(403).send({error:'Расходы доступны администратору.'});
        const parsed=filters.safeParse(request.query);
        if(!parsed.success)return reply.code(400).send({error:'Проверьте период и параметры отчёта.'});
        const {from,until,userId,itemId,provider,model}=parsed.data;
        const {workspaceId}=principal;
        const period=await ledger.list(workspaceId,{from,until});
        const rows=period.filter(r=>(!userId || r.userId===userId) && (!itemId || r.itemId===itemId) &&
          (!provider || r.provider===provider) && (!model || (r.actualModel??r.model)===model));
        const items=await itemsFor(pool,workspaceId,[...new Set(period.map(r=>r.itemId))]);
        if(!csv)return summary(rows,period,items);
        const file=expenseCsv(rows,(item,revision)=>items.get(item)?.revisions.has(revision)
          ? base.href+'?item='+item+'&revision='+revision : null);
        return reply.type('text/csv; charset=utf-8').header('Content-Disposition','attachment; filename="expenses.csv"').send(file);
      }catch{
        return reply.code(500).send({error:'Не удалось получить расходы.'});
      }
    });
  }
}
