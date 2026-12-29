import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ImageContent } from '@earendil-works/pi-ai';
import { afterEach, expect, it, vi } from 'vitest';
import { connectLibrary } from '../../studio/library/connect.js';
import { saveSnapshot } from '../../studio/library/files.js';
import type { SnapshotData } from '../../studio/library/snapshot.js';
import { libraryTools } from '../../studio/library/tools.js';

const roots:string[]=[];
afterEach(async()=>{
  for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});
});

const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const image:ImageContent={type:'image',mimeType:'image/png',data:'AAEC'};
async function fixture() {
  const root=await mkdtemp(join(tmpdir(),'studio-connect-'));
  roots.push(root);
  const bytes=Buffer.from(image.data,'base64'), ref='1'.repeat(20);
  const data:SnapshotData={
    version:1,dict:{family:['Шкаф'],fit:[],hint:[],role:[],stock:[],labels:[]},codebook:[],
    records:[{key:'one',model:{key:'one',components:[],placements:[],catalog:[['desk',0,[720,490,810]]]},
      indexable:[],assignments:[],nodes:[]}],
    sources:[{key:'one',format:'skp',links:[{project:'private',product:'hidden',priority:'engineering'}]}],
    sketches:[{group:'private',modelKeys:['one'],images:[{ref,hash:sha(bytes)}],ambiguous:false,relation:'sameRecordOnly'}],
  };
  const id=await saveSnapshot(root,data,async()=>bytes);
  const encoded=Buffer.alloc(16);
  encoded.writeFloatLE(1,0);
  encoded.writeFloatLE(1,12);
  const text={
    encode:vi.fn(async(_text:string,_signal?:AbortSignal)=>({model:'words',embedding:[3,4]})),
    metadata:{model:'words',dimension:2,snapshot:id,positions:{'M:one':0,['I:'+ref]:1},hash:sha(encoded)},
    bytes:encoded,
  };
  const vision={
    encode:vi.fn(async(_image:ImageContent,_signal?:AbortSignal)=>({model:'pictures',embedding:[0,1]})),
    metadata:{model:'pictures',embeddings:{[ref]:[0,2]},hashes:{[ref]:sha(bytes)}},
  };
  return {root,id,ref,text,vision,bytes};
}

it('связывает сохранённый снимок с обоими индексами и инструментами Pi',async()=>{
  const {root,id,text,vision,ref,bytes}=await fixture();
  const library=await connectLibrary(root,id,{text,vision});
  expect(await library.snapshot.image(ref)).toEqual(bytes);
  expect(text.encode).not.toHaveBeenCalled();
  expect(vision.encode).not.toHaveBeenCalled();
  const [tool]=libraryTools(library,()=>[image],true);
  expect(tool.name).toBe('search_library');
  const prompt='Фигурная полка под мой эскиз';
  const signal=new AbortController().signal;
  const args={text:prompt,imageIndex:0,kind:'model'} as const;
  const result=await tool.execute('call',args as Parameters<typeof tool.execute>[1] & {ref:string},signal);
  expect(text.encode).toHaveBeenCalledWith(prompt,signal);
  expect(vision.encode).toHaveBeenCalledWith(image,signal);
  const block=result.content[0];
  if(block.type!=='text')throw new Error('Результат не найден.');
  expect(JSON.parse(block.text)).toMatchObject({items:[{
    ref:'M:one',semantic:.6,visual:{ref:'I:'+ref,score:1},
  }],notes:[]});
});

it('разрешает отдельные адаптеры и сохраняет доступ к данным без векторного поиска',async()=>{
  const {root,id,text,vision,ref}=await fixture();
  const a=await connectLibrary(root,id,{text});
  expect(a.visual).toBeUndefined();
  expect((await a.semantic!('Книжный стеллаж')).get('I:'+ref)).toBeCloseTo(.8);
  const b=await connectLibrary(root,id,{vision});
  expect(b.semantic).toBeUndefined();
  expect((await b.visual!(image)).get('I:'+ref)).toBe(1);
  const plain=await connectLibrary(root,id,{});
  expect(plain.semantic).toBeUndefined();
  expect(plain.visual).toBeUndefined();
  expect(plain.snapshot.data.records).toHaveLength(1);
});

it('не подключает повреждённый или чужой индекс даже при другом работоспособном адаптере',async()=>{
  const {root,id,text,vision,ref}=await fixture();
  const wrong={...text,metadata:{...text.metadata,positions:{'M:other':0,['I:'+ref]:1}}};
  await expect(connectLibrary(root,id,{text:wrong,vision})).rejects.toThrow(/индекс/i);
  text.bytes.fill(0);
  await expect(connectLibrary(root,id,{text,vision})).rejects.toThrow(/индекс/i);
  vision.metadata.hashes[ref]='b'.repeat(64);
  await expect(connectLibrary(root,id,{vision})).rejects.toThrow(/индекс/i);
  await expect(connectLibrary(root,'c'.repeat(64),{})).rejects.toThrow(/снимок/i);
  expect(text.encode).not.toHaveBeenCalled();
  expect(vision.encode).not.toHaveBeenCalled();
});

it('отменяет до кодирования и не использует результат после отмены во время вызова',async()=>{
  const {root,id,text,vision}=await fixture();
  const controller=new AbortController();
  vision.encode.mockImplementationOnce(async()=>{
    controller.abort();
    return {model:'pictures',embedding:[1,0]};
  });
  const a=await connectLibrary(root,id,{text,vision});
  await expect(a.semantic!('Модель',AbortSignal.abort())).rejects.toMatchObject({name:'AbortError'});
  expect(text.encode).not.toHaveBeenCalled();
  await expect(a.visual!(image,controller.signal)).rejects.toMatchObject({name:'AbortError'});
});
