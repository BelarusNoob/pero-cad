import {createHash} from 'node:crypto';
import {mkdtemp,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {loadHardwareCatalog,readHardware,type HardwareDefinition} from '../../studio/library/hardware-catalog.js';
import {hardwareRunners} from '../../studio/library/hardware-runners.js';
import {pivotDefinition} from './studio-pivot-fixture.js';

const dirs:string[]=[];
afterEach(async()=>{for(const root of dirs.splice(0))await rm(root,{recursive:true,force:true});});
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
async function load(data:HardwareDefinition){
  const root=await mkdtemp(join(await realpath(tmpdir()),'pivot-catalog-'));
  dirs.push(root);
  const {id}=data,file=id+'.json',source=JSON.stringify(data);
  const index=JSON.stringify({kind:'pero-hardware',version:1,releaseAllowed:false,
    items:[{id,file,bytes:Buffer.byteLength(source),sha256:sha(source)}]});
  await writeFile(join(root,file),source,{mode:0o600});
  await writeFile(join(root,'index.json'),index,{mode:0o600});
  return loadHardwareCatalog(root,sha(index));
}

it.each([false,true])('возвращает оси петли в системе двух опор и сохраняет исходные части, вкладная %s',async inset=>{
  const data=pivotDefinition(inset),x=inset?24.5:6.5;
  const catalog=await load(data);
  const [card]=catalog.templates;
  expect(card).toMatchObject({fit:data.fit,owners:5,meshes:2,axes:5,travelStagesMm:[]});
  expect(card.channels).toEqual([
    {target:'facade',entry:[x,0,0],direction:[0,0,-1],diameterMm:35,depthMm:13},
    ...[-22.5,22.5].map(y=>({target:'facade',entry:[x+9.5,y,0],direction:[0,0,-1],diameterMm:3,depthMm:3})),
    ...[20,52].map(z=>({target:'host',entry:[0,0,z],direction:[-1,0,0],diameterMm:3,depthMm:3})),
  ]);
  expect(card.boundsMm?.min[2]).toBeCloseTo(-12,5);
  expect(card.boundsMm?.max[2]).toBeCloseTo(58,5);
  expect(Object.isFrozen(card.channels?.[0].entry)).toBe(true);
  expect(card).not.toHaveProperty('coordinates');
  expect(JSON.stringify(card)).not.toMatch(/triData|Holes|rotation|targets/);
  expect(hardwareRunners(catalog).templates).toEqual([]);
  expect(await readHardware(catalog,data.id)).toEqual(data);
});

it('принимает другую схему крепления без отдельного артикула планки и без привязки к марке петли',async()=>{
  const data=pivotDefinition();
  if(!('pivot' in data.fit))throw Error();
  delete data.fit.pivot.plateArticle;
  data.article='Другой вариант';
  data.maker='Другая фабрика';
  // Установочная планка ближе к краю, обе оси крепления перенесены вместе с телом.
  for(const p of data.parts)if(p.bind==='fixed')p.origin[2]-=5;
  data.parts.reverse();
  const [card]=(await load(data)).templates;
  expect(card.channels?.filter(c=>c.target==='host').map(c=>c.entry[2])).toEqual([47,15]);
  expect(card.boundsMm?.max[2]).toBeCloseTo(53,5);
});

it('отклоняет неверный носитель, оборот оси, потерянную опору и неподтверждённое движение',async()=>{
  const changes:((data:HardwareDefinition)=>void)[]=[
    d=>{d.parts[0].anchor='left';},d=>{d.parts[1].bind='host';},d=>{d.parts[1].travelMm=30;},
    d=>{d.parts=d.parts.filter(p=>p.bind!=='fixed'||p.type!==10000);},
    d=>{d.parts=d.parts.filter(p=>p.bind!=='moving'||p.type!==10000);},
    d=>{d.parts=d.parts.filter(p=>p.bind!=='fixed'||p.type!==3001);},
    d=>{d.parts[2].bind='fixed';},d=>{Object.assign(d.parts[2],{targets:['host']});},
    d=>{d.parts[2].rotation=[1,0,0,0];},d=>{d.parts[2].origin[2]=1;},
    d=>{d.parts[5].origin[0]=1;},d=>{d.parts[5].origin[2]=2;},
    d=>{d.parts[3].origin[0]=-15;},d=>{d.parts[0].origin[0]=3;},d=>{d.parts[1].origin[0]=2;},
    ...[{doorThicknessMm:12},{supportThicknessMm:2},{cupFromEdgeMm:25},{supportFrontZmm:0},{angleDeg:0},
      {kinematicsProven:true},{axisXmm:null},{axisZmm:'15'}].map(patch=>(d:HardwareDefinition)=>{
        if('pivot' in d.fit)Object.assign(d.fit.pivot,patch);
      }),
  ];
  for(const change of changes){
    const data=pivotDefinition();
    change(data);
    await expect(load(data),String(change)).rejects.toThrow('Не удалось проверить закрытый каталог фурнитуры.');
  }
});
