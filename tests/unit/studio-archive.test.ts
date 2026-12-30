import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SessionArchive } from '../../studio/agent/archive.js';
import type { ScreenContext } from '../../studio/agent/screen-types.js';
import type { Snapshot } from '../../studio/agent/workspace.js';

let root: string;
let archive: SessionArchive;
const scope = {workspaceId:'team', itemId:'изделие/../верх'};
const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const history: Message[] = [
  {role:'system',content:'Справка',timestamp:0},
  {role:'user',timestamp:1,content:[{type:'image',mimeType:'image/png',data:'AAEC'}]},
  {role:'assistant',timestamp:2,api:'openai-responses',provider:'one',model:'test',stopReason:'toolUse',
    usage:{input:1,output:2,cacheRead:0,cacheWrite:0,totalTokens:3,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
    content:[{type:'toolCall',id:'call',name:'measure',arguments:{ids:['top']}}]},
  {role:'toolResult',toolCallId:'call',toolName:'measure',isError:false,timestamp:3,
    content:[{type:'text',text:'430 мм'}]},
];

beforeEach(async()=>{
  root = await mkdtemp(join(tmpdir(),'pero-archive-'));
  archive = new SessionArchive(root);
});
afterEach(async()=>{ await rm(root,{recursive:true,force:true}); });

it('восстанавливает историю с изображениями и инструментами после перезапуска, без имени изделия в пути',async()=>{
  const ref = await archive.save(scope,{history});
  expect(ref).toMatch(/^[a-f0-9]{64}$/);
  expect(await new SessionArchive(root).load(scope,ref)).toEqual({history});
  const files = await readdir(root);
  expect(files).toHaveLength(1);
  expect(files[0]).not.toMatch(/team|изделие|верх/);
  if(process.platform!=='win32') expect((await stat(join(root,files[0]))).mode & 0o077).toBe(0);
});

it('сохраняет кадр конкретного сообщения отдельно от истории и прежних записей версии 1',async()=>{
  const input=history.slice(1,2);
  const screen:ScreenContext={revisionId:'6a1e112a-efd8-4956-b1c1-3bab168a3670',source:'sketch',
    sha256:sha('эскиз'),turnSeq:15,frame:{jpeg:'/9j/2Q==',xray:false,grid:true,dimensions:true,
      selected:{id:'b3d-101',sourceId:'face',name:'Фасад'},hidden:['b3d-102'],
      transparent:['b3d-103'],motions:[{id:'import-motion-b3d-112',open:.75}]}};
  const expected=structuredClone(screen);
  const old=await archive.save(scope,{history:input});
  const saved=archive.save(scope,{history:input,screen});
  screen.frame!.jpeg='AA==';
  screen.frame!.selected!.name='Переименовано';
  const ref=await saved;
  expect(ref).not.toBe(old);
  const copy=await new SessionArchive(root).load(scope,ref);
  expect(copy).toEqual({history:input,screen:expected});
  expect(JSON.stringify(copy.history)).not.toContain(expected.frame!.jpeg);
  const meta=JSON.parse(await readFile(join(root,ref+'.session'),'utf8'));
  expect(meta).toEqual({version:1,history:input,screen:expected});
  expect(await archive.load(scope,old)).toEqual({history:input});
  await expect(archive.load({...scope,itemId:'other'},ref)).rejects.toThrow();
  await expect(archive.save(scope,{history,screen:expected})).rejects.toThrow();
  await expect(archive.save(scope,{history:input,screen:expected,snapshot:fixture()})).rejects.toThrow();
});

it('не раскрывает историю другой рабочей области или изделия и не принимает путь вместо ссылки',async()=>{
  const ref=await archive.save(scope,{history});
  for(const other of [{...scope,itemId:'other'}, {...scope,workspaceId:'other'}]){
    await expect(archive.load(other,ref)).rejects.toThrow();
    expect(await archive.save(other,{history})).not.toBe(ref);
  }
  for(const bad of ['../'+ref, ref+'/../'+ref,ref+'\n',ref.toUpperCase()])
    await expect(archive.load(scope,bad)).rejects.toThrow();
});

it('сохраняет параллельные повторы одним файлом и не заменяет прошлую редакцию новой',async()=>{
  const first=await Promise.all(Array.from({length:6},()=>archive.save(scope,{history})));
  expect(new Set(first).size).toBe(1);
  const ref=await archive.save(scope,{history:history.slice(0,2)});
  expect(ref).not.toEqual(first[0]);
  expect((await archive.load(scope,first[0])).history).toHaveLength(4);
  expect(await readdir(root)).toHaveLength(2);
});

it('проверяет целостность всего архива, в том числе истории, без выдачи внутренних путей',async()=>{
  const ref=await archive.save(scope,{history});
  const path=join(root,(await readdir(root))[0]);
  const data=await readFile(path);
  const offset=data.indexOf(Buffer.from('430'));
  expect(offset).toBeGreaterThan(0);
  data[offset]=0x35;
  await writeFile(path,data);
  await expect(archive.load(scope,ref)).rejects.toThrow('Архив сессии недоступен или повреждён.');
  await expect(archive.save(scope,{history})).rejects.toThrow();
  expect(await readFile(path)).toEqual(data);
  expect(await readdir(root)).toHaveLength(1);
});

// Здесь проверяется перенос байтов, не парсинг формата B3D.
function fixture(): Snapshot {
  const b3d=Buffer.from([0,5,8,255]);
  const glb=Buffer.from([2,0,17,255,1]);
  const scene={name:'Модель',units:'mm'};
  const hashes={b3d:sha(b3d),glb:sha(glb),scene:sha(JSON.stringify(scene))};
  return {id:'one',parentId:null,program:{source:'raise ValueError()',params:{w:430}},
    result:{status:'calculated'},artifact:{b3d,glb,scene,hashes,issues:[]}} as unknown as Snapshot;
}

it('сохраняет программу как данные вместе с B3D, GLB и сценой и защищает от последующих изменений буферов',async()=>{
  const snapshot=fixture();
  const saved=archive.save(scope,{history,snapshot});
  snapshot.artifact.b3d[0]=42;
  snapshot.program.params.w=70;
  const ref=await saved;
  const loaded=await archive.load(scope,ref);
  expect(loaded).toEqual({history,snapshot:fixture()});
  expect(Buffer.isBuffer(loaded.snapshot?.artifact.b3d)).toBe(true);
  expect(Buffer.isBuffer(loaded.snapshot?.artifact.glb)).toBe(true);
  loaded.snapshot!.artifact.glb[1]=99;
  expect((await archive.load(scope,ref)).snapshot).toEqual(fixture());
  const path=join(root,(await readdir(root))[0]);
  const data=await readFile(path);
  data[data.length-1]^=1;
  await writeFile(path,data);
  await expect(archive.load(scope,ref)).rejects.toThrow();
});

it('хранит комплекс крепежей с отдельным файлом только при наличии всех счётчиков и разных операций',async()=>{
  const snapshot=fixture(),b3d=Buffer.from('BZ85-тест-крепежа');
  const trial={revisionId:snapshot.id,sourceSha:snapshot.artifact.hashes.b3d,sha256:sha(b3d),callId:'join-id',
    joints:{owners:6,axes:12,connections:2},b3d};
  for(const record of [trial,{...trial,runner:{callId:'r',maker:'Фабрика',article:'J',drawerKeys:['1'],meshes:18,runnerAxes:6}}]){
    const ref=await archive.save(scope,{history,snapshot,trial:record});
    expect((await archive.load(scope,ref)).trial).toEqual(record);
  }
  for(const bad of [{...trial,joints:{owners:0,axes:0,connections:0}},
    {...trial,runner:{callId:'join-id',maker:'Фабрика',article:'J',drawerKeys:['1'],meshes:18,runnerAxes:6}}])
    await expect(archive.save(scope,{history,snapshot,trial:bad})).rejects.toThrow();
});

it('сохраняет независимые установки на панели без направляющих или стяжек',async()=>{
  const snapshot=fixture(),b3d=Buffer.from('BZ85-пример');
  const trial={revisionId:snapshot.id,sourceSha:snapshot.artifact.hashes.b3d,sha256:sha(b3d),callId:'mount',
    hardware:{items:[{key:'a',id:'handle',panel:'p',maker:'Тест',article:'А',title:'Ручка',axes:2}],axes:2},b3d};
  const ref=await archive.save(scope,{history,snapshot,trial});
  expect((await archive.load(scope,ref)).trial).toEqual(trial);
  await expect(archive.save(scope,{history,snapshot,trial:{...trial,hardware:{...trial.hardware,axes:4}}})).rejects.toThrow();
});

it('связывает пробный файл с ходом и исходным B3D, не передаёт его в контекст или следующую редакцию',async()=>{
  const snapshot=fixture();
  const b3d=Buffer.from('BZ85-только для примерки');
  const trial={revisionId:snapshot.id,sourceSha:snapshot.artifact.hashes.b3d,sha256:sha(b3d),callId:'measure-id',
    article:'T/400',maker:'Образец',drawerKeys:['["left","right"]'],meshes:18,runnerAxes:6,b3d};
  const ref=await archive.save(scope,{history,snapshot,trial});
  const loaded=await new SessionArchive(root).load(scope,ref);
  expect(loaded.trial).toEqual(trial);
  expect(Buffer.isBuffer(loaded.trial?.b3d)).toBe(true);
  expect(loaded.trial!.b3d.buffer.byteLength).toBe(b3d.length);
  expect(loaded.snapshot).toEqual(snapshot);
  expect(loaded.history).toEqual(history);
  expect((await archive.load(scope,await archive.save(scope,{history,snapshot}))).trial).toBeUndefined();
  for(const change of [{revisionId:'two'},{sha256:trial.sourceSha},{sourceSha:trial.sha256},{b3d:Buffer.from('чужой файл')}]){
    await expect(archive.save(scope,{history,snapshot,trial:{...trial,...change}})).rejects.toThrow();
  }
  await expect(archive.save(scope,{history,trial})).rejects.toThrow();
});

it.each(['b3d','glb','scene'] as const)('отвергает подмену %s в исходной сборке до публикации файла',async key=>{
  const snapshot=fixture();
  if(key==='scene') snapshot.artifact.scene.name='Другая сцена';
  else snapshot.artifact[key][1]^=1;
  await expect(archive.save(scope,{history,snapshot})).rejects.toThrow('Не удалось сохранить архив сессии.');
  expect(await readdir(root)).toEqual([]);
});
