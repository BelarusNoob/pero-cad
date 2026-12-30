import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import sharp from 'sharp';
import type {Api,Model} from '@earendil-works/pi-ai';
import {defaultDecorCatalog} from '../../packages/web-model/src/decor-catalog.js';
import * as textureLibrary from '../../packages/web-model/src/texture-library.js';
import {createDesigner} from '../../studio/agent/loop.js';
import {handbook} from '../../studio/agent/handbook.js';
import type {Workspace} from '../../studio/agent/workspace.js';
import {resolveDecor} from '../../studio/library/finishes.js';

beforeEach(()=>{
  vi.stubEnv('PERO_FACADE_DIR','');
  vi.stubEnv('PERO_TEXTURE_DIR','');
});
afterEach(()=>vi.unstubAllEnvs());

const id='facade-egger-h1113';
const name='Egger H1113 Дуб Канзас коричневый';
function agent(images=false){
  const model:Model<Api>={id:'local',provider:'private',api:'openai-responses',baseUrl:'https://example.test',
    name:'Test',reasoning:true,contextWindow:32000,maxTokens:4000,input:images?['text','image']:['text'],
    cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
  const designer=createDesigner({workspace:{} as Workspace,provider:{model,
    streamFn:()=>{throw Error('Для просмотра каталога не нужен вызов модели.');}}});
  return designer.state;
}
async function lookup(args:Record<string,unknown>,images=false){
  const tool=agent(images).tools!.find(t=>t.name==='material_catalog')!;
  const result=await tool.execute('lookup',args as never);
  const text=result.content.find(c=>c.type==='text');
  if(!text||text.type!=='text')throw Error('Нет описания.');
  expect(text.text).not.toMatch(/textureFile|thumbFile|[\\/]\w+\.jpg|[A-Za-z]:\\\\|file:\/\//i);
  return {data:JSON.parse(text.text),image:result.content.find(c=>c.type==='image')};
}

it('связывает точный ID с артикулом, цветом и двумя независимыми шагами карточки',()=>{
  expect(resolveDecor({id})).toEqual({name,color:'#9E825D',
    texture:{image:id,rotationDeg:90,scaleMm:1000,scaleMmY:582.3},
    product:{manufacturer:'Egger',article:'H1113',decor:'Дуб Канзас коричневый'}});
  expect(resolveDecor({id,rotationDeg:-405,scaleMm:125})).toMatchObject({
    texture:{image:id,rotationDeg:315,scaleMm:125,scaleMmY:582.3}});
  expect(resolveDecor({id,rotationDeg:720,scaleMmY:1_000_000,scaleMm:.001}).texture)
    .toMatchObject({rotationDeg:0,scaleMm:.001,scaleMmY:1_000_000});
  for(const choice of [{id:name},{id:'../file.jpg'},{id:'unknown'},{id,rotationDeg:NaN},
    {id,scaleMm:0},{id,scaleMmY:1_000_001},{id,scaleMmY:Infinity}])
    expect(()=>resolveDecor(choice)).toThrow();
});

it('поиск доступен без базы заказов, выдаёт компактные страницы и совмещает условия',async()=>{
  const first=(await lookup({limit:3})).data;
  expect(first).toMatchObject({total:1911,next:3,facadeCount:1907});
  expect(first.items).toHaveLength(3);
  const second=(await lookup({offset:first.next,limit:3})).data;
  expect(new Set([...first.items,...second.items].map(x=>x.id)).size).toBe(6);
  expect(JSON.stringify(first)).not.toContain('rotationDeg');
  const found=await lookup({brand:'EGGER',code:'h1113',name:'канзас',category:'wood'});
  expect(found.data).toMatchObject({total:1,items:[{id,brand:'Egger',code:'H1113',name:'Дуб Канзас коричневый'}]});
  expect((await lookup({q:'КАНЗАС H1113 egger'})).data.items).toMatchObject([{id}]);
  expect((await lookup({brand:'Egger',code:'H1113',category:'stone'})).data.items).toEqual([]);
  expect((await lookup({q:'неизвестный образец 73517'})).data.total).toBe(0);
});

it('не обходит внешнюю директорию текстур для четырёх штатных образцов',async()=>{
  const listing=vi.spyOn(textureLibrary,'listTextureAssets').mockReturnValue([]);
  try{
    const {data}=await lookup({limit:4});
    expect(listing).not.toHaveBeenCalled();
    expect(data.items.map((row:{id:string})=>row.id).sort()).toEqual(
      ['cast-concrete','light-travertine-grain','oak-veneer','pale-oak-grain']);
    await expect(lookup({id:'texture-'+'a'.repeat(40)})).rejects.toThrow();
    expect(listing).not.toHaveBeenCalled();
  }finally{listing.mockRestore();}
});

it('показывает образец только для одного выбранного ID и только если модель принимает изображения',async()=>{
  expect((await lookup({id,preview:true})).image).toBeUndefined();
  expect((await lookup({id},true)).image).toBeUndefined();
  expect((await lookup({q:'дуб',preview:true,limit:2},true)).image).toBeUndefined();
  const result=await lookup({id,preview:true},true);
  expect(result.data).toMatchObject({item:{id,brand:'Egger',code:'H1113'},resolved:resolveDecor({id})});
  if(result.image?.type!=='image')throw Error('Нет миниатюры.');
  const metadata=await sharp(Buffer.from(result.image.data,'base64')).metadata();
  expect(Math.max(metadata.width!,metadata.height!)).toBeLessThanOrEqual(256);
  expect(result.image.mimeType).toBe('image/jpeg');
});

it('у локальной фактуры нет выдуманного производителя, справка разделяет картинку и направление волокон',async()=>{
  const builtin=resolveDecor({id:'oak-veneer'});
  expect(builtin.name).toBe('Дубовый шпон');
  expect(builtin.product).toBeUndefined();
  expect(builtin.color).toMatch(/^#[0-9A-Fa-f]{6}$/);
  expect(builtin.texture).toMatchObject({image:'oak-veneer',scaleMm:390,scaleMmY:390});
  expect((await lookup({category:'wood',q:'шпон'})).data.items).toContainEqual(
    expect.objectContaining({id:'oak-veneer',name:builtin.name}));
  expect(agent().systemPrompt).toContain('material_catalog');
  const help=handbook('material');
  for(const key of ['material_catalog','s.build().scene','decor','rotationDeg','grain','scaleMmY'])expect(help).toContain(key);
  expect(help).toContain('"rotationDeg": 0');
  expect(help).toContain('["grain"] = "v"');
  expect(handbook()).toContain('material');
});

it('не заменяет отсутствующее изображение похожим и не раскрывает файловое расположение',async()=>{
  const folder=await mkdtemp(join(tmpdir(),'studio-decor-test-'));
  const entry=defaultDecorCatalog().find(id)!;
  try{
    vi.stubEnv('PERO_FACADE_DIR',folder);
    const empty=(await lookup({})).data;
    expect(empty).toMatchObject({facadeCount:0,total:4});
    expect(empty.note).toMatch(/недоступ|не подключ/i);
    await writeFile(join(folder,'manifest.json'),JSON.stringify({decors:[entry]}));
    vi.stubEnv('PERO_FACADE_DIR','');
    defaultDecorCatalog();
    vi.stubEnv('PERO_FACADE_DIR',folder);
    expect(()=>resolveDecor({id})).toThrow(/изображен/i);
    await expect(lookup({id,preview:true},true)).rejects.toThrow(/изображен/i);
    expect((await lookup({code:'H1113'})).data.items).toMatchObject([{id,available:false}]);
    expect(resolveDecor({id:'oak-veneer'}).texture.image).toBe('oak-veneer');
  }finally{await rm(folder,{recursive:true,force:true});}
});
