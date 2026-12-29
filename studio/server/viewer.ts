import type { FastifyInstance } from 'fastify';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, lstat, open, link, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { convertFile } from './convert.js';

type Format='b3d'|'skp';
type Converter=(bytes:Buffer,format:Format,name:string,executable?:string,signal?:AbortSignal)=>Promise<{sha256:string}>;
type Options={root:string;converter?:Converter;skpConverter?:string};
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');

// Поступления храним отдельно от проверенной инженерной базы.
// В каталог аналогов без дедупликации и инженерного контроля они не попадают.
async function receive(root:string,bytes:Buffer,key:string,format:Format) {
  await mkdir(root,{mode:0o700,recursive:true});
  const folder=await lstat(root);
  if(!folder.isDirectory() || (process.platform!=='win32' && (folder.mode&0o077)!==0))
    throw new Error('Недоступен закрытый каталог просмотра.');
  const temp=join(root,randomUUID()+'.tmp');
  const dest=join(root,key+'.'+format);
  const out=await open(temp,'wx',0o600);
  try{
    try{await out.writeFile(bytes);await out.sync();}finally{await out.close();}
    try{await link(temp,dest);}
    catch(e){
      if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;
      const stat=await lstat(dest);
      if(!stat.isFile() || stat.size!==bytes.length)throw e;
      const existing=await open(dest,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
      try{if(hash(await existing.readFile())!==key)throw e;}finally{await existing.close();}
    }
  }finally{await unlink(temp);}
}

export function registerViewer(app:FastifyInstance,{root,converter=convertFile,skpConverter}:Options) {
  if(!isAbsolute(root))throw new Error('Требуется закрытый каталог просмотра.');
  app.register(async routes=>{
    routes.addContentTypeParser('application/octet-stream',{parseAs:'buffer',bodyLimit:250*1024*1024},
      (_request,bytes,done)=>done(null,bytes));
    routes.post<{Params:{format:string}}>('/studio-api/view/:format',{bodyLimit:250*1024*1024},async(request,reply)=>{
      const {format}=request.params;
      const buffer=request.body;
      if((format!=='b3d'&&format!=='skp')||!Buffer.isBuffer(buffer)||!buffer.length)
        return reply.code(400).send({error:'Выберите непустой файл B3D или SKP.'});
      const pending=new AbortController();
      const cancel=()=>{if(!reply.raw.writableEnded)pending.abort();};
      reply.raw.once('close',cancel);
      if(reply.raw.destroyed){pending.abort();return;}
      const key=hash(buffer);
      let result;
      try{
        result=await converter(buffer,format,'Модель.'+format,skpConverter,pending.signal);
        if(result.sha256!==key)throw new Error('За время чтения файл изменился.');
      }catch{
        return reply.code(422).send({error:'Не удалось открыть '+format.toUpperCase()+'. Проверьте содержимое файла и поддержку его версии.'});
      }
      if(pending.signal.aborted || reply.raw.destroyed)return;
      try{await receive(root,buffer,key,format);}
      catch{return reply.code(503).send({error:'Не удалось проверить сохранение исходной модели.'});}
      return result;
    });
  });
}
