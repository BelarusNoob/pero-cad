import {createHash} from 'node:crypto';
import {chmod,link,mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {hardwareTools,makeHardwareTrial} from '../../studio/agent/hardware-tools.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {hardwareRunners} from '../../studio/library/hardware-runners.js';
import type {HardwareTrial} from '../../studio/agent/archive.js';
import {section} from './studio-hardware-runners-fixture.js';
import {bodyDefinition} from './studio-hardware-body-fixture.js';
import {exporter} from './studio-mount-fixture.js';
import type {Workspace} from '../../studio/agent/workspace.js';
import {loadHardwareCatalog,readHardware,type HardwareDefinition,type HardwarePart} from '../../studio/library/hardware-catalog.js';

const digest=(text:string)=>createHash('sha256').update(text).digest('hex');
const folders:string[]=[];
const failure=/^Не удалось проверить закрытый каталог фурнитуры\.$/;
afterEach(async()=>{
  for(const path of folders.splice(0))await rm(path,{recursive:true,force:true});
});

function axis():Extract<HardwarePart,{type:3001}>{
  return {type:3001,name:'Закрытая марка',anchor:'surface',bind:'host',targets:['host'],origin:[0,0,0],
    rotation:[0,0,0,1],record:{Name:'Кнопка\rКод: A7',DatumMode:1,ParamOffset:0,
      MinX:-4,MaxX:4,MinY:-4,MaxY:4,MinZ:-19,MaxZ:3,RotHoleIndex:1,RotEdgeIndex:-1,
      Holes:[{X:0,Y:0,Z:0,DirX:0,DirY:0,DirZ:-1,Radius:2,Depth:19,DrillMode:1}]}};
}
function example():HardwareDefinition{
  return {id:'custom-7',maker:'Производитель',article:'AB 578/70',title:'Ручка',notes:[],fit:{thicknessMm:19},parts:[axis()]};
}
function shape():Extract<HardwarePart,{type:10000}>{
  const data=Buffer.alloc(253);
  data.writeUInt32LE(1);
  data.writeUInt32LE(1,137);
  [0,0,0,3,0,0,0,3,1,...Array(4).fill([0,0,1]).flat()].forEach((v,i)=>data.writeFloatLE(v,141+i*4));
  return {type:10000,name:'Вставка',anchor:'left',bind:'fixed',origin:[0,0,0],rotation:[0,0,0,1],
    material:'Металл',triData:data.toString('base64'),edges:Buffer.alloc(4).toString('base64')};
}
function moving():HardwareDefinition{
  const pin=axis();
  const circle=Buffer.alloc(29);
  circle.writeUInt32LE(1);
  circle[4]=0x11;
  circle.writeDoubleLE(1.3,21);
  const marker:HardwarePart={type:8100,anchor:'right',bind:'fixed',name:'Разметка',origin:[0,0,0],rotation:[0,0,0,1],
    contour:circle.toString('base64')};
  const travel=[125,60,125].map(travelMm=>({...shape(),bind:'moving' as const,travelMm}));
  return {id:'custom-8',maker:'Другой завод',article:'S/250',title:'Учебный узел',notes:['Не для производства.'],
    fit:{nominalMm:250,physicalDepthMm:255,minWidthExclusiveMm:180,supportThicknessMm:[19],facadeThicknessMm:20,
      facadeOffsetZMm:0,baseOffsetYMm:15,meshMinY:-10,meshMaxY:20,meshMinZ:-251,reservedAboveWallMm:1,facadeInsetMm:12,
      box:{bottom:'insetRear',depthMm:244,travelMm:220,wallMm:15,bottomMm:13,riseMm:8,gapMm:6}},
    parts:[marker,{...pin,anchor:'left',bind:'fixed',targets:['leftSupport'],rotation:[0,Math.SQRT1_2,0,Math.SQRT1_2]},
      shape(),...travel,{...shape(),bind:'moving',anchor:'right'}]};
}

async function setup(items=[example()],edit:(s:string)=>string=s=>s,transform:(s:string)=>string=s=>s){
  const root=await mkdtemp(join(tmpdir(),'studio-hardware-'));
  folders.push(root);
  const entries=[];
  for(const data of items){
    const text=edit(JSON.stringify(data));
    const file=data.id+'.json';
    entries.push({id:data.id,file,sha256:digest(text),bytes:Buffer.byteLength(text)});
    await writeFile(join(root,file),text,{mode:0o600});
  }
  const index=transform(JSON.stringify({version:1,kind:'pero-hardware',releaseAllowed:false,items:entries}));
  await writeFile(join(root,'index.json'),index,{mode:0o600});
  return {root,pin:digest(index)};
}

it('читает произвольные артикулы, число частей и ступеней из отдельных карточек без раскрытия геометрии',async()=>{
  const data=[example(),moving()];
  const plate=axis(),mesh=shape();
  Object.assign(plate.record,{TriData:mesh.triData,Edges:mesh.edges,RotTriIndex:1});
  data[0].parts.push(plate);
  const {root,pin}=await setup(data);
  const catalog=await loadHardwareCatalog(root,pin);
  expect(catalog.templates).toMatchObject([
    {id:'custom-7',meshes:1,owners:2,axes:2,travelStagesMm:[]},
    {id:'custom-8',meshes:5,owners:1,axes:1,travelStagesMm:[60,125]},
  ]);
  const visible=JSON.stringify(catalog);
  for(const secret of ['Закрытая марка','rotation','targets','TriData','Holes','custom-8.json',root,pin])
    expect(visible).not.toContain(secret);
  expect(Object.isFrozen(catalog.templates[1].fit)).toBe(true);
  expect(Object.isFrozen(catalog.templates[1].travelStagesMm)).toBe(true);
  const first=await readHardware(catalog,data[1].id);
  expect(first).toEqual(data[1]);
  first.parts.pop();
  expect(await readHardware(catalog,data[1].id)).toEqual(data[1]);
  await expect(readHardware({...catalog},data[1].id)).rejects.toThrow(failure);
  await expect(readHardware(catalog,'unknown')).rejects.toThrow(failure);
});

it('показывает тело без сверлений и самостоятельные винты только в составе новой карточки',async()=>{
  const sample=bodyDefinition();
  const {root,pin}=await setup([example(),sample]);
  const catalog=await loadHardwareCatalog(root,pin);
  const [old,card]=catalog.templates;
  expect(old).not.toHaveProperty('catalogParts');
  expect(card).toMatchObject({meshes:1,owners:2,axes:2,coordinates:[
    {entry:[-8,0,0],diameterMm:4,depthMm:18},{entry:[8,0,0],diameterMm:4,depthMm:18},
  ]});
  expect(card.catalogParts).toEqual([
    {name:'Корпус Учебный',count:1,axes:0,mesh:true},
    {name:'Винт учебный',count:2,axes:1,mesh:false},
  ]);
  expect(Object.isFrozen(card.catalogParts?.[0])).toBe(true);
  expect(JSON.stringify(card.catalogParts)).not.toMatch(/TriData|FastID|Holes|Edges|\\r/);
  expect(await readHardware(catalog,sample.id)).toEqual(sample);
});

it('не создаёт владельца присадки для отдельного тела и не принимает неполную или плоскую сетку',async()=>{
  const sample=bodyDefinition();
  const [body]=sample.parts;
  if(body.type!==3001)throw Error();
  const single={...sample,parts:[body]};
  const ok=await setup([single]);
  expect((await loadHardwareCatalog(ok.root,ok.pin)).templates[0]).toMatchObject({
    owners:0,axes:0,meshes:1,catalogParts:[{name:'Корпус Учебный',mesh:true,count:1,axes:0}],
  });
  const flat=Buffer.from(body.record.TriData!,'base64');
  for(let i=141;i<flat.length;i+=112)for(let k=0;k<3;k++)flat.writeFloatLE(0,i+12*k+8);
  for(const record of [
    {RotHoleIndex:0},{TriData:undefined},{Edges:undefined},{TriData:undefined,Edges:undefined},
    {TriData:flat.toString('base64'),MaxZ:0},{Edges:'AQAAAA=='},{MaxZ:4},
  ]){
    const invalid=await setup([{...sample,parts:[{...body,record:{...body.record,...record}}]}]);
    await expect(loadHardwareCatalog(invalid.root,invalid.pin)).rejects.toThrow(failure);
  }
  const target=await setup([{...sample,parts:[{...body,targets:['host']}]}]);
  await expect(loadHardwareCatalog(target.root,target.pin)).rejects.toThrow(failure);
});

it('считает одинаково названные позиции с разными картами отдельно, независимо от порядка ключей записи',async()=>{
  const sample=bodyDefinition(),[,left,right]=sample.parts;
  if(left.type!==3001||right.type!==3001)throw Error();
  right.record={...right.record,ParamOffset:1};
  const {Name,...rest}=left.record;
  sample.parts.push({...left,origin:[0,0,0],record:{...rest,Name}});
  const {root,pin}=await setup([sample]);
  const card=(await loadHardwareCatalog(root,pin)).templates[0];
  expect(card.catalogParts).toEqual([
    {name:'Корпус Учебный',count:1,axes:0,mesh:true},
    {name:'Винт учебный',count:2,axes:1,mesh:false},
    {name:'Винт учебный',count:1,axes:1,mesh:false},
  ]);
});

function mounting(installation:unknown,id='custom-8'){
  return (text:string)=>{
    const index=JSON.parse(text) as {items:{id:string;installation?:unknown}[]};
    index.items.find(row=>row.id===id)!.installation=installation;
    return JSON.stringify(index);
  };
}

it('показывает в hardware_catalog привязку и недостающие позиции только своего паспорта, без изменения геометрии',async()=>{
  const support=example(),runner=moving(),stop={...example(),id:'stop'};
  const installation={datum:'У нижней кромки боковины.',needs:[
    {title:'Упоры',count:2,samePanel:[stop.id],note:'На один ящик.'},
    {title:'Винты по фактической толщине'},
  ]};
  const rails={needs:[{title:'Шурупы к боковинам',count:4}]};
  const {root,pin}=await setup([support,runner,stop],undefined,s=>mounting(rails)(mounting(installation,support.id)(s)));
  const catalog=await loadHardwareCatalog(root,pin);
  expect(catalog.templates[0].installation).toEqual(installation);
  expect(Object.isFrozen(catalog.templates[0].installation?.needs[0].samePanel)).toBe(true);
  expect(catalog.templates[2]).not.toHaveProperty('installation');
  expect(await readHardware(catalog,support.id)).toEqual(support);
  expect(await readHardware(catalog,runner.id)).toEqual(runner);
  const [browse]=hardwareTools({} as Workspace,catalog,()=>undefined);
  const page=(await browse.execute('c',{} as never)).content[0];
  if(page.type!=='text')throw Error();
  expect(JSON.parse(page.text)).toMatchObject({items:[
    {id:support.id,operation:'mount_hardware',installation},{id:runner.id,operation:'assess_runner',installation:rails},{id:stop.id},
  ]});
  expect(page.text).not.toMatch(/triData|\.json|Holes|targets|Закрытая марка/u);
});

it('сохраняет кандидата без известного количества, отвергает подмену условий вне проверенного индекса',async()=>{
  const source=example(),other={...example(),id:'other'};
  const installation={needs:[{title:'Крепление',samePanel:[other.id]}]};
  const {root,pin}=await setup([source,other],undefined,mounting(installation,source.id));
  const catalog=await loadHardwareCatalog(root,pin);
  expect(catalog.templates[0].installation).toStrictEqual(installation);
  const index=join(root,'index.json');
  const changed=(await readFile(index,'utf8')).replace('Крепление','Крепления');
  await writeFile(index,changed);
  await expect(catalog.recheck()).rejects.toThrow(failure);
  await expect(loadHardwareCatalog(root,pin)).rejects.toThrow(failure);
  const fresh=await loadHardwareCatalog(root,digest(changed));
  await writeFile(join(root,'_mounting.json'),JSON.stringify({version:1,items:[]}),{mode:0o600});
  await expect(fresh.recheck()).rejects.toThrow(failure);
  await expect(loadHardwareCatalog(root,digest(changed))).rejects.toThrow(failure);
});

it('не связывает комплект направляющих с одной панелью без указания конкретной опоры',async()=>{
  const runner=moving(),clip=example();
  const {root,pin}=await setup([runner,clip],undefined,mounting({needs:[{title:'Клипса',samePanel:[clip.id]}]}));
  await expect(loadHardwareCatalog(root,pin)).rejects.toThrow(failure);
});

it('проверяет условия установки и исключает повторное использование одного кандидата в нескольких позициях',async()=>{
  const source=example(),runner=moving(),other={...example(),id:'other'};
  const need={title:'Крепление',samePanel:[other.id]};
  const invalid=[
    {datum:' примечание',needs:[]},{datum:'первый\nвторой',needs:[]},{needs:[]},{datum:'Край'},
    {needs:[need],article:'лишнее поле'},{needs:[need,{...need,title:'Упор'}]},
    ...[0,-1,.1,1e30,'2'].map(count=>({needs:[{...need,count}]})),
    ...[[],[source.id],['unknown'],[runner.id],[other.id,other.id]].map(samePanel=>({needs:[{...need,samePanel}]})),
    ...[{title:''},{title:'Я'.repeat(257)},{note:'Винт\u200b'},{auto:true}].map(fields=>({needs:[{...need,...fields}]})),
  ];
  for(const entry of invalid){
    const {root,pin}=await setup([source,runner,other],undefined,mounting(entry,source.id));
    await expect(loadHardwareCatalog(root,pin)).rejects.toThrow(failure);
  }
  const embedded=await setup([source],s=>s.replace('"fit":','"installation":{"needs":[{"title":"Винты"}]},"fit":'));
  await expect(loadHardwareCatalog(embedded.root,embedded.pin)).rejects.toThrow(failure);
});

const silver={name:'Металлик',color:'#AACCFF',quality:'estimated'} as const;
const blue={name:'Синяя эмаль',color:'#0011AB',quality:'specified'} as const;
function pull():HardwareDefinition{
  const owner=axis(),mesh=shape();
  Object.assign(owner.record,{TriData:mesh.triData,Edges:mesh.edges,RotTriIndex:1});
  return {...example(),parts:[owner,{...mesh,anchor:'surface',bind:'host',origin:[5,0,0]}]};
}
function updated(id='new',supersedes='custom-7'):HardwareDefinition{
  const item=pull();
  Object.assign(item.parts[0],{appearance:silver});
  Object.assign(item.parts[1],{appearance:blue});
  return {...item,id,supersedes};
}

it('хранит исполнения обеих объёмных частей отдельно от проверенной геометрии и прежнего артикула',async()=>{
  const base=pull(),next=updated(),profile=moving();
  Object.assign(profile.parts[2],{appearance:blue});
  Object.assign(profile.parts[3],{appearance:blue});
  const {root,pin}=await setup([next,profile,base]);
  const catalog=await loadHardwareCatalog(root,pin);
  expect(await readHardware(catalog,base.id)).toEqual(base);
  expect(await readHardware(catalog,next.id)).toEqual(next);
  expect(catalog.templates).toMatchObject([
    {id:'new',supersedes:base.id,axes:1,meshes:2,appearances:[silver,blue]},
    {id:profile.id,appearances:[blue],uncoloredMeshes:3},
    {id:base.id,supersededBy:'new',axes:1,meshes:2},
  ]);
  expect(Object.isFrozen(catalog.templates[0].appearances?.[0])).toBe(true);
  expect(JSON.stringify(catalog.templates)).not.toMatch(/TriData|triData|Кнопка|Вставка|targets|Holes/);
});

it('не принимает цвет без проверенной объёмной сетки, с посторонними данными или неоднозначным именем',async()=>{
  const noMesh=example(),mark=moving();
  for(const invalid of [
    ...[noMesh,mark].map(d=>{Object.assign(d.parts[0],{appearance:blue});return d;}),
    ...[{name:''},{name:'  '},{name:'Синий\rКод'},{name:'A\u200bB'},{name:'Я'.repeat(101)},
      {color:'#aabbcc'},{color:'#EFEFEF00'},{color:'black'},{quality:'guess'},{texture:'file'}].map(e=>{
        const item=pull();
        Object.assign(item.parts[1],{appearance:{...blue,...e}});
        return item;
      }),
  ]){
    const {root,pin}=await setup([invalid]);
    await expect(loadHardwareCatalog(root,pin)).rejects.toThrow(failure);
  }
});

it('не допускает циклы, развилки, замену без исполнения или подмену параметров установки под видом отделки',async()=>{
  const origin=updated(),axes=updated(),geometry=updated(),profile=moving();
  origin.parts[1].origin[0]+=1;
  const owner=axes.parts[0],plate=geometry.parts[1];
  if(owner.type!==3001||plate.type!==10000)throw Error();
  owner.record.Holes[0].Radius+=0.1;
  const tri=Buffer.from(plate.triData,'base64');
  tri.writeFloatLE(4,153);
  plate.triData=tri.toString('base64');
  Object.assign(profile.parts[2],{appearance:blue});
  const groups:HardwareDefinition[][]=[
    [updated()],[updated('a','a')],[updated('a','b'),updated('b','a')],
    [pull(),updated('a'),updated('b')],
    [pull(),{...pull(),id:'empty',supersedes:'custom-7'}],
    [profile,{...profile,id:'other',supersedes:profile.id}],
    ...[origin,axes,geometry,{...updated(),article:'XX'},{...updated(),maker:'X'}].map(d=>[pull(),d]),
  ];
  for(const group of groups){
    const {root,pin}=await setup(group);
    await expect(loadHardwareCatalog(root,pin)).rejects.toThrow(failure);
  }
});

it('показывает в hardware_catalog только актуальные карточки, а для назначенной ручки возвращает конечную замену',async()=>{
  const current=updated('current','old');
  Object.assign(current.parts[1],{appearance:silver});
  const {root,pin}=await setup([updated('old'),pull(),moving(),current]);
  const catalog=await loadHardwareCatalog(root,pin);
  const old={key:'one',id:'custom-7',panel:'face',side:'front',uMm:14};
  const space={current:{id:'sample'}} as unknown as Workspace;
  const [browse]=hardwareTools(space,catalog,()=>undefined,undefined,[{role:'toolResult',toolName:'mount_hardware',
    toolCallId:'m',timestamp:0,isError:false,content:[{type:'text',text:JSON.stringify({
      revisionId:'sample',created:true,placements:[old]})}]}]);
  async function page(offset:number){
    const output=await browse.execute('c',{offset,limit:1} as never);
    const first=output.content[0];
    if(first.type!=='text')throw Error();
    return JSON.parse(first.text);
  }
  expect(await page(0)).toMatchObject({items:[{id:'custom-8'}],total:2,next:1,
    previous:[{...old,supersededBy:'current'}]});
  const end=await page(1);
  expect(end).toMatchObject({items:[{id:'current',operation:'mount_hardware',appearances:[silver]}],total:2});
  expect(end.next).toBeUndefined();
  expect(JSON.stringify(end)).not.toMatch(/triData|TriData|\.json|Holes|targets|Кнопка/);
});

it.skipIf(!hasB3dExporter)('воспроизводит прежний B3D по исходному ID и меняет исполнение только по явной команде',async()=>{
  const base=pull(),next=updated(),profile=moving();
  const old=await setup([base,profile]);
  const initial=await loadHardwareCatalog(old.root,old.pin);
  const {root,pin}=await setup([base,next,profile]);
  const upgraded=await loadHardwareCatalog(root,pin);
  const frame={...hardwareRunners(initial).templates[0],facadeThicknessMm:19};
  const snapshot=await section(frame,exporter,500,140,19);
  const previous={id:base.id,key:'A',panel:'face',side:'front',uMm:14} as const;
  const original=await makeHardwareTrial(snapshot,initial,[previous],'before');
  const files:HardwareTrial[]=[];
  const space={current:snapshot} as unknown as Workspace;
  const [list,mount]=hardwareTools(space,upgraded,()=>undefined,file=>{if(file)files.push(file);});
  await mount.execute('restore',{placements:[previous]} as never);
  await list.execute('hint',{} as never);
  await mount.execute('keep',{placements:[{key:'A'}]} as never);
  await mount.execute('change',{placements:[{key:'A',id:next.id}]} as never);
  await mount.execute('revert',{placements:[{key:'A',id:base.id}]} as never);
  expect(files.map(f=>f.hardware.items[0].id)).toEqual([base.id,base.id,next.id,base.id]);
  for(const i of [0,1,3])expect(files[i].b3d.equals(original.b3d)).toBe(true);
  expect(files[2].sha256).not.toBe(original.sha256);
  expect(auditBoring(files[2].b3d)).toEqual(auditBoring(original.b3d));
});

it('не доверяет закрытым данным при подмене файла, ссылки, пути или прав доступа',async()=>{
  const {root,pin}=await setup();
  const original=join(root,'custom-7.json');
  await expect(loadHardwareCatalog(root,digest('чужой индекс'))).rejects.toThrow(failure);
  await expect(loadHardwareCatalog(join(root,'index.json'),pin)).rejects.toThrow(failure);
  const catalog=await loadHardwareCatalog(root,pin);
  await writeFile(original,'x'.repeat(Buffer.byteLength(JSON.stringify(example()))));
  await expect(catalog.recheck()).rejects.toThrow(failure);
  await expect(readHardware(catalog,'custom-7')).rejects.toThrow(failure);
  await expect(loadHardwareCatalog(root,pin)).rejects.toThrow(failure);
  const other=await setup();
  await rename(join(other.root,'custom-7.json'),join(other.root,'copy'));
  await link(join(other.root,'copy'),join(other.root,'custom-7.json'));
  await expect(loadHardwareCatalog(other.root,other.pin)).rejects.toThrow(failure);
});

it.skipIf(process.platform==='win32')('исключает каталог и файлы, доступные посторонним пользователям',async()=>{
  for(const key of ['','index.json','custom-7.json']){
    const {root,pin}=await setup();
    await chmod(join(root,key),0o755);
    await expect(loadHardwareCatalog(root,pin)).rejects.toThrow(failure);
  }
});

it('отклоняет повторы ключей и записей, неверную привязку файла, лишние поля и выход из каталога',async()=>{
  for(const transform of [
    (s:string)=>s.replace('"version":','"version":1,"version":'),
    (s:string)=>s.replace('"version":','"extra":1,"version":'),
    (s:string)=>s.replace('"version":1','"version":2'),
    (s:string)=>s.replace('"custom-7.json"','"../custom-7.json"'),
    (s:string)=>s.replace('"custom-7.json"','"other.json"'),
    (s:string)=>s.replace('"releaseAllowed":false','"releaseAllowed":true'),
    (s:string)=>s.replace(/"bytes":\d+/u,'"bytes":555555'),
  ]){
    const {root,pin}=await setup(undefined,undefined,transform);
    await expect(loadHardwareCatalog(root,pin)).rejects.toThrow(failure);
  }
  const duplicate=await setup([example(),example()]);
  await expect(loadHardwareCatalog(duplicate.root,duplicate.pin)).rejects.toThrow(failure);
  for(const edit of [(s:string)=>s.replace('"fit":','"\\u0066it":{},"fit":'),(s:string)=>s.replace('"name":','"Script":"code","name":')]){
    const {root,pin}=await setup(undefined,edit);
    await expect(loadHardwareCatalog(root,pin)).rejects.toThrow(failure);
  }
});

it('проверяет вход и направление осей, толщину плиты, допустимые роли и целостность бинарной геометрии',async()=>{
  const a=axis(),record=a.record,h=record.Holes[0];
  const invalid:unknown[]=[
    {...a,rotation:[0,0,0,2]},{...a,targets:[]},{...a,targets:['rear']},{...a,anchor:'right'},
    {...a,bind:'moving'},{...a,travelMm:130},{...a,origin:[3,3,-4]},
    ...[{ParamType:0},{FastID:100},{MaxZ:-5},{MinX:100},{RotHoleIndex:3},{Name:'Пара\rID\rсекрет'},
      {Holes:[{...h,DirX:.2}]},{Holes:[{...h,Depth:17}]},{Holes:[{...h,DrillMode:2}]},
      {Holes:[{...h,DirZ:1}],MaxZ:20},{Holes:[{...h,Radius:-1}]},
      {Edges:'AQAAAA=='},{TriData:'////',Edges:'////'}].map(e=>({...a,record:{...record,...e}})),
  ];
  for(const value of invalid){
    const {root,pin}=await setup([{...example(),parts:[value as HardwarePart]}]);
    await expect(loadHardwareCatalog(root,pin)).rejects.toThrow(failure);
  }
  for(const defect of [{travelMm:50},{bind:'moving',travelMm:221},{triData:'////'},{edges:'!!!???'}]){
    const item=moving();
    item.parts.push({...shape(),...defect} as HardwarePart);
    const {root,pin}=await setup([item]);
    await expect(loadHardwareCatalog(root,pin)).rejects.toThrow(failure);
  }
});
