import {createHash} from 'node:crypto';
import {mkdtemp,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {loadHardwareCatalog,readHardware,readHardwareInstallations,type HardwareDefinition} from '../../studio/library/hardware-catalog.js';
import {bearingDefinition,bearingProfile} from './studio-bearing-fixture.js';
import {pivotDefinition} from './studio-pivot-fixture.js';

const dirs:string[]=[];
afterEach(async()=>{for(const root of dirs.splice(0))await rm(root,{recursive:true,force:true});});
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
async function load(data:HardwareDefinition,bearing?:unknown){
  const root=await mkdtemp(join(await realpath(tmpdir()),'bearing-catalog-'));
  dirs.push(root);
  const {id}=data,file=id+'.json',source=JSON.stringify(data);
  const index=JSON.stringify({kind:'pero-hardware',version:1,releaseAllowed:false,
    items:[{id,file,bytes:Buffer.byteLength(source),sha256:sha(source),installation:{datum:'От оси',needs:[],bearing}}]});
  await writeFile(join(root,file),source,{mode:0o600});
  await writeFile(join(root,'index.json'),index,{mode:0o600});
  return loadHardwareCatalog(root,sha(index));
}

it('хранит профиль в подтверждённом индексе, без изменения исходной карты и старой выдачи',async()=>{
  const data=bearingDefinition(),bearing=bearingProfile();
  const old=await load(data);
  const catalog=await load(data,bearing);
  const [before]=old.templates,[after]=catalog.templates;
  expect(before.installation).toEqual({datum:'От оси',needs:[]});
  expect(after).toEqual({...before,installation:{...before.installation,bearing}});
  expect(after.coordinates).toEqual([{entry:[0,0,0],diameterMm:5,depthMm:9}]);
  expect(Object.isFrozen(after.installation?.bearing)).toBe(true);
  expect(await readHardware(catalog,data.id)).toEqual(await readHardware(old,data.id));
  const map=readHardwareInstallations(Buffer.from(JSON.stringify({version:1,
    items:[{id:data.id,installation:{needs:[],bearing}}]})));
  expect(map.get(data.id)?.bearing).toEqual(bearing);
});

it.each([{startMm:2,endMm:14,heightMm:3,shoulderMm:1.75},{startMm:0,endMm:7,heightMm:2.5,shoulderMm:0}])(
  'проверяет другие размеры по действительным образующим без привязки к наименованию',async bearing=>{
    const data=bearingDefinition(bearing);
    data.id='element-b';data.title='Другой образец';data.article='Т2';
    const [card]=(await load(data,bearing)).templates;
    expect(card.installation?.bearing).toEqual(bearing);
    expect(card.boundsMm?.max[1]).not.toBeCloseTo(bearing.heightMm,4);
  });

it('не принимает верх буртика, вершину огранки и неподтверждённые границы за рабочий профиль',async()=>{
  const data=bearingDefinition(),bearing=bearingProfile();
  const invalid=[{heightMm:3.5},{heightMm:2.5*Math.cos(Math.PI/16)},{heightMm:0},{startMm:0},{startMm:1.5},
    {startMm:9},{endMm:8},{endMm:10},{shoulderMm:.5},{shoulderMm:2},{shoulderMm:-1},{bonus:true}];
  for(const patch of invalid)
    await expect(load(data,{...bearing,...patch}),JSON.stringify(patch)).rejects.toThrow('Не удалось проверить');
  await expect(load(pivotDefinition(),bearing)).rejects.toThrow('Не удалось проверить');
});

it('не пропускает наклонный выступ за буртиком, даже если его дальние вершины ниже полки',async()=>{
  const data=bearingDefinition(),p=data.parts[0];
  if(p.type!==3001)throw Error();
  // На высоте низа полки этот откос выступает дальше объявленного 1 мм.
  const extra=[[0,3.25,1],[0,2,6],[1,2,1],[-1,2,1]];
  const faces=[[0,1,2],[0,2,3],[0,3,1],[1,3,2]];
  const body=Buffer.from(p.record.TriData!,'base64'),tail=Buffer.alloc(112*faces.length);
  faces.forEach((face,i)=>[...face.map(k=>extra[k]),...Array(4).fill([0,0,1])].flat()
    .forEach((value,k)=>tail.writeFloatLE(value,i*112+k*4)));
  body.writeUInt32LE(body.readUInt32LE(137)+faces.length,137);
  p.record.TriData=Buffer.concat([body,tail]).toString('base64');
  await expect(load(data,bearingProfile())).rejects.toThrow('Не удалось проверить');
});

it('сверяет запись сверления, рёбра и реальное тело в локальном кадре',async()=>{
  for(const change of ['channel','depth','offset','mesh','edges','forged','rotation','missing']){
    const data=bearingDefinition(),p=data.parts[0];
    if(p.type!==3001)throw Error();
    const rec=p.record;
    if(change==='channel')rec.Holes[0].Y=1;
    if(change==='depth')rec.Holes[0].Depth=6;
    if(change==='offset')p.origin[0]=2;
    if(change==='rotation')p.rotation=[0,0,Math.SQRT1_2,Math.SQRT1_2];
    if(change==='mesh')Object.assign(rec,{TriData:undefined,Edges:undefined,RotTriIndex:undefined,RotEdgeIndex:-1});
    if(change==='edges'){rec.Edges=Buffer.alloc(4).toString('base64');rec.RotEdgeIndex=0;}
    if(change==='missing'){
      const body=bearingDefinition({endMm:6}).parts[0];
      if(body.type!==3001)throw Error();
      rec.TriData=body.record.TriData;
    }
    if(change==='forged'){
      // Подмена только рёбер и высоты, не меняющая геометрию реального штифта.
      const body=bearingDefinition({heightMm:3}).parts[0];
      if(body.type!==3001)throw Error();
      rec.Edges=body.record.Edges;
    }
    const bearing=bearingProfile(change==='forged'?{heightMm:3}:{});
    await expect(load(data,bearing),change).rejects.toThrow('Не удалось проверить');
  }
});
