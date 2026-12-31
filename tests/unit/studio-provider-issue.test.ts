import {expect,it,vi} from 'vitest';
import {createProvider} from '../../studio/provider/agent.js';
import type {Profile} from '../../studio/provider/types.js';
import type {UsageLedger} from '../../studio/usage/ledger.js';
import type {Attempt,Outcome} from '../../studio/usage/types.js';

const secret='fixture-value-never-public';
const model='example';
const context={messages:[{role:'user' as const,timestamp:1,content:'Проверка.'}]};
function setup(protocol:Profile['protocol']='chat'){
  const profile:Profile={protocol,model,version:'test',provider:'fixture',images:false,tariff:null,
    maxOutput:64,contextWindow:4096,baseUrl:'https://fixture.test/v1',secretRef:'fixture'};
  const task={jobId:'job',workspaceId:'test',itemId:null,revisionId:null,userId:'agent',operation:'probe',role:'system'} as const;
  const begin=vi.fn(async(_request:Attempt)=>true);
  const finish=vi.fn(async(_workspace:string,_id:string,outcome:Outcome)=>outcome);
  const resolver=vi.fn(async()=>({provider:profile.provider,apiKey:secret,baseUrl:profile.baseUrl}));
  const request=vi.fn<typeof fetch>(async()=>{throw Error(secret);});
  const provider=createProvider({profile,task,ledger:{begin,finish} as unknown as UsageLedger,resolver,fetchImpl:request});
  async function run(signal?:AbortSignal){
    const stream=provider.streamFn(provider.model,context,{signal});
    const events=[];
    for await(const e of stream)events.push(e);
    const last=await stream.result();
    expect(JSON.stringify({events,last,issue:provider.issue,attempts:finish.mock.calls})).not.toContain(secret);
    return last;
  }
  return {provider,run,request,finish,begin,resolver};
}

const chunk=(finish_reason:string|null=null)=>({model,choices:[{index:0,delta:{role:'assistant',content:'Фасад'},finish_reason}]});
const sse=(...frames:unknown[])=>new Response(frames.map(f=>'data: '+JSON.stringify(f)+'\n\n').join(''),
  {headers:{'content-type':'text/event-stream'}});
const error=(status:number,patch:Record<string,unknown>={})=>Response.json({error:{message:secret,...patch},trace:secret},
  {status,headers:{'X-Private':secret}});

it.each([
  [401,'authentication'],[403,'access'],[402,'quota'],[408,'timeout'],[429,'rate'],[413,'request'],
  [422,'request'],[502,'unavailable'],[503,'unavailable'],[504,'timeout'],
] as const)('возвращает только причину и HTTP %s, без текста и повторного запроса',async(httpStatus,kind)=>{
  const {provider,request,run,finish}=setup();
  request.mockResolvedValueOnce(error(httpStatus,{code:secret,type:secret}));
  expect((await run()).stopReason).toBe('error');
  expect(provider.issue).toStrictEqual({kind,httpStatus});
  expect(provider.unconfirmed).toBe(false);
  expect(finish.mock.calls[0][2]).toStrictEqual({status:'failed',actualModel:null,usage:null});
  expect(request).toHaveBeenCalledOnce();
});

it.each([
  [403,{code:'unsupported_country_region_territory'},'region'],
  [429,{type:'insufficient_quota'},'quota'],
  [400,{code:'context_length_exceeded'},'context'],
  [400,{code:'max_output_tokens_exceeded'},'output'],
  [400,{message:'context_length_exceeded',param:'unsupported_country_region_territory'},'request'],
  [403,{code:['unsupported_country_region_territory']},'access'],
  [429,{code:'insufficient_quota '+secret},'rate'],
] as const)('различает только точные коды из полей ошибки HTTP %s',async(httpStatus,patch,kind)=>{
  const {provider,request,run}=setup('responses');
  request.mockResolvedValueOnce(error(httpStatus,patch));
  await run();
  expect(provider.issue).toStrictEqual({kind,httpStatus});
  expect(request).toHaveBeenCalledOnce();
});

it('ограничивает чтение тела отказа, не загружает его второй раз внутри SDK',async()=>{
  const {provider,request,run}=setup();
  let pulls=0;
  const cancel=vi.fn();
  const body=new ReadableStream<Uint8Array>({
    pull(controller){
      if(++pulls===128)controller.close();
      else controller.enqueue(new Uint8Array(8192).fill(32));
    },cancel,
  });
  request.mockResolvedValueOnce(new Response(body,{status:403,headers:{'content-type':'application/json'}}));
  await run();
  expect(provider.issue).toEqual({kind:'access',httpStatus:403});
  expect(pulls).toBeLessThan(12);
  expect(cancel).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
});

it('сбрасывает предыдущую причину после успеха и отмены, результат не хранится в счётчиках',async()=>{
  const {provider,request,run,finish}=setup();
  request.mockResolvedValueOnce(error(403)).mockResolvedValueOnce(sse(chunk('stop'))).mockResolvedValueOnce(error(429));
  await run();
  expect(provider.issue).toEqual({kind:'access',httpStatus:403});
  expect((await run()).stopReason).toBe('stop');
  expect(provider.issue).toBeUndefined();
  await run();
  expect(provider.issue).toEqual({kind:'rate',httpStatus:429});
  expect((await run(AbortSignal.abort())).stopReason).toBe('aborted');
  expect(provider.issue).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(3);
  expect(finish.mock.calls.map(c=>c[2].status)).toEqual(['failed','answered','failed']);
});

it('распознаёт отказ Responses в потоке и сохраняет истинные счётчики',async()=>{
  const {provider,request,run,finish}=setup('responses');
  request.mockResolvedValueOnce(sse({type:'response.failed',response:{
    model,status:'failed',error:{code:'context_length_exceeded',message:secret},usage:{input_tokens:17,output_tokens:2},
  }}));
  await run();
  expect(provider.issue).toEqual({kind:'context'});
  expect(provider.unconfirmed).toBe(false);
  expect(finish.mock.calls[0][2]).toMatchObject({status:'failed',actualModel:model,usage:{input:17,output:2}});
});

it('различает исчерпание вывода от других неполных ответов Responses и Chat',async()=>{
  for(const protocol of ['responses','chat']as const){
    const {provider,request,run,finish}=setup(protocol);
    const reply=protocol==='chat'?sse(chunk('length'),{choices:[],usage:{prompt_tokens:17,completion_tokens:2}})
      :sse({type:'response.incomplete',response:{id:'r',model,status:'incomplete',output:[],
        incomplete_details:{reason:'max_output_tokens'},usage:{input_tokens:17,output_tokens:2}}});
    request.mockResolvedValueOnce(reply);
    await run();
    expect(provider.issue).toStrictEqual({kind:'output'});
    expect(provider.unconfirmed).toBe(false);
    expect(finish.mock.calls[0][2]).toMatchObject({status:'invalid',actualModel:model,usage:{input:17,output:2}});
  }
});

it('сохраняет неизвестный исход скрытого SDK отказа Chat, отличает его от обрыва',async()=>{
  for(const [frames,kind]of [
    [[chunk(),{error:{code:'rate_limit_exceeded',message:secret}}],'rate'],
    [[chunk(),{error:{message:secret}}],'unavailable'],[[chunk()],'stream'],
  ]as const){
    const {provider,request,run,finish}=setup();
    request.mockResolvedValueOnce(sse(...frames));
    await run();
    expect(provider.issue).toStrictEqual({kind});
    expect(provider.unconfirmed).toBe(true);
    expect(finish.mock.calls[0][2]).toEqual({status:'unknown',actualModel:model,usage:null});
    await run();
    expect(request).toHaveBeenCalledOnce();
    expect(provider.issue).toEqual({kind});
  }
});

it('отличает отсутствие связи, тайм-аут, неверный ответ и подмену модели',async()=>{
  for(const [kind,mock]of [
    ['network',async()=>{throw Error(secret);}],
    ['timeout',async()=>{throw new DOMException(secret,'TimeoutError');}],
    ['invalid',async()=>Response.json({data:secret})],
    ['invalid',async()=>sse({...chunk('stop'),model:'foreign'})],
  ]as const){
    const {provider,request,run}=setup();
    request.mockImplementationOnce(mock);
    await run();
    expect(provider.issue).toStrictEqual({kind});
    expect(request).toHaveBeenCalledOnce();
  }
});

it('распознаёт закрытый SDK кадр ошибки после других полей на границе байтов и не меняет неизвестность расхода',async()=>{
  for(const payload of [
    'data: '+JSON.stringify({id:'c',model,error:{message:secret,code:'insufficient_quota'}}),
    'event: error\r\ndata: '+JSON.stringify({message:secret,code:'insufficient_quota'}),
    'data: {"error":\ndata: {"code":"insufficient_quota"}}',
    'data: '+JSON.stringify({code:'insufficient_quota',message:secret})+'\r\n: комментарий\r\nevent: error',
    'data: {"error":\r\n: служебная строка\r\ndata: {"code":"insufficient_quota"}}',
  ]){
    const {provider,request,run,finish}=setup();
    const bytes=Buffer.from('data: '+JSON.stringify(chunk())+'\r\n\r\n'+payload+'\r\n\r\n');
    let pos=0;
    request.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
      pull(c){if(pos===bytes.length)c.close();else c.enqueue(bytes.subarray(pos,++pos));},
    }),{headers:{'Content-Type':'text/event-stream'}}));
    await run();
    expect(provider.issue).toStrictEqual({kind:'quota'});
    expect(provider.unconfirmed).toBe(true);
    expect(finish.mock.calls[0][2]).toStrictEqual({status:'unknown',actualModel:model,usage:null});
    expect(request).toHaveBeenCalledOnce();
  }
});

it('ограничивает диагностику целым событием SSE и не теряет следующий кадр после большого',async()=>{
  const large=':'+('x'.repeat(8192))+'\n';
  const failure='data: {"error":{"code":"insufficient_quota"}}';
  for(const [end,kind]of [
    [large+failure+'\n\n','stream'],
    [large+'\ndata: {"error":\ndata: {"code":"insufficient_quota"}}','quota'],
  ]as const){
    const {provider,request,run,finish}=setup();
    request.mockResolvedValueOnce(new Response('data: '+JSON.stringify(chunk())+'\n\n'+end,
      {headers:{'content-type':'text/event-stream'}}));
    await run();
    expect(provider.issue).toStrictEqual({kind});
    expect(provider.unconfirmed).toBe(true);
    expect(finish.mock.calls[0][2]).toStrictEqual({status:'unknown',actualModel:model,usage:null});
    expect(request).toHaveBeenCalledOnce();
  }
});

it('не принимает строку и вложенное поле сообщения за отказ при обрыве потока',async()=>{
  const {provider,request,run,finish}=setup();
  const part=chunk();
  request.mockResolvedValueOnce(sse({...part,choices:[{...part.choices[0],delta:{
    content:JSON.stringify({error:{code:'insufficient_quota'}}),error:{code:'insufficient_quota'},
  }}]}));
  await run();
  expect(provider.issue).toStrictEqual({kind:'stream'});
  expect(finish.mock.calls[0][2].status).toBe('unknown');
  expect(request).toHaveBeenCalledOnce();
});

it('распознаёт обрыв передачи SSE даже до первого полного события',async()=>{
  const {provider,request,run,finish}=setup();
  request.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
    start(c){c.error(Error(secret));},
  }),{headers:{'Content-Type':'text/event-stream'}}));
  await run();
  expect(provider.issue).toStrictEqual({kind:'stream'});
  expect(provider.unconfirmed).toBe(true);
  expect(finish.mock.calls[0][2].status).toBe('unknown');
  expect(request).toHaveBeenCalledOnce();
});

it('прекращает чтение отказа при отмене и не публикует его код',async()=>{
  const {provider,request,run,finish}=setup();
  const control=new AbortController(),cancel=vi.fn();
  request.mockImplementationOnce(async()=>new Response(new ReadableStream<Uint8Array>({
    start(c){c.enqueue(Buffer.from('{"error":{"code":"insufficient_quota"}}'));},
    pull(){control.abort();},cancel,
  }),{status:429,headers:{'content-type':'application/json'}}));
  expect((await run(control.signal)).stopReason).toBe('aborted');
  expect(provider.issue).toBeUndefined();
  expect(provider.unconfirmed).toBe(false);
  expect(finish.mock.calls[0][2].status).toBe('cancelled');
  expect(cancel).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
});

it('разделяет недоступность настроек, сбой учёта до запроса и после отправки',async()=>{
  for(const step of ['resolver','begin','finish']as const){
    const {provider,request,run,resolver,begin,finish}=setup();
    if(step==='resolver')resolver.mockRejectedValueOnce(Error(secret));
    if(step==='begin')begin.mockRejectedValueOnce(Error(secret));
    if(step==='finish')finish.mockRejectedValueOnce(Error(secret));
    request.mockResolvedValueOnce(sse(chunk('stop')));
    await run();
    expect(provider.issue).toStrictEqual({kind:step==='resolver'?'configuration':'ledger'});
    expect(provider.unconfirmed).toBe(step==='finish');
    expect(request).toHaveBeenCalledTimes(step==='finish'?1:0);
  }
});
