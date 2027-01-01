import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { registerApi } from '../../../../studio/server/api.js';
import { CadObjects } from './cad-objects.js';
import { assertCadObjectRoot, type WebOptions } from './config.js';
import { studioLocation } from './studio-entry.js';
import type { Session } from './storage.js';

const prefix='/api/web/studio/';
const efforts=['high','low','max'] as const;
const policy=[
  "default-src 'self'", "script-src 'self'", "frame-ancestors 'none'", "object-src 'none'", "base-uri 'none'",
  "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "connect-src 'self' blob: data:",
].join('; ');

export async function registerStudioRoutes(app:FastifyInstance,pool:Pool,options:WebOptions,
  currentSession:(request:FastifyRequest)=>Promise<Session|null>){
  const {studio,publicOrigin,cadObjectRoot,invites,systemAdministratorOwners}=options;
  if(!studio || !publicOrigin || !cadObjectRoot)return;
  const {staticRoot,exporter,skpConverter,workspaceId}=studio;
  await assertCadObjectRoot(cadObjectRoot,staticRoot);
  const privateArchive=join(cadObjectRoot,'studio-private');
  // Никакой раздачи файлов с тома. Проверяем права и отсутствие перехода по ссылке до первого импорта.
  await new CadObjects(privateArchive).prepare();

  // Фрагмент старой клиентской ссылки видит только браузер. Проверяем его до запуска Студии.
  const html=(await readFile(join(staticRoot,'index.html'),'utf8'))
    .replace('<head>','<head><script src="/assets/pero-client-entry.js"></script>')
    .replace('</head>','<meta name="pero-live" content="team"></head>');
  const assets=join(staticRoot,'assets');
  const files=new Map<string,Buffer>();
  for(const entry of await readdir(assets,{withFileTypes:true})){
    if(entry.isFile() && /^[a-zA-Z0-9._-]+\.(js|css)$/.test(entry.name))
      files.set(entry.name,await readFile(join(assets,entry.name)));
  }

  app.get('/studio',async(request,reply)=>{
    reply.header('Referrer-Policy','no-referrer');
    return reply.redirect(studioLocation(request.url),308);
  });
  app.register(async studioApp=>{
    studioApp.addHook('onRequest',async(request,reply)=>{
      reply.header('Referrer-Policy','no-referrer');
      reply.header('X-Robots-Tag','noindex, nofollow');
      reply.header('Content-Security-Policy',policy);
      if(request.method==='POST' &&
        (request.headers['x-pero-request']!=='1' || request.headers.origin!==publicOrigin))
        return reply.code(403).send({error:'Откройте студию на сайте PERO CAD.'});
    });
    studioApp.get('/',{prefixTrailingSlash:'slash'},async(_,reply)=>reply.type('text/html; charset=utf-8').send(html));
    studioApp.get<{Params:{file:string}}>('/assets/:file',async(req,reply)=>{
      const bytes=files.get(req.params.file);
      if(!bytes)return reply.code(404).send();
      return reply.type(req.params.file.endsWith('.js')?'text/javascript':'text/css').send(bytes);
    });

    registerApi(studioApp,{
      execution:'external',workspaceId,origin:publicOrigin+prefix,skpConverter,
      team:{invites,systemAdministratorOwners,currentSession},
      backend:{pool,privateArchive,exporter},
      profiles:efforts.map(reasoning=>({id:'deepseek-'+reasoning,title:'DeepSeek V4.1 Flash 1214',reasoning})),
    });
  },{prefix:'/studio'});
}
