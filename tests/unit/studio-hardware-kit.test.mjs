import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {link,mkdir,mkdtemp,readFile,readdir,realpath,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadHardwareCatalog,readHardware} from '../../studio/library/hardware-catalog.ts';
import {buildHardwareKit} from '../../scripts/acceptance/studio-hardware-kit.mts';

const repo=fileURLToPath(new URL('../../',import.meta.url));
const cli=join(repo,'scripts','acceptance','studio-hardware-kit.mts');
const run=(...args)=>promisify(execFile)(process.execPath,['--import','tsx',cli,...args],{cwd:repo,windowsHide:true});
const hash=data=>createHash('sha256').update(data).digest('hex');
const absent=path=>assert.rejects(stat(path),{code:'ENOENT'});
const marker='PRIVATE_EXAMPLE';
const fixture=id=>({
  id,maker:'Учебный завод',article:'A-1',title:'Пример',notes:[marker],fit:{thicknessMm:19},
  parts:[{type:3001,anchor:'surface',bind:'host',targets:['host'],name:'Кнопка',origin:[0,0,0],rotation:[0,0,0,1],
    record:{Name:'Кнопка',DatumMode:1,ParamOffset:0,MinX:-5,MinY:-5,MinZ:-19,MaxX:5,MaxY:5,MaxZ:5,
      RotHoleIndex:1,RotEdgeIndex:-1,
      Holes:[{X:0,Y:0,Z:0,DirX:0,DirY:0,DirZ:-1,Radius:2,Depth:19,DrillMode:1}]}}]});
async function setup(t,ids=['point']){
  const root=await mkdtemp(join(await realpath(tmpdir()),'hardware-kit-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const source=join(root,'Папка карточек'),out=join(root,'Выпуск 1');
  await mkdir(source);
  for(const id of ids)await writeFile(join(source,id+'.json'),JSON.stringify(fixture(id)));
  return {root,source,out};
}

test('новая локальная версия принимается штатным загрузчиком, сортировка и хеш воспроизводимы',async t=>{
  const {root,source,out}=await setup(t,['part-3','part-1','part-2']);
  const {stdout,stderr}=await run('--source',source,'--out',out);
  assert(!stdout.includes(root)&&!stdout.includes(marker));
  assert.equal(stderr,'');
  const pin=(await readFile(join(out,'hardware-sha256'),'utf8')).trim();
  assert.match(pin,/^[a-f0-9]{64}$/);
  assert(stdout.includes(pin));
  const folder=join(out,'hardware-kit');
  const index=await readFile(join(folder,'index.json'));
  assert.equal(hash(index),pin);
  const loaded=await loadHardwareCatalog(folder,pin);
  assert.deepEqual(loaded.templates.map(t=>t.id),['part-1','part-2','part-3']);
  for(const {id} of loaded.templates){
    assert.deepEqual(await readHardware(loaded,id),fixture(id));
    assert.deepEqual(await readFile(join(folder,id+'.json')),await readFile(join(source,id+'.json')));
  }
  assert.deepEqual((await readdir(out)).sort(),['hardware-kit','hardware-sha256']);
  assert.deepEqual((await readdir(source)).sort(),['part-1.json','part-2.json','part-3.json']);
  const second=await buildHardwareKit(source,join(root,'Другая версия'));
  assert.deepEqual(second,{count:3,sha256:pin});
  if(process.platform!=='win32')for(const path of [out,folder,join(folder,'index.json'),join(out,'hardware-sha256')])
    assert.equal((await stat(path)).mode&0o077,0);
});

test('публикует условия монтажа только в проверяемой строке индекса и сохраняет десять файлов побайтно',async t=>{
  const ids=Array.from({length:10},(_,i)=>'part-'+i);
  const {source,out,root}=await setup(t,ids);
  const old=await buildHardwareKit(source,out);
  // Отпечаток синтетического набора, собранного прежней версией без условий монтажа.
  assert.equal(old.sha256,'d6f455467bf1b870827742150217cc073572634d7da134fc42be395a8f52e221');
  const first=join(out,'hardware-kit');
  const index=JSON.parse(await readFile(join(first,'index.json'),'utf8'));
  const installation={datum:'От нижнего края панели.',needs:[
    {title:'Винты',count:2,samePanel:['part-4','part-1']},{title:'Шайбы',note:'По месту.'},
  ]};
  const items=[{id:'part-8',installation},{id:'part-2',installation:{datum:'На пласти.',needs:[]}}];
  await writeFile(join(source,'_mounting.json'),JSON.stringify({version:1,items}));
  const revision=join(root,'Версия с монтажом');
  const {count,sha256}=await buildHardwareKit(source,revision);
  assert.equal(count,10);
  assert.notEqual(sha256,old.sha256);
  const ready=join(revision,'hardware-kit');
  assert.deepEqual((await readdir(ready)).sort(),(await readdir(first)).sort());
  for(const id of ids)assert.deepEqual(await readFile(join(ready,id+'.json')),await readFile(join(first,id+'.json')));
  for(const item of items)index.items.find(row=>row.id===item.id).installation=item.installation;
  assert.deepEqual(JSON.parse(await readFile(join(ready,'index.json'),'utf8')),index);
  const loaded=await loadHardwareCatalog(ready,sha256);
  assert.deepEqual(loaded.templates[8].installation,installation);
  assert.deepEqual(await readHardware(loaded,'part-8'),fixture('part-8'));
  await assert.rejects(loadHardwareCatalog(ready,old.sha256));
  await writeFile(join(source,'_mounting.json'),JSON.stringify({version:1,items:items.reverse()},null,4));
  assert.deepEqual(await buildHardwareKit(source,join(root,'Повтор')),{count,sha256});
});

test('отклоняет чужие и повторные требования, дубли полей, ссылки и слишком большой лист до публикации',async t=>{
  const {root,source,out}=await setup(t);
  const file=join(source,'_mounting.json');
  const row={id:'point',installation:{needs:[{title:'Проверить опору'}]}};
  const page={version:1,items:[row]};
  const raw=JSON.stringify(page);
  for(const payload of [
    {...page,version:2},{...page,items:[]},{...page,items:[row,row]},{...page,items:[{...row,id:'unknown'}]},
    {...page,releaseAllowed:true},{...page,items:[{...row,file:'extra.json'}]},
    raw.replace('"title":','"\\u0074itle":"лишнее","title":'),
    raw.padEnd(1024*1024+1),Buffer.from([0xff,0xff]),
  ]){
    await writeFile(file,typeof payload==='string'||Buffer.isBuffer(payload)?payload:JSON.stringify(payload));
    await assert.rejects(buildHardwareKit(source,out));
    await absent(out);
  }
  await writeFile(file,raw);
  await link(file,join(root,'alias.json'));
  await assert.rejects(buildHardwareKit(source,out));
  await absent(out);
});

test('отклоняет индекс сверх 1 МиБ, даже когда сам лист ещё укладывается в лимит',async t=>{
  const ids=Array.from({length:19},(_,i)=>'item-'+i);
  const {source,out}=await setup(t,ids);
  const needs=Array.from({length:100},(_,i)=>({title:'a'.repeat(250)+i,note:'b'.repeat(256)}));
  const text=JSON.stringify({version:1,items:ids.map(id=>({id,installation:{needs}}))});
  assert(Buffer.byteLength(text)<1024*1024);
  await writeFile(join(source,'_mounting.json'),text);
  await assert.rejects(buildHardwareKit(source,out),/Индекс фурнитуры .* превышает 1 МиБ/);
  await absent(out);
});

test('индекс не опережает проверку паспорта, неподходящие источники не меняют комплект',async t=>{
  const {source,out,root}=await setup(t,[]);
  await assert.rejects(buildHardwareKit(source,out));
  for(const [name,bytes] of [
    ['index.json','{}'],['readme.txt','лишний файл'],['part.json',JSON.stringify(fixture('other'))],
    ['part.json',JSON.stringify({...fixture('part'),parts:[]})],['part.json','{ "title": "'+marker+'"'],
  ]){
    const from=await mkdtemp(join(root,'case-'));
    await writeFile(join(from,name),bytes);
    await assert.rejects(buildHardwareKit(from,out));
    await absent(out);
    assert.deepEqual(await readdir(from),[name]);
  }
  await assert.rejects(run('--source',source,'--out',out),e=>!e.stderr.includes(root)&&!e.stderr.includes(marker));
});

test('повтор и конкурирующие сборки не заменяют существующую версию или пустую папку',async t=>{
  const {root,source,out}=await setup(t);
  const results=await Promise.allSettled([buildHardwareKit(source,out),buildHardwareKit(source,out)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  const pin=await readFile(join(out,'hardware-sha256'));
  await writeFile(join(source,'extra.json'),JSON.stringify(fixture('extra')));
  await assert.rejects(buildHardwareKit(source,out));
  assert.deepEqual(await readFile(join(out,'hardware-sha256')),pin);
  await absent(join(out,'hardware-kit','extra.json'));
  const empty=join(root,'existing');
  await mkdir(empty);
  await assert.rejects(buildHardwareKit(source,empty));
  assert.deepEqual(await readdir(empty),[]);
  assert.deepEqual((await readdir(root)).sort(),['existing','Выпуск 1','Папка карточек'].sort());
});

test('запрещает работу в Git, вложенные пути, сетевые имена и переходы по ссылкам',async t=>{
  const {root,source,out}=await setup(t);
  const project=join(root,'other-project');
  await mkdir(project);
  await writeFile(join(project,'.git'),'gitdir: ../private');
  const within=join(project,'cards');
  await mkdir(within);
  await writeFile(join(within,'other.json'),JSON.stringify(fixture('other')));
  for(const [from,to] of [[source,join(source,'nested')],[source,join(project,'nested')],[within,out],
    ['cards',out],[source,'output'],['//invalid-server/cards',out],[source,'//invalid-server/output'],
    [source,join(repo,'.tmp','invalid-output-'+Date.now())],[source,join(root,'absent','version')]])
    await assert.rejects(buildHardwareKit(from,to));
  const redirected=join(root,'redirect'),target=join(root,'target');
  await mkdir(target);
  await symlink(target,redirected,process.platform==='win32'?'junction':'dir');
  await assert.rejects(buildHardwareKit(source,join(redirected,'nested')));
  await assert.rejects(buildHardwareKit(redirected,out));
  assert.deepEqual(await readdir(target),[]);
  const alias=join(root,'point.json');
  await link(join(source,'point.json'),alias);
  await assert.rejects(buildHardwareKit(source,out));
  await absent(out);
  if(process.platform!=='win32'){
    const redirectedCards=join(root,'cards');
    await mkdir(redirectedCards);
    await symlink(alias,join(redirectedCards,'point.json'));
    await assert.rejects(buildHardwareKit(redirectedCards,out));
    await absent(out);
  }
});
