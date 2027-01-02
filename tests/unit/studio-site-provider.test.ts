import {it,expect,vi} from 'vitest';
import {approvalProfileConfig} from '../../apps/api/src/web/approval3d-model-profiles.js';
import {assignment,siteProvider} from '../../studio/server/providers.js';
import {resolveConnection} from '../../studio/provider/profile.js';
import {startTransport} from '../../studio/provider/transport.js';

const invites=new Map([['employee:alice','a'],['employee:bob','b']]);
const env={PERO_APPROVAL3D_PROFILES:'openai:gpt-6.3-astra',PERO_APPROVAL3D_PROFILE_OWNERS:'alice',
  PERO_APPROVAL3D_OPENAI_BASE_URL:'https://relay.peromebel.by/v1',PERO_APPROVAL3D_OPENAI_RELAY_KEY:'fixture-relay',
  PERO_APPROVAL3D_OPENAI_API_KEY:'fixture-api',PERO_APPROVAL3D_OPENAI_MAX_CALLS:'unlimited'};
const profiles=approvalProfileConfig(env,invites)!;
const ws='pero-staging',alice='employee:alice',bob='employee:bob';
const go={resolveProfile:vi.fn(),resolver:vi.fn(),fetchImpl:vi.fn(),tariffAtCall:vi.fn()};

it('старое разрешение и административная роль сами по себе не назначают платную модель',()=>{
  const existing=assignment(undefined,invites,profiles);
  expect(existing(alice).id).toBe('deepseek-high');
  const assigned=assignment('alice',invites,profiles);
  expect(assigned(alice)).toEqual({id:'astra-high',title:'GPT-6.3 Astra',reasoning:'high'});
  expect(assigned(bob).id).toBe('deepseek-high');
  expect(()=>assigned('employee:gone')).toThrow();
  for(const raw of ['bob','*','alice,alice','alice,','unknown'])expect(()=>assignment(raw,invites,profiles)).toThrow();
});
it('при неверной конфигурации, другом адресе или неподдержанном лимите не переходит к другому поставщику',()=>{
  for(const fields of [{PERO_APPROVAL3D_OPENAI_BASE_URL:'https://example.invalid/v1'},
    {PERO_APPROVAL3D_OPENAI_BASE_URL:'https://api.openai.com/v1',PERO_APPROVAL3D_OPENAI_RELAY_KEY:undefined},
    {PERO_APPROVAL3D_PROFILES:'openai:gpt-6.2-sol'},{PERO_APPROVAL3D_OPENAI_MAX_CALLS:'5'}]){
    expect(()=>assignment('alice',invites,approvalProfileConfig({...env,...fields},invites))).toThrow();
  }
  expect(()=>assignment('alice',invites,undefined)).toThrow();
});
it('проверяет исполнителя, рабочую область и точный профиль ещё раз до создания провайдера',()=>{
  const resolve=siteProvider(ws,assignment('alice',invites,profiles),profiles,go);
  expect(()=>resolve(ws,alice,'deepseek-high')).toThrow();
  expect(()=>resolve(ws,bob,'astra-high')).toThrow();
  expect(()=>resolve(ws,bob,'deepseek-low')).toThrow();
  expect(()=>resolve('pero-production',alice,'astra-high')).toThrow();
  expect(resolve(ws,bob,'deepseek-high').tariffAtCall).toBe(go.tariffAtCall);
  expect(go.resolveProfile).toHaveBeenCalledExactlyOnceWith(ws,bob,'deepseek-high');
});
it('Pi отправляет поток, изображение и инструменты только на общий адрес с явным профилем и ограничением времени',async()=>{
  const response={id:'resp_1',model:'gpt-6.3-astra',object:'response'};
  const output=[{type:'function_call',name:'measure',id:'fc_1',call_id:'call_measure',arguments:'{}',status:'completed'}];
  const usage={input_tokens:100,output_tokens:10,total_tokens:110,
    input_tokens_details:{cached_tokens:20},output_tokens_details:{reasoning_tokens:4}};
  const events=[{type:'response.created',response:{...response,status:'in_progress',output:[]}},
    {type:'response.output_item.done',output_index:0,item:output[0]},
    {type:'response.completed',response:{...response,status:'completed',output,usage}}];
  const fetcher=vi.fn(async(_url:RequestInfo|URL,_init?:RequestInit)=>new Response(
    events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}}));
  const resolve=siteProvider(ws,assignment('alice',invites,profiles),profiles,go,fetcher);
  const a=resolve(ws,alice,'astra-high');
  expect(a.tariffAtCall).toBeUndefined();
  expect(a.profile.tariff?.rates.input).toBe('8');
  expect(JSON.stringify(a.profile)).not.toContain('fixture-');
  await expect(a.resolver('studio/go')).rejects.toThrow();
  const connection=await resolveConnection(a.profile,a.resolver);
  const request=startTransport(a.profile,connection,{messages:[{role:'user',timestamp:0,
    content:[{type:'image',mimeType:'image/png',data:'AA=='}]}],
    tools:[{name:'measure',description:'Замер',parameters:{type:'object',properties:{}}}]},undefined,a.fetchImpl);
  expect(await request.outcome).toMatchObject({status:'answered',actualModel:'gpt-6.3-astra',
    usage:{input:100,output:10,cached:20,reasoning:4}});
  expect((await request.stream.result()).stopReason).toBe('toolUse');
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [url,init]=fetcher.mock.calls[0];
  expect(String(url)).toBe(env.PERO_APPROVAL3D_OPENAI_BASE_URL+'/responses');
  expect(init?.redirect).toBe('error');
  expect(init?.signal).toBeInstanceOf(AbortSignal);
  expect(new Headers(init?.headers).get('x-pero-relay-key')).toBe('fixture-relay');
  const body=JSON.parse(String(init?.body));
  expect(body).toMatchObject({model:'gpt-6.3-astra',reasoning:{effort:'high'},stream:true,store:false,service_tier:'default'});
  expect(JSON.stringify(body)).toContain('input_image');
  expect(body.tools[0].name).toBe('measure');
  for(const patch of [{model:'another'},{reasoning:{effort:'max'}},{store:true},{service_tier:'priority'}]){
    await expect(a.fetchImpl!(url,{...init,body:JSON.stringify({...body,...patch})})).rejects.toThrow();
  }
  await expect(a.fetchImpl!('https://example.invalid/v1/responses',init)).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(1);
});
