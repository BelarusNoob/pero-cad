import { expect, it, vi } from 'vitest';
import { createProvider } from '../../studio/provider/agent.js';
import type { UsageLedger } from '../../studio/usage/ledger.js';
import type { Attempt, Outcome } from '../../studio/usage/types.js';
import type { Profile } from '../../studio/provider/types.js';

function setup(protocol: Profile['protocol'] = 'responses') {
  const profile:Profile = {provider:'sample',version:'v2',protocol,model:'test-1',
    images:false,baseUrl:'https://example.test/api',secretRef:'sample.test',maxOutput:1000,contextWindow:3000,tariff:null};
  const task = {workspaceId:'test',itemId:null,revisionId:null,operation:'probe',role:'system',jobId:'001',userId:'viewer'} as const;
  const begin = vi.fn(async (_a:Attempt)=>true);
  const finish = vi.fn(async (_workspaceId:string,_id:string,outcome:Outcome)=>outcome);
  const ledger = {begin,finish} as unknown as UsageLedger;
  const resolver = vi.fn(async ()=>({provider:profile.provider,baseUrl:profile.baseUrl,apiKey:'sensitive-value'}));
  const fetchImpl = vi.fn(async ()=>new Response(JSON.stringify({error:{message:'sensitive-value'}}),{status:401}));
  return {profile,task,begin,finish,resolver,fetchImpl,api:createProvider({profile,task,resolver,fetchImpl,ledger})};
}
const context = {messages:[{role:'user',timestamp:0,content:'Проверь соединение.'}]} as const;

it('начинает попытку до сети, не повторяет HTTP-ошибку и не выдаёт её текст',async ()=>{
  const {api,begin,fetchImpl,finish}=setup();
  const stream=api.streamFn(api.model,{messages:[...context.messages]});
  const events=[];
  for await (const event of stream) events.push(event);
  expect((await stream.result()).stopReason).toBe('error');
  expect(JSON.stringify(events)).not.toContain('sensitive-value');
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(begin.mock.invocationCallOrder[0]).toBeLessThan(fetchImpl.mock.invocationCallOrder[0]);
  expect(finish).toHaveBeenCalledWith('test',begin.mock.calls[0][0].id,expect.objectContaining({status:'failed'}));
});

it('после ошибки в потоке Chat не раскрывает её текст в уже полученных событиях', async () => {
  const { api, fetchImpl, profile } = setup('chat');
  const frames = [
    { id: 'chat_1', model: profile.model, choices: [
      { index: 0, delta: { role: 'assistant', content: 'Проверяю' }, finish_reason: null },
    ] },
    { error: { message: 'fixture-stream-secret' } },
  ];
  fetchImpl.mockResolvedValueOnce(new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''), {
    status: 200, headers: { 'Content-Type': 'text/event-stream' },
  }));
  const stream = api.streamFn(api.model, { messages: [...context.messages] });
  const events = [];
  for await (const event of stream) events.push(event);
  expect((await stream.result()).stopReason).toBe('error');
  expect(events).toContainEqual(expect.objectContaining({ type: 'text_delta', delta: 'Проверяю' }));
  expect(JSON.stringify(events)).not.toContain('fixture-stream-secret');
});

it('не отправляет запрос при отказе журнала и не раскрывает причину сервера',async()=>{
  const {api,begin,fetchImpl}=setup();
  begin.mockRejectedValueOnce(new Error('sensitive-value'));
  const result=await api.streamFn(api.model,{messages:[...context.messages]}).result();
  expect(result.stopReason).toBe('error');
  expect(result.errorMessage).not.toContain('sensitive-value');
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('не теряет фото при выборе текстовой модели и не подменяет профиль',async()=>{
  const {api,resolver,begin}=setup();
  const photo=await api.streamFn(api.model,{messages:[{role:'user',timestamp:1,
    content:[{type:'image',mimeType:'image/png',data:'AAAA'}]}]}).result();
  expect(photo.errorMessage).toMatch(/изображен/i);
  const wrong=await api.streamFn({...api.model,baseUrl:'https://another.test'},{messages:[...context.messages]}).result();
  expect(wrong.stopReason).toBe('error');
  expect(begin).not.toHaveBeenCalled();
  expect(resolver).not.toHaveBeenCalled();
});

it('отменяет до чтения ключа и выдаёт новое имя для каждой попытки после повтора пользователем',async()=>{
  const {api,resolver,begin}=setup();
  const stopped=await api.streamFn(api.model,{messages:[...context.messages]},{signal:AbortSignal.abort()}).result();
  expect(stopped.stopReason).toBe('aborted');
  expect(resolver).not.toHaveBeenCalled();
  for(let i=0;i<2;++i)await api.streamFn(api.model,{messages:[...context.messages]}).result();
  expect(new Set(begin.mock.calls.map(([a])=>a.id)).size).toBe(2);
});
