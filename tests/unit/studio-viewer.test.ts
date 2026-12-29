import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {mkdtemp,readdir,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import fastify,{type FastifyInstance} from 'fastify';
import {registerViewer} from '../../studio/server/viewer.js';

let root:string;
let app:FastifyInstance;
const payload=Buffer.from('fixture');
const hash=createHash('sha256').update(payload).digest('hex');
const convert=vi.fn(async(_bytes:Buffer,sourceFormat:string)=>({sha256:hash,sourceFormat,glb:'output',issues:[]}));
const upload=(id='b3d',bytes=payload)=>app.inject({method:'POST',url:'/studio-api/view/'+id,
  headers:{'content-type':'application/octet-stream'},payload:bytes});
beforeEach(async()=>{
  root=await mkdtemp(join(tmpdir(),'studio-inbox-'));
  app=fastify();
  convert.mockClear();
  registerViewer(app,{root,converter:convert});
});
afterEach(async()=>{await app.close();await rm(root,{recursive:true,force:true});});

it('принимает файл для просмотра, сохраняет ровно одну копию вне каталога аналогов',async()=>{
  const results=await Promise.all([upload(),upload()]);
  for(const res of results){
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({sourceFormat:'b3d',sha256:hash});
  }
  expect(await readdir(root)).toEqual([hash+'.b3d']);
  expect(convert.mock.calls[0][0]).toEqual(payload);
  expect((await app.inject('/studio-api/view/'+hash+'.b3d')).statusCode).toBe(404);
});

it('при разрыве HTTP-запроса прерывает преобразование и не сохраняет сырой файл',async()=>{
  let begin!:()=>void;
  const started=new Promise<void>(resolve=>{begin=resolve;});
  let aborted=false;
  convert.mockImplementationOnce(async(...args:unknown[])=>{
    const signal=args[4] as AbortSignal|undefined;
    begin();
    await new Promise<void>(resolve=>{
      const timeout=setTimeout(resolve,700);
      signal?.addEventListener('abort',()=>{aborted=true;clearTimeout(timeout);resolve();},{once:true});
    });
    return {sha256:hash,sourceFormat:'skp',glb:'output',issues:[]};
  });
  const url=await app.listen({host:'127.0.0.1',port:0});
  const controller=new AbortController();
  const response=fetch(url+'/studio-api/view/skp',{method:'POST',body:payload,
    headers:{'content-type':'application/octet-stream'},signal:controller.signal}).catch(()=>undefined);
  await started;
  controller.abort();
  await response;
  await vi.waitFor(()=>expect(aborted).toBe(true),{timeout:1200});
  expect(await readdir(root)).toEqual([]);
});

it('отклоняет чужой формат, испорченный и пустой файлы, не меняет исправный архив',async()=>{
  expect((await upload('exe')).statusCode).toBe(400);
  expect((await upload('b3d',Buffer.alloc(0))).statusCode).toBe(400);
  expect(convert).not.toHaveBeenCalled();
  convert.mockRejectedValueOnce(new Error('private data'));
  const r=await upload('skp');
  expect(r.statusCode).toBe(422);
  expect(r.body).not.toContain('private data');
  expect(await readdir(root)).toEqual([]);
  await writeFile(join(root,hash+'.skp'),'changed');
  expect((await upload('skp')).statusCode).not.toBe(200);
  expect(await readdir(root)).toEqual([hash+'.skp']);
});
