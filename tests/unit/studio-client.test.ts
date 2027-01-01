import {afterEach,expect,it,vi} from 'vitest';
import {RequestError,errorText,request} from '../../apps/frontend/src/app/data/client.js';

afterEach(()=>vi.unstubAllGlobals());

it('запрос к студии передаёт заголовок, содержимое и разбирает ответ сервера',async()=>{
  const fetch=vi.fn(async()=>new Response(JSON.stringify({ok:true}),{status:200}));
  vi.stubGlobal('fetch',fetch);
  const signal=new AbortController().signal;
  expect(await request<{ok:boolean}>('studio-api/items/x',{signal,cache:'no-store'})).toEqual({ok:true});
  const [url,options]=fetch.mock.calls[0] as unknown as [string,RequestInit];
  expect(url).toBe('studio-api/items/x');
  expect(options.signal).toBe(signal);
  expect(options.cache).toBe('no-store');
  expect(options.headers).toEqual({'X-Pero-Request':'1'});
  await request('studio-api/items/x/messages',{method:'POST',body:'{}'});
  expect((fetch.mock.calls[1] as unknown as [string,RequestInit])[1].headers)
    .toEqual({'X-Pero-Request':'1','content-type':'application/json'});
});

it('отказ сервера — ошибка с кодом и сообщением сервера; непонятный ответ и отсутствие связи — своими текстами',async()=>{
  vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
    if(url.endsWith('409'))return new Response(JSON.stringify({error:'Задание уже остановлено'}),{status:409});
    if(url.endsWith('500'))return new Response('boom',{status:500});
    throw new TypeError('Failed to fetch');
  }));
  await expect(request('x/409')).rejects.toMatchObject({status:409,message:'Задание уже остановлено'});
  await expect(request('x/500')).rejects.toMatchObject({status:500,message:'Студия не ответила. Попробуйте ещё раз.'});
  await expect(request('x/down')).rejects.toThrow('Нет связи со студией. Проверьте подключение.');
});

it('текст ошибки понятен и для неизвестных значений',()=>{
  expect(errorText(new Error('Своё сообщение'))).toBe('Своё сообщение');
  expect(errorText('строка')).toBe('Не удалось получить ответ от студии.');
  expect(errorText(undefined)).toBe('Не удалось получить ответ от студии.');
  expect(new RequestError(403,'Нет доступа') instanceof Error).toBe(true);
  expect(new RequestError(403,'Нет доступа').status).toBe(403);
  expect(new RequestError(403,'Нет доступа').message).toBe('Нет доступа');
});
