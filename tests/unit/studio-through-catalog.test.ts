import {createHash} from 'node:crypto';
import {mkdtemp,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {loadHardwareCatalog,readHardware,readHardwareInstallations,verifyThrough,
  type HardwareDefinition,type ThroughProfile} from '../../studio/library/hardware-catalog.js';
import {bearingDefinition} from './studio-bearing-fixture.js';
import {pivotDefinition} from './studio-pivot-fixture.js';
import {throughDefinition,throughProfile} from './studio-through-fixture.js';

const dirs:string[]=[];
afterEach(async()=>{for(const root of dirs.splice(0))await rm(root,{recursive:true,force:true});});
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
async function load(data:HardwareDefinition,installation?:unknown){
  const root=await mkdtemp(join(await realpath(tmpdir()),'through-catalog-'));
  dirs.push(root);
  const {id}=data,file=id+'.json',source=JSON.stringify(data);
  const index=JSON.stringify({kind:'pero-hardware',version:1,releaseAllowed:false,
    items:[{id,file,bytes:Buffer.byteLength(source),sha256:sha(source),installation}]});
  await writeFile(join(root,file),source,{mode:0o600});
  await writeFile(join(root,'index.json'),index,{mode:0o600});
  return loadHardwareCatalog(root,sha(index));
}

it.each([['body',2],['separate',1],['separate',2]] as const)(
  'публикует только проверенный профиль %s с числом осей %i, сохраняя исходные тела',async(mode,count)=>{
    const data=throughDefinition(mode,count),through=throughProfile(mode);
    const needs=mode==='body'?[]:[{title:'Проверить поставку',referenceOnly:true,count},{title:'Сверить посадку'}];
    const old=await load(data);
    const fresh=await load(data,{through,needs});
    const card=fresh.templates[0];
    expect(card).toEqual({...old.templates[0],installation:{through,needs}});
    expect(await readHardware(fresh,data.id)).toEqual(await readHardware(old,data.id));
    expect(card.axes).toBe(count);
    expect(card.owners).toBe(mode==='body'?1:count);
    expect(card.meshes).toBe(1);
    expect(Object.isFrozen(card.installation?.through)).toBe(true);
    expect(()=>verifyThrough(data,through)).not.toThrow();
  });

it('оставляет тело и систему винтов при пересчёте выше прежней длины и допускает иной артикул',()=>{
  const data=throughDefinition(),through=throughProfile();
  data.fit={thicknessMm:25};
  data.id='custom';data.maker='Другой производитель';data.parts.reverse();
  for(const p of data.parts){
    if(p.type!==3001||!p.record.Holes.length)continue;
    p.record.Holes[0].Depth=25;p.record.MinZ=-25;p.record.Name='Винт для сверки';
  }
  expect(()=>verifyThrough(data,through)).not.toThrow();
});

it('не принимает неполную запись, неверные варианты или снятие постоянных проверок',()=>{
  const profile=throughProfile();
  if(profile.mode!=='separate')throw Error();
  const {screw}=profile;
  const parse=(through:unknown,needs:unknown[]=[])=>readHardwareInstallations(Buffer.from(JSON.stringify(
    {version:1,items:[{id:'sample',installation:{through,needs}}]})));
  expect(parse(profile).get('sample')?.through).toEqual(profile);
  const duplicate=screw.variants[0];
  for(const bad of [{mode:'unknown'},{diameterMm:0},{mode:'body'},{screw:undefined},
    ...[{threadMm:5},{lengthMm:0},{variants:[duplicate,duplicate]},
      {variants:[{...duplicate,name:' '}]},{variants:[{...duplicate,id:'bad id'}]},
      {variants:[{...duplicate,lengthMm:-1}]},{variants:[{...duplicate,lengthMm:22}]}]
      .map(change=>({screw:{...screw,...change}}))])
    expect(()=>parse({...profile,...bad})).toThrow();
  const special=[{title:'Проверка',referenceOnly:true,count:1}];
  expect(()=>parse(undefined,special)).toThrow();
  expect(()=>parse(throughProfile('body'),special)).toThrow();
  expect(()=>parse(profile,[{...special[0],samePanel:['other']}])).toThrow();
});

it('не даёт переносить глухое сверление, смещённую ось, отсутствующее тело или крепление в пустоте',async()=>{
  for(const mode of ['body','separate'] as const){
    const through=throughProfile(mode);
    const bad=(data:HardwareDefinition,why:string,p:ThroughProfile=through)=>{
      expect(()=>verifyThrough(data,p),why).toThrow();
    };
    bad(bearingDefinition(),'Глухое сверление');
    bad(pivotDefinition(),'Петля');
    bad(throughDefinition(mode==='body'?'separate':'body'),'Другая топология');
    bad(throughDefinition(mode),'Несовпадение диаметра',{...through,diameterMm:6});
    for(const why of ['target','angle','blind','depth','min','entry','duplicate','bridge','panel','lift','body','extra']){
      const data=throughDefinition(mode),owner=data.parts.at(-1)!,body=data.parts[0];
      if(body.type!==3001||owner.type!==3001)throw Error();
      const h=owner.record.Holes.at(-1)!;
      if(why==='target')owner.targets[0]='leftSupport';
      if(why==='angle'){h.DirZ=0;h.DirX=1;}
      if(why==='blind')h.DrillMode=2;
      if(why==='depth')h.Depth=15;
      if(why==='min')owner.record.MinZ=-22;
      if(why==='entry'){h.Z=.1;owner.origin[2]=-.1;}
      if(why==='duplicate'){if(mode==='body')h.X=-32;else owner.origin[0]=-32;}
      if(why==='bridge'){if(mode==='body')h.X=0;else owner.origin[0]=0;}
      if(why==='panel'||why==='lift'){
        const bytes=Buffer.from(body.record.TriData!,'base64');
        for(let i=141;i<bytes.length;i+=112)for(let k=0;k<3;k++){
          const at=i+12*k+8;
          if(!bytes.readFloatLE(at))bytes.writeFloatLE(why==='panel'?-.3:.3,at);
        }
        body.record.TriData=bytes.toString('base64');
      }
      if(why==='body')delete body.record.TriData;
      if(why==='extra')data.parts.push(structuredClone(body));
      bad(data,why);
    }
  }
  const data=throughDefinition(),through=throughProfile();
  await expect(load(data,{through,needs:[{title:'Одна позиция вместо двух',count:1,referenceOnly:true}]}))
    .rejects.toThrow('Не удалось проверить');
  if(through.mode!=='separate')throw Error();
  await expect(load(data,{through:{...through,screw:{...through.screw,lengthMm:18}},needs:[]}))
    .rejects.toThrow('Не удалось проверить');
});
