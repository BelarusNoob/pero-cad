import {createHash} from 'node:crypto';
import {chmod,link,mkdtemp,rename,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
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
