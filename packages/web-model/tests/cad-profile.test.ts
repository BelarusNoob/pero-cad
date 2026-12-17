import { afterEach, expect, it, vi } from 'vitest';
import { callModel } from '../src/go.js';
import { withProviderReceipts, type ProviderCallReceipt } from '../src/provider-receipt.js';

const input = { messages:[{role:'user',content:'Сколько фасадов?'}], session:'cad-test', tools:[],
  stage:'planning' as const, deadline:Date.now()+1000, jsonObject:true };
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals()});

it('даёт всем этапам один профиль, с отменой и без дедлайна при активном потоке', async()=>{
  const { cadInvoker, parseCadProfile } = await import('../src/cad-profile.js');
  const controller = new AbortController();
  const ask=vi.fn<typeof callModel>().mockResolvedValue({role:'assistant',content:'{}'});
  await cadInvoker(ask,parseCadProfile(undefined))({...input, signal:controller.signal});
  expect(ask.mock.calls[0][0]).toMatchObject({deadline:Infinity,signal:controller.signal,
    goProfile:{model:'deepseek-v4.1-flash',effort:'max'}});
  const manual=parseCadProfile({model:'deepseek-v4.1-flash',effort:'low'});
  expect(manual.effort).toBe('low');
  await cadInvoker(ask,parseCadProfile(undefined))({...input,stage:'review',signal:controller.signal});
  expect(ask.mock.calls[1][0].goProfile).toEqual({model:'deepseek-v4.1-flash',effort:'max'});
  for(const value of [{model:'other',effort:'low'},{model:'glm-5.4',effort:'ultra'},{model:'glm-5.4',effort:'max',url:'outside'}])
    expect(()=>parseCadProfile(value)).toThrow();
});

it('отправляет выбранный профиль в Go, записывает модель и глубину, не продолжает после лимита',async()=>{
  const { cadInvoker, parseCadProfile } = await import('../src/cad-profile.js');
  vi.stubEnv('OPENCODE_GO_API_KEY','fake');
  const http=vi.fn().mockResolvedValueOnce(Response.json({data:[
    {id:'kimi-k3.1-pro',limit:{context:20000,output:5120}},{id:'glm-5.4',limit:{context:10000,output:8000}},
  ]})).mockResolvedValueOnce(Response.json({model:'kimi-k3.1-pro',choices:[
    {finish_reason:'stop',message:{role:'assistant',content:'{}'}}]})).mockResolvedValueOnce(Response.json({}, {status:429}));
  vi.stubGlobal('fetch',http);
  const receipts: ProviderCallReceipt[]=[];
  const ask=cadInvoker(callModel,parseCadProfile({model:'kimi-k3.1-pro',effort:'low'}));
  await withProviderReceipts(async r=>{receipts.push(r)},()=>ask(input));
  expect(http.mock.calls[1][0]).toBe('https://opencode.ai/inference/go/openai/v1/chat/completions');
  expect(JSON.parse(http.mock.calls[1][1].body)).toMatchObject({model:'kimi-k3.1-pro',reasoning_effort:'low',max_tokens:5120});
  expect(receipts.at(-1)).toMatchObject({modelId:'kimi-k3.1-pro',reasoningEffort:'low',status:'completed'});
  await expect(ask(input)).rejects.toMatchObject({code:'PROVIDER_RATE_LIMIT'});
  expect(http).toHaveBeenCalledTimes(3);
  http.mockResolvedValueOnce(Response.json({error:{code:'context_length_exceeded',prompt_tokens:7000}},{status:400}))
    .mockResolvedValueOnce(Response.json({model:'glm-5.4',choices:[{finish_reason:'stop',message:{role:'assistant',content:'{}'}}]}));
  await cadInvoker(callModel,parseCadProfile({model:'glm-5.4',effort:'max'}))(input);
  expect(http.mock.calls.slice(3).map(([,options])=>JSON.parse(options.body).max_tokens)).toEqual([8000,3000]);
});
