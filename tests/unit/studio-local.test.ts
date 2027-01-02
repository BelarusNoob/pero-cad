import {afterEach,beforeEach,expect,it} from 'vitest';
import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type { FastifyInstance } from 'fastify';
import {localStudio} from '../../studio/server/local.js';

const host='127.0.0.1:5191';
const origin='http://'+host;
let root:string;
let app:FastifyInstance;
beforeEach(async()=>{
  root=await mkdtemp(join(tmpdir(),'studio-local-'));
  await mkdir(join(root,'assets'));
  await writeFile(join(root,'index.html'),'<html><head><link rel="icon" href="/assets/favicon-local.svg"></head><body></body></html>');
  await writeFile(join(root,'assets','favicon-local.svg'),'<svg/>');
  await writeFile(join(root,'assets','favicon-other.svg'),'private');
  await writeFile(join(root,'assets','app-test.js'),'safe');
  await writeFile(join(root,'assets','app.css'),"@font-face{src:url('./plex.woff2')}@font-face{src:url(/assets/code.woff2)}");
  await writeFile(join(root,'assets','plex.woff2'),'cyrillic');
  await writeFile(join(root,'assets','code.woff2'),'mono');
  await writeFile(join(root,'assets','unrelated.woff2'),'private');
  await writeFile(join(root,'accidental.json'),'secret');
  app=await localStudio(5191,root,s=>{
    s.get('/studio-api/items',async()=>({ok:true}));
    s.post('/studio-api/message',async()=>({ok:true}));
  });
});
afterEach(async()=>{await app?.close();await rm(root,{recursive:true,force:true});});

it('отдаёт рабочую страницу и только ресурсы приложения',async()=>{
  const front=await app.inject({url:'/',headers:{host}});
  expect(front.body).toContain('pero-live');
  const deepLink=await app.inject({url:'/?item=example',headers:{host,'sec-fetch-site':'cross-site','sec-fetch-mode':'navigate'}});
  expect(deepLink.body).toContain('pero-live');
  expect(front.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  expect((await app.inject({url:'/assets/app-test.js',headers:{host}})).body).toBe('safe');
  expect((await app.inject({url:'/accidental.json',headers:{host}})).statusCode).toBe(404);
  expect((await app.inject({url:'/assets/%2e%2e%2faccidental.json',headers:{host}})).body).not.toContain('secret');
});

it('отдаёт только подключённые из CSS файлы WOFF2 с корректным MIME',async()=>{
  const asset=(file:string)=>app.inject({url:'/assets/'+file,headers:{host}});
  const font=await asset('plex.woff2');
  expect(font.headers['content-type']).toBe('font/woff2');
  expect(font.body).toBe('cyrillic');
  expect((await asset('code.woff2')).body).toBe('mono');
  expect((await asset('unrelated.woff2')).statusCode).toBe(404);
});

it('отдаёт только значок этой сборки и закрывает доступ к другим SVG',async()=>{
  const icon=await app.inject({url:'/assets/favicon-local.svg',headers:{host}});
  expect(icon.headers['content-type']).toContain('image/svg+xml');
  expect(icon.body).toBe('<svg/>');
  expect((await app.inject({url:'/assets/favicon-other.svg',headers:{host}})).statusCode).toBe(404);
});

it('отклоняет чужой Host, межсайтовые чтения и команды без Origin',async()=>{
  const url='/studio-api/items';
  for(const headers of [{host:'foreign.test'},{host,'sec-fetch-site':'cross-site'},{host,origin:'https://other.invalid'}])
    expect((await app.inject({url,headers})).statusCode).toBe(403);
  const post=(headers:Record<string,string>)=>app.inject({url:'/studio-api/message',headers,method:'POST',payload:{}});
  expect((await post({host})).statusCode).toBe(403);
  expect((await post({host,origin})).statusCode).toBe(403);
  expect((await post({host,origin,'x-pero-request':'1'})).statusCode).toBe(200);
});
