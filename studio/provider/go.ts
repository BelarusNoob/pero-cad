import { Decimal } from 'decimal.js';
import { z } from 'zod';
import { parseProfile } from './profile.js';
import type { Profile, SecretResolver } from './types.js';
import type { Tariff } from '../usage/pricing.js';

const root='https://opencode.ai/inference/go';
const provider='opencode-go';
const baseUrl=root+'/openai/v1';
const secretRef='studio/go';
const model='deepseek-v4.1-flash';
const edition='deepseek/deepseek-v4.1-flash-1214';
const efforts=['low','high','max'] as const;
const days=['sun','mon','tue','wed','thu','fri','sat'];
const time=z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const period=z.object({all:z.tuple([
  z.object({utc_hours:z.object({gte:time}).strict()}).strict(),
  z.object({utc_hours:z.object({lt:time}).strict()}).strict(),
])}).strict().refine(({all})=>all[0].utc_hours.gte<all[1].utc_hours.lt);
const multiplier=z.object({
  when:z.object({
    utc_days:z.object({in:z.array(z.string().refine(s=>days.includes(s))).nonempty()}).strict(),
    any:z.array(period).nonempty(),
  }).strict(),
  factor:z.number().finite().positive(),
}).strict();
const amount=z.number().finite().nonnegative();
const count=z.number().int().safe().positive();
const descriptor=z.object({
  id:z.literal(model),canonical_id:z.literal(edition),
  limit:z.object({context:count,output:count}),
  modalities:z.object({input:z.array(z.string())}),
  capabilities:z.object({
    tools:z.object({supported:z.literal(true)}),
    reasoning:z.object({supported:z.literal(true).optional(),effort:z.array(z.string())}),
  }),
  api:z.object({'chat-completions':z.object({base_url:z.literal(baseUrl)})}),
  cost:z.object({
    text:z.object({
      input:z.object({price:amount,cache:z.object({read:amount})}),
      output:z.object({price:amount}),
    }),
    multipliers:z.array(multiplier).default([]),
  }),
});
const allowance=z.object({
  status:z.literal('ok'),percent:z.number().nonnegative().lt(100),
  resetsAt:z.string().datetime().transform(v=>Date.parse(v)),
});
const access=z.object({
  usage:z.object({weekly:allowance,monthly:allowance,rolling:allowance}),
  error:z.null().optional(),
});

async function read(endpoint:'usage'|'models',request:typeof fetch,key?:string){
  const headers=new Headers({accept:'application/json'});
  if(key)headers.set('authorization','Bearer '+key);
  const response=await request(root+'/v1/'+endpoint,{
    method:'GET',headers,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(10000),
  });
  if(!response.ok)throw Error('Сведения о подписке Go недоступны.');
  return await response.json() as unknown;
}

async function catalogue(request:typeof fetch){
  try{
    const reply=z.object({data:z.array(z.object({id:z.string()}).passthrough()),error:z.null().optional()})
      .parse(await read('models',request));
    const matches=reply.data.filter(e=>e.id===model);
    const entry=descriptor.parse(matches.length===1 ? matches[0]:undefined);
    if(entry.limit.output<=entry.limit.context &&
      ['text','image/png','image/jpeg','image/webp','image/gif'].every(m=>entry.modalities.input.includes(m)) &&
      efforts.every(e=>entry.capabilities.reasoning.effort.includes(e)))return entry;
  }catch{ /* Сообщение от сервера не передаём в журнал. */ }
  throw Error('Каталог Go не подтвердил выпуск DeepSeek, возможности или тариф.');
}

function tariff(cost:z.infer<typeof descriptor>['cost'],date:Date):Tariff{
  const time=date.toISOString().slice(11,16);
  const day=days[date.getUTCDay()];
  const matched=cost.multipliers.filter(({when})=>when.utc_days.in.includes(day) &&
    when.any.some(({all})=>all[0].utc_hours.gte<=time && time<all[1].utc_hours.lt));
  if(matched.length>1)throw Error('В каталоге Go пересекаются условия тарифа.');
  const factor=new Decimal(matched[0]?.factor??1);
  const rate=(value:number)=>factor.mul(value).toFixed();
  return {version:edition+' x'+factor.toFixed(),currency:'USD',rates:{
    input:rate(cost.text.input.price),cached:rate(cost.text.input.cache.read),output:rate(cost.text.output.price),
  }};
}

/** Серверный адаптер подписки. Клиенту доступны только идентификаторы профилей и уровни рассуждения. */
export async function goBackend(key:string,request:typeof fetch=fetch){
  if(!/^[\x21-\x7e]+$/.test(key))throw Error('Не настроен ключ Go.');
  let current=await catalogue(request);
  let updated=Date.now();
  let paid=false;
  const tariffAtCall=(now:Date)=>tariff(current.cost,now);
  function resolveProfile(_workspaceId:string,_userId:string,id:string):Profile{
    const reasoning=efforts.find(level=>id==='deepseek-'+level);
    if(!reasoning)throw Error('Профиль DeepSeek не найден.');
    return parseProfile({
      provider,version:id,model,baseUrl,secretRef,protocol:'chat',thinkingFormat:'deepseek',reasoning,
      contextWindow:current.limit.context,maxOutput:current.limit.output,images:true,tariff:tariffAtCall(new Date()),
    });
  }
  const resolver:SecretResolver=async ref=>{
    if(ref!==secretRef || paid)throw Error('Подключение Go недоступно.');
    if(Date.now()-updated>=300000){
      const next=await catalogue(request);
      if(next.limit.output!==current.limit.output || next.limit.context!==current.limit.context)
        throw Error('Пределы профиля DeepSeek изменились. Обновите подключение.');
      current=next;
      updated=Date.now();
    }
    const {usage}=access.parse(await read('usage',request,key));
    if(Object.values(usage).some(w=>w.resetsAt<=Date.now()))throw Error('Подписка Go не подтверждена.');
    return {apiKey:key,provider,baseUrl,onPaidResponse:()=>{paid=true;}};
  };
  const fetchImpl:typeof fetch=async(url,init)=>{
    if(paid || String(url)!==baseUrl+'/chat/completions' || init?.method!=='POST' ||
       new Headers(init.headers).get('authorization')!=='Bearer '+key)
      return new Response(null,{status:403});
    return request(url,{...init,redirect:'error'});
  };
  return {resolveProfile,resolver,fetchImpl,tariffAtCall};
}
