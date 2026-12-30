import {createHash} from 'node:crypto';
import {chmod,link,mkdtemp,rename,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {loadJointCatalog,readJointKit,type JointKit} from '../../studio/library/joint-catalog.js';
import {jointFixture} from './studio-joint-catalog-fixture.js';

const hash=(data:string)=>createHash('sha256').update(data).digest('hex');
const folders:string[]=[];
const failure=/^Не удалось проверить закрытый каталог крепежа\.$/;
afterEach(async()=>{
  for(const path of folders.splice(0))await rm(path,{recursive:true,force:true});
});

async function fixture(kit=jointFixture(),extra={},format=(s:string)=>s){
  const root=await mkdtemp(join(tmpdir(),'studio-joint-'));
  folders.push(root);
  const bytes=format(JSON.stringify(kit));
  const index=JSON.stringify({kind:'pero-face-edge-joints-index',version:1,releaseAllowed:false,
    file:'joints.json',bytes:Buffer.byteLength(bytes),sha256:hash(bytes),catalogEntries:kit.catalog.length,
    schemes:kit.schemes.map(({id,scheme:{mounts,...meta}})=>({id,...meta})),...extra});
  await writeFile(join(root,'index.json'),index,{mode:0o600});
  await writeFile(join(root,'joints.json'),bytes,{mode:0o600});
  return {root,digest:hash(index)};
}

it('показывает привязки и артикул, сохраняет три типа узлов и не выдаёт внутренние поля',async()=>{
  const {root,digest}=await fixture();
  const catalog=await loadJointCatalog(root,digest);
  expect(catalog.templates.map(c=>c.id)).toEqual(['J41','J42','J43']);
  expect(catalog.templates[0]).toMatchObject({faceMm:16,edgeMm:16,owners:2,axes:4,cupOnPositiveY:false,
    hardware:[{name:'Шкант 6х24',article:'A-57',
      placements:[{anchor:'start',offsetMm:31},{anchor:'end',offsetMm:-29}]}]});
  expect(catalog.templates[1].hardware[0]).toMatchObject({article:null,placements:[{anchor:'center',offsetMm:0}]});
  expect(catalog.templates[2]).toMatchObject({faceMm:18,edgeMm:16,cupOnPositiveY:true});
  const visible=JSON.stringify(catalog);
  expect(Object.keys(JSON.parse(visible))).toEqual(['templates']);
  for(const secret of [root,digest,'joints.json','ParamOffset','MinX','Holes','rotation','F51'])
    expect(visible).not.toContain(secret);
  const data=await readJointKit(catalog);
  expect(data).toEqual(jointFixture());
  data.catalog[0].record.Holes[0].Depth=0;
  expect(await readJointKit(catalog)).toEqual(jointFixture());
  expect(Object.isFrozen(catalog.templates[0].hardware[0].placements[0])).toBe(true);
  await expect(readJointKit({...catalog})).rejects.toThrow(failure);
});

it('отклоняет чужой индекс, подмену размера, структуры, имён и числа схем',async()=>{
  for(const extra of [{file:'../other.json'},{bytes:222},{sha256:hash('подмена')},{catalogEntries:88},
    {releaseAllowed:true},{schemes:[]},{extra:'private'}]){
    const {root,digest}=await fixture(undefined,extra);
    await expect(loadJointCatalog(root,digest)).rejects.toThrow(failure);
  }
  const {root,digest}=await fixture(undefined,{},s=>s.replace('"units":','"units":"m","units":'));
  await expect(loadJointCatalog(root,digest)).rejects.toThrow(failure);
});

it('отклоняет лишние поля, неизвестные ссылки и небезопасные каталожные записи даже при совпадении хешей',async()=>{
  const changes:((kit:JointKit)=>void)[]=[
    k=>{Object.assign(k.catalog[0].record,{FastID:5});},k=>{Object.assign(k.catalog[1].record.Holes[0],{Script:'code'});},
    k=>{k.catalog[0].record.Name='Ссылка https://example.test/';},k=>{k.catalog[0].record.Name='Код\rA-57\rпримечание';},
    k=>{k.catalog[0].record.MaxX=29;},k=>{k.catalog[0].record.Holes[0].DirX=2;},
    k=>{k.schemes[0].scheme.mounts[0].catalog='F500';},k=>{k.catalog[1].id='F51';},
    k=>{k.schemes[1].id='J41';},k=>{k.schemes.pop();},k=>{Object.assign(k,{containsHardwareMeshes:true});},
    k=>{Object.assign(k.frame.anchors,{end:0});},k=>{Object.assign(k.catalog[0].record,{ParamType:9});},
    k=>{Object.assign(k.schemes[0].scheme.mounts[0],{anchor:'unknown'});},
  ];
  for(const change of changes){
    const kit=jointFixture();change(kit);
    const {root,digest}=await fixture(kit);
    await expect(loadJointCatalog(root,digest),String(change)).rejects.toThrow(failure);
  }
});

it('сверяет проекцию каждого сверла с параметрами владельца и сторонами стыка',async()=>{
  const changes:((kit:JointKit)=>void)[]=[
    k=>{k.schemes[0].scheme.owners++;},k=>{k.schemes[0].scheme.axes++;},
    k=>{k.schemes[0].scheme.mounts[0].rotation[0]=0;},k=>{k.schemes[0].scheme.mounts[0].origin[1]=0.1;},
    k=>{k.schemes[2].scheme.mounts[0].drills[0].panel='A';},k=>{k.schemes[0].scheme.mounts[1].drills[0].entry[2]++;},
    k=>{k.schemes[2].scheme.mounts[0].drills[1].direction[1]=1;},k=>{k.schemes[1].scheme.mounts[0].drills[1].depth++;},
    k=>{k.schemes[1].scheme.mounts[0].drills[0].diameter++;},k=>{k.schemes[2].scheme.mounts[0].drills.pop();},
    k=>{k.schemes[1].scheme.mounts[0].drills[0].drillMode=2;},k=>{k.schemes[2].scheme.cupOnPositiveY=false;},
    k=>{k.schemes[0].scheme.mounts[0].anchor='end';},k=>{k.schemes[0].scheme.mounts[1]=k.schemes[0].scheme.mounts[0];},
  ];
  for(const change of changes){
    const kit=jointFixture();change(kit);
    const {root,digest}=await fixture(kit);
    await expect(loadJointCatalog(root,digest),String(change)).rejects.toThrow(failure);
  }
});

it('проверяет закрытый каталог перед каждым чтением и не доверяет подмене файла или пути',async()=>{
  for(const name of ['index.json','joints.json','other']){
    const {root,digest}=await fixture();
    const catalog=await loadJointCatalog(root,digest);
    await writeFile(join(root,name),'личные данные');
    await expect(catalog.recheck()).rejects.toThrow(failure);
    await expect(readJointKit(catalog)).rejects.toThrow(failure);
  }
  const {root,digest}=await fixture();
  await expect(loadJointCatalog(root,hash('x'))).rejects.toThrow(failure);
  await expect(loadJointCatalog('.',digest)).rejects.toThrow(failure);
  const catalog=await loadJointCatalog(root,digest);
  const other=await mkdtemp(join(tmpdir(),'studio-joint-private-'));
  folders.push(other);
  const path=join(root,'joints.json'),target=join(other,'source');
  await rename(path,target);await link(target,path);
  await expect(readJointKit(catalog)).rejects.toThrow(failure);
  await expect(loadJointCatalog(root,digest)).rejects.toThrow(failure);
});

it.skipIf(process.platform==='win32')('не читает закрытые данные при открытых правах',async()=>{
  const {root,digest}=await fixture();
  const catalog=await loadJointCatalog(root,digest);
  await chmod(join(root,'index.json'),0o644);
  await expect(readJointKit(catalog)).rejects.toThrow(failure);
  await expect(loadJointCatalog(root,digest)).rejects.toThrow(failure);
  await chmod(join(root,'index.json'),0o600);await chmod(root,0o755);
  await expect(loadJointCatalog(root,digest)).rejects.toThrow(failure);
});
