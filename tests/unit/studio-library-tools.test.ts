import { expect,it,vi } from 'vitest';
import sharp from 'sharp';
import { libraryTools, type Library } from '../../studio/library/tools.js';
import type { Query } from '../../studio/library/search.js';
import type { SnapshotData } from '../../studio/library/snapshot.js';

function setup() {
  const data:SnapshotData={
    version:1,dict:{family:[]},codebook:[],
    sources:[{key:'one',format:'skp',links:[{project:'private',product:'hidden',priority:'engineering'}]}],
    records:[{key:'one',model:{key:'one',components:[],placements:[],catalog:[]},assignments:[],nodes:[],indexable:[]}],
    sketches:[{group:'private',modelKeys:['one'],images:[{hash:'secret',ref:'photo'}],ambiguous:false,relation:'sameRecordOnly'}],
  };
  const image=vi.fn(async()=>sharp({create:{width:50,height:25,channels:3,background:'#223344'}}).jpeg().toBuffer());
  const semantic=vi.fn(async(_text:string)=>new Map([['M:one',.96]]));
  const visual=vi.fn(async(_image:unknown)=>new Map([['I:photo',.82]]));
  const library:Library={snapshot:{data,image},semantic,visual};
  const attached={type:'image',mimeType:'image/png',data:'AAEC'} as const;
  const tools=libraryTools(library,()=>[attached],true);
  function run(name:'search_library'|'read_library'|'view_sketch',input:Query & {imageIndex?:number;ref?:string}){
    if(name==='search_library')return tools[0].execute('call',input);
    const tool=name==='read_library'?tools[1]:tools[2];
    if(!tool || !input.ref)throw new Error(name);
    return tool.execute('call',{ref:input.ref});
  }
  return {run,library,semantic,visual,image,attached};
}

it('связывает запрос по фото и тексту с карточкой и эскизом, не выдаёт служебные поля',async()=>{
  const {run,semantic,visual,attached,image}=setup();
  const response=await run('search_library',{text:'сначала рассмотри плавный изгиб',imageIndex:0,kind:'model'});
  expect(JSON.stringify(response)).toContain('M:one');
  expect(JSON.stringify(response)).not.toMatch(/secret|private|hidden|AAEC/);
  expect(semantic.mock.calls[0][0]).toBe('сначала рассмотри плавный изгиб');
  expect(visual.mock.calls[0][0]).toEqual(attached);
  expect(image).not.toHaveBeenCalled();
  const meta=await run('read_library',{ref:'I:photo'});
  expect(JSON.stringify(meta)).toContain('sameRecordOnly');
  const sketch=await run('view_sketch',{ref:'I:photo'});
  expect(sketch.content[0]).toMatchObject({type:'image',mimeType:'image/jpeg'});
  expect(image).toHaveBeenCalledWith('photo');
});

it('не разрешает получить изображение из другого снимка и не заменяет отсутствующее фото поиском по тексту',async()=>{
  const {run,image}=setup();
  await expect(run('view_sketch',{ref:'I:another'})).rejects.toThrow();
  await expect(run('search_library',{imageIndex:2})).rejects.toThrow();
  expect(image).not.toHaveBeenCalled();
});

it('при ошибке векторизации сообщает об этом, оставляет доступными точный поиск и переходы по ссылке',async()=>{
  const {run,semantic}=setup();
  semantic.mockRejectedValueOnce(new Error('private-dir'));
  const partial=await run('search_library',{text:'SketchUp'});
  expect(JSON.stringify(partial)).toMatch(/вектор/i);
  expect(JSON.stringify(partial)).not.toContain('private-dir');
  expect(JSON.stringify(partial)).toContain('M:one');
  await run('search_library',{article:'D333'});
  expect(semantic).toHaveBeenCalledOnce();
});

it('при текстовом подключении не предлагает инструмент просмотра эскизов',()=>{
  const {library}=setup();
  expect(libraryTools(library,()=>[],false).map(t=>t.name)).toEqual(['search_library','read_library']);
});
