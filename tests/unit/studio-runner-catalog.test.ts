import {link,mkdtemp,rename,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it,vi} from 'vitest';
import * as mesh from '../../packages/web-model/src/approval-b3d-runner-sample.js';
import {loadRunnerCatalog,readRunnerPair} from '../../studio/library/runner-catalog.js';
import {hash,items,manifest,samples} from './approval3d-runner-assembly-fixture.js';

const folders:string[]=[];
afterEach(async()=>{
  vi.restoreAllMocks();
  for(const path of folders.splice(0))await rm(path,{recursive:true,force:true});
});

async function fixture(source=manifest){
  const root=await mkdtemp(join(tmpdir(),'studio-runner-'));
  folders.push(root);
  const bytes=JSON.stringify(source);
  const index=JSON.stringify({version:1,kind:'drawer-runner-templates',releaseAllowed:false,
    manifestSha256:hash(bytes),items});
  await writeFile(join(root,'index.json'),index);
  await writeFile(join(root,'manifest.json'),bytes);
  for(const {record,data} of samples)await writeFile(join(root,record.file),data);
  return {root,digest:hash(index)};
}

// У учебного B3D настоящие контейнеры, но вместо геометрии — условные двоичные поля.
// Только для тестов хранения подменяем разбор сеток. Отдельно проверяем отказ реального парсера.
function acceptTeachingMeshes(){
  return vi.spyOn(mesh,'readRunnerSample').mockReturnValue({
    tags:new WeakMap(),root:{name:'Obj',value:undefined,children:[]},entries:new Map(),
  });
}

it('связывает карточки с паспортом без передачи исходных файлов и сохраняет порядок подбора',async()=>{
  const geometry=acceptTeachingMeshes();
  const {root,digest}=await fixture({...manifest,references:[...manifest.references].reverse()});
  const catalog=await loadRunnerCatalog(root,digest);
  expect(geometry).toHaveBeenCalledTimes(samples.length);
  expect(catalog.templates.map(t=>t.article)).toEqual(items.map(i=>i.article));
  expect(Object.keys(JSON.parse(JSON.stringify(catalog)))).toEqual(['templates']);
  expect(JSON.stringify(catalog)).not.toContain(root);
  for(const row of catalog.templates){
    const pair=await readRunnerPair(catalog,row.article);
    expect(pair.ref.nominalMm).toBe(row.nominalMm);
    expect(hash(pair.sample)).toBe(pair.ref.sha256);
    expect(pair.manifest.releaseAllowed).toBe(false);
  }
});

it('не принимает учебные заглушки вместо геометрии, даже если хеши совпадают',async()=>{
  const {root,digest}=await fixture();
  await expect(loadRunnerCatalog(root,digest)).rejects.toThrow(/^Не удалось проверить закрытый каталог направляющих\.$/);
});

it('выдаёт свежие копии образцов только для точного артикула проверенного каталога',async()=>{
  acceptTeachingMeshes();
  const {root,digest}=await fixture();
  const catalog=await loadRunnerCatalog(root,digest);
  const card=catalog.templates[0];
  const {minimumIntegerFacadeMm,minimumIntegerWorkingOpeningMm}=manifest.bounds;
  expect(card.facadeInsetMm).toBe((minimumIntegerFacadeMm-minimumIntegerWorkingOpeningMm)/2);
  expect(Object.isFrozen(card.box)).toBe(true);
  expect(Object.isFrozen(card.supportThicknessMm)).toBe(true);
  expect(Object.isFrozen(catalog.templates)).toBe(true);
  const original=await readRunnerPair(catalog,card.article);
  original.sample[0]^=1;
  original.ref.nominalMm++;
  original.manifest.application.gapMm++;
  const copy=await readRunnerPair(catalog,card.article);
  expect(hash(copy.sample)).toBe(copy.ref.sha256);
  expect(copy.ref.nominalMm).toBe(card.nominalMm);
  expect(copy.manifest.application.gapMm).toBe(card.box.gapMm);
  await expect(readRunnerPair(catalog,card.article.toLowerCase())).rejects.toThrow(/каталог/);
  await expect(readRunnerPair({...catalog},card.article)).rejects.toThrow(/каталог/);
});

it('сверяет каждый файл и состав каталога перед измерением',async()=>{
  acceptTeachingMeshes();
  for(const name of ['index.json','manifest.json',samples[1].record.file,'extra.b3d']){
    const {root,digest}=await fixture();
    const catalog=await loadRunnerCatalog(root,digest);
    await writeFile(join(root,name),'личные данные');
    await expect(catalog.recheck()).rejects.toThrow(/^Не удалось проверить закрытый каталог направляющих\.$/);
    await expect(readRunnerPair(catalog,catalog.templates[0].article)).rejects.toThrow(/каталог/);
    await expect(loadRunnerCatalog(root,digest)).rejects.toThrow(/каталог/);
  }
});

it('отклоняет чужой индекс, исчезнувший образец и подмену жёсткой ссылкой',async()=>{
  acceptTeachingMeshes();
  const {root,digest}=await fixture();
  const file=join(root,samples[0].record.file);
  await expect(loadRunnerCatalog(root,hash('подмена'))).rejects.toThrow(/каталог/);
  await expect(loadRunnerCatalog('.',digest)).rejects.toThrow(/каталог/);
  const catalog=await loadRunnerCatalog(root,digest);
  const other=await mkdtemp(join(tmpdir(),'studio-runner-private-'));
  folders.push(other);
  const target=join(other,'private.b3d');
  await rename(file,target);
  await expect(catalog.recheck()).rejects.toThrow(/каталог/);
  await link(target,file);
  await expect(loadRunnerCatalog(root,digest)).rejects.toThrow(/каталог/);
  await expect(catalog.recheck()).rejects.toThrow(/каталог/);
});

it('отклоняет несогласованный паспорт при пересчитанном индексе',async()=>{
  const source=structuredClone(manifest);
  const shape=source.references[0].nodes.find(node=>'triSha256' in node)!;
  shape.triSha256=hash('другие детали');
  const {root,digest}=await fixture(source);
  const check=acceptTeachingMeshes();
  await expect(loadRunnerCatalog(root,digest)).rejects.toThrow(/каталог/);
  expect(check).not.toHaveBeenCalled();
});
