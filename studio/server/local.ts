import Fastify, {type FastifyInstance} from 'fastify';
import {join} from 'node:path';
import {readFile} from 'node:fs/promises';
import {studioAssets} from './assets.js';

/** Отдельный локальный стенд одного сотрудника. Многопользовательский вход подключается на сервере сайта. */
export async function localStudio(port:number,root:string,register:(app:FastifyInstance)=>void){
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error('Проверьте порт студии.');
  const host='127.0.0.1:'+port;
  const origin='http://'+host;
  const app=Fastify({logger:false,bodyLimit:64*1024*1024});
  app.addHook('onRequest',async(req,reply)=>{
    reply.header('Cache-Control','no-store');
    reply.header('Cross-Origin-Resource-Policy','same-origin');
    reply.header('X-Content-Type-Options','nosniff');
    reply.header('Referrer-Policy','no-referrer');
    reply.header('Content-Security-Policy',[
      "default-src 'self'", "script-src 'self'", "frame-ancestors 'none'", "object-src 'none'", "base-uri 'none'",
      "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "connect-src 'self' blob: data:",
    ].join('; '));
    const site=req.headers['sec-fetch-site'];
    const write=req.method!=='GET' && req.method!=='HEAD';
    const navigate=req.method==='GET' && req.routeOptions.url==='/' && req.headers['sec-fetch-mode']==='navigate';
    if(req.headers.host!==host || (site && site!=='same-origin' && site!=='none' && !navigate) ||
      (req.headers.origin && req.headers.origin!==origin) ||
      (write && (req.headers.origin!==origin || req.headers['x-pero-request']!=='1')))
      return reply.code(403).send({error:'Откройте студию на этом компьютере.'});
  });
  const html=(await readFile(join(root,'index.html'),'utf8')).replace('</head>','<meta name="pero-live" content="local"></head>');
  app.get('/',async(_,reply)=>reply.type('text/html; charset=utf-8').send(html));
  const files=await studioAssets(root,html);
  app.get<{Params:{file:string}}>('/assets/:file',async(req,reply)=>{
    const asset=files.get(req.params.file);
    if(!asset)return reply.code(404).send();
    return reply.type(asset.type).send(asset.body);
  });
  app.setErrorHandler((err,_,reply)=>{
    const status=err instanceof Error && 'statusCode' in err ? err.statusCode:undefined;
    return reply.code(status===413?413:400).send({error:status===413?
      'Вложения слишком велики. Уменьшите изображения.':'Не удалось выполнить запрос. Проверьте данные.'});
  });
  register(app);
  return app;
}
