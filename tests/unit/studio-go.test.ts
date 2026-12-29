import type { Context } from '@earendil-works/pi-ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProvider } from '../../studio/provider/agent.js';
import { goBackend } from '../../studio/provider/go.js';
import { resolveConnection } from '../../studio/provider/profile.js';
import { startTransport } from '../../studio/provider/transport.js';
import type { UsageLedger } from '../../studio/usage/ledger.js';
import type { Attempt, Outcome } from '../../studio/usage/types.js';
import { price } from '../../studio/usage/pricing.js';

const root='https://opencode.ai/inference/go';
const endpoint=root+'/openai/v1';
const model='deepseek-v4.1-flash';
function window(gte:string,lt:string){return {all:[{utc_hours:{gte}},{utc_hours:{lt}}]};}
const entry={
  id:model,canonical_id:'deepseek/deepseek-v4.1-flash-1214',
  limit:{context:1000000,output:384000},
  modalities:{input:['text','image/png','image/jpeg','image/webp','image/gif']},
  capabilities:{tools:{supported:true},reasoning:{supported:true,effort:['low','high','max']}},
  api:{'chat-completions':{base_url:endpoint}},
  cost:{text:{input:{price:0.15,cache:{read:0.003}},output:{price:0.6}},multipliers:[
    {factor:2,when:{utc_days:{in:['mon','tue','wed','thu','fri']},any:[window('01:00','04:00'),window('06:00','10:00')]}}
  ]},
};
const input:Context={messages:[{role:'user',timestamp:1,
  content:[{type:'image',mimeType:'image/png',data:'AAEC'}]}]};
const usage={cost:0,prompt_tokens:100,completion_tokens:10,prompt_cache_hit_tokens:60,prompt_cache_miss_tokens:40,
  completion_tokens_details:{reasoning_tokens:3}};
const done={choices:[],usage};
const delta=(part:object,finish_reason:string|null=null)=>({model:'opencode-go/'+model,
  choices:[{index:0,finish_reason,delta:part}]});
const ok=delta({role:'assistant',content:'Ответ'},'stop');
function sse(events:unknown[]){
  return new Response(events.map(part=>'data: '+JSON.stringify(part)+'\n\n').join('')+'data: [DONE]\n\n',
    {headers:{'Content-Type':'text/event-stream'}});
}
const periods=['weekly','monthly','rolling'];
function setup(){
  const product=structuredClone(entry);
  const counters=Object.fromEntries(periods.map(key=>[key,{status:'ok',percent:97,resetsAt:'2099-01-01T00:00:00.000Z'}]));
  const replies:unknown[][]=[];
  const request=vi.fn<typeof fetch>(async(url,init)=>{
    if(String(url)===root+'/v1/models')return Response.json({data:[{id:'other'},product]});
    if(String(url)===root+'/v1/usage')return Response.json({usage:counters});
    if(String(url)===endpoint+'/chat/completions'&&init?.method==='POST')return sse(replies.shift()??[ok,done]);
    throw Error('Незапланированный сетевой запрос.');
  });
  const calls=()=>request.mock.calls.filter(([,init])=>init?.method==='POST');
  const begin=vi.fn(async(_attempt:Attempt)=>true);
  const finish=vi.fn(async(_workspace:string,_id:string,outcome:Outcome)=>outcome);
  const ledger={begin,finish} as unknown as UsageLedger;
  const task={itemId:'item',revisionId:null,workspaceId:'team',userId:'owner',jobId:'job-5',operation:'create',role:'designer'} as const;
  const load=()=>goBackend('test-fixture',request);
  return {request,product,counters,load,calls,replies,begin,finish,task,ledger};
}
afterEach(()=>vi.useRealTimers());

describe('DeepSeek через подписку Go',()=>{
  it('проверяет доступный профиль, модель, мультимодальность и верхний предел вывода',async()=>{
    const {load,request}=setup();
    const api=await load();
    for(const effort of ['high','max','low']){
      const p=api.resolveProfile('team','member','deepseek-'+effort);
      expect(p).toMatchObject({reasoning:effort,model,protocol:'chat',provider:'opencode-go',thinkingFormat:'deepseek',
        contextWindow:1000000,maxOutput:384000,images:true,baseUrl:endpoint});
      expect(JSON.stringify(p)).not.toContain('test-fixture');
    }
    expect(()=>api.resolveProfile('team','member','glm-high')).toThrow();
    expect(()=>api.resolveProfile('team','member','deepseek-medium')).toThrow();
    expect(request.mock.calls[0][1]?.redirect).toBe('error');
    expect(new Headers(request.mock.calls[0][1]?.headers).has('authorization')).toBe(false);
  });

  it('не подключает другой выпуск, урезанный набор инструментов или неподтверждённый тариф',async()=>{
    for(const patch of [
      {canonical_id:'deepseek/another'}, {capabilities:{tools:{supported:false}}},
      {modalities:{input:['text']}}, {limit:{context:123,output:250}}, {api:{'chat-completions':{base_url:'https://invalid.test'}}},
      {cost:{...entry.cost,multipliers:[{factor:3,when:{new_field:true}}]}},
    ]){
      const {load,product}=setup();
      Object.assign(product,patch);
      await expect(load()).rejects.toThrow();
    }
  });

  it('меняет эквивалент по времени именно этого обращения, даже в одном ходе',async()=>{
    vi.useFakeTimers({toFake:['Date']});
    const {load,task,ledger,begin,finish,request,calls}=setup();
    const settings=await load();
    const api=createProvider({...settings,ledger,task,profile:settings.resolveProfile('team','owner','deepseek-high')});
    for(const current of ['2026-12-29T00:59:59Z','2026-12-29T01:00:00Z','2026-12-29T04:00:00Z',
      '2026-12-29T06:00:00Z','2026-12-29T10:00:00Z','2027-01-02T03:00:00Z']){
      vi.setSystemTime(new Date(current));
      const response=await api.streamFn(api.model,input).result();
      expect(response.stopReason).toBe('stop');
    }
    expect(begin.mock.calls.map(([a])=>a.tariff?.rates.input)).toEqual(['0.15','0.3','0.15','0.3','0.15','0.15']);
    expect(price(begin.mock.calls[1][0].tariff,finish.mock.calls[1][2].usage)).toBe('0.00002436');
    expect(request.mock.calls.filter(([url])=>String(url).endsWith('/usage'))).toHaveLength(6);
    expect(calls()).toHaveLength(6);
    const headers=new Headers(calls()[0][1]?.headers);
    expect(headers.get('X-OpenCode-Session')).toBe('job-5');
    expect(headers.get('authorization')).toBe('Bearer test-fixture');
    expect(calls()[0][1]?.redirect).toBe('error');
    expect(finish.mock.calls[0][2]).toMatchObject({status:'answered',actualModel:model});
    const body=JSON.parse(String(calls()[0][1]?.body));
    expect(body).toMatchObject({model,reasoning_effort:'high',max_tokens:384000,stream:true,stream_options:{include_usage:true}});
    expect(JSON.stringify(body)).toContain('data:image/png;base64,AAEC');
  });

  it('блокирует отправку без действующего статуса любого окна, не переходит на другой сервис',async()=>{
    for(const period of periods)for(const patch of [{status:'blocked'},{percent:100},{resetsAt:'2020-01-01T00:00:00.000Z'}]){
      const {load,counters,calls,task,ledger}=setup();
      Object.assign(counters[period],patch);
      const settings=await load();
      const api=createProvider({...settings,ledger,task,profile:settings.resolveProfile('team','owner','deepseek-low')});
      expect((await api.streamFn(api.model,input).result()).stopReason).toBe('error');
      expect(calls()).toHaveLength(0);
    }
  });

  it.each([0.01,undefined])('останавливает следующие отправки без подтверждения нулевой цены %s',async cost=>{
    const {load,task,ledger,calls,replies}=setup();
    replies.push([ok,{choices:[],usage:{...usage,cost}}]);
    const settings=await load();
    for(let i=0;i<2;++i){
      const api=createProvider({...settings,ledger,task,profile:settings.resolveProfile('team','owner','deepseek-low')});
      expect((await api.streamFn(api.model,input).result()).stopReason).toBe('error');
    }
    expect(calls()).toHaveLength(1);
  });

  it('отвергает подмену модели, уровня и совпадающие идентификаторы инструментов',async()=>{
    const {load,replies}=setup();
    const settings=await load();
    const profile=settings.resolveProfile('team','owner','deepseek-high');
    const invalid=[
      [{...ok,model:'foreign/'+model},done], [{...ok,reasoning_effort:'max'},done],
      [delta({content:'Ответ',reasoning:{effort:'low'}},'stop'),done],
      [ok,{choices:[],usage:{...usage,reasoning_effort:'low'}}],
      [delta({tool_calls:[0,1].map(index=>({index,id:'one',function:{name:'lookup',arguments:'{}'}}))},'tool_calls'),done],
    ];
    for(const frames of invalid){
      replies.push(frames);
      const connection=await resolveConnection(profile,settings.resolver);
      const {outcome}=startTransport(profile,connection,input,undefined,settings.fetchImpl);
      expect((await outcome).status).toBe('invalid');
    }
  });

  it('сохраняет ID двух операций и передаёт изображение результата обратно модели',async()=>{
    const {load,task,ledger,replies,calls}=setup();
    const settings=await load();
    const api=createProvider({...settings,ledger,task,profile:settings.resolveProfile('team','owner','deepseek-max')});
    replies.push([
      {model,choices:[{index:0,delta:{role:'assistant',reasoning:'fixture'}}]},
      delta({tool_calls:[{index:0,id:'call-',function:{name:'search_',arguments:'{"id":'}},
        {index:1,id:'call-b',function:{name:'inspect',arguments:'{}'}}]}),
      delta({tool_calls:[{index:0,id:'a',function:{name:'library',arguments:'1}'}}]}),
      delta({},'tool_calls'),done,
    ]);
    const first=await api.streamFn(api.model,input).result();
    expect(first.stopReason).toBe('toolUse');
    const tools=first.content.filter(block=>block.type==='toolCall');
    expect(tools.map(t=>[t.id,t.name,t.arguments])).toEqual([['call-a','search_library',{id:1}],['call-b','inspect',{}]]);
    const response=await api.streamFn(api.model,{messages:[...input.messages,first,
      ...tools.map(t=>({role:'toolResult' as const,toolName:t.name,toolCallId:t.id,isError:false,timestamp:2,
        content:[{type:'image' as const,mimeType:'image/png',data:'AQID'}]}))]}).result();
    expect(response.stopReason).toBe('stop');
    const body=JSON.parse(String(calls()[1][1]?.body));
    expect(body.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({role:'assistant',reasoning_content:'fixture'}),
      expect.objectContaining({role:'tool',tool_call_id:'call-a'}),
      expect.objectContaining({role:'tool',tool_call_id:'call-b'}),
    ]));
    expect(JSON.stringify(body.messages)).toContain('data:image/png;base64,AQID');
  });
});
