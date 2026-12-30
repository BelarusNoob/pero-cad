import {expect,it,vi} from 'vitest';
import {encodeTree,type Tags} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import type {NativeNode} from '../../packages/web-model/src/native-artifact.js';
import * as boring from '../../studio/kernel/boring-audit.js';
import {panelSheet} from '../../studio/kernel/panel-sheet.js';

// Две одноимённые плиты, артикул отделён CR. У первой порядок точек
// правого торца в файле обратный. Номер для кромки берётся до обхода контура.
function fixture(opts:{owner?:boolean;broken?:boolean;duplicate?:boolean;badBand?:boolean;curve?:boolean;
  noMaterial?:boolean;partial?:boolean;badThickness?:boolean;repeatedBand?:boolean;zeroBand?:boolean;
  properties?:Record<string,string>;texture?:{direction?:number;angle?:number};modern?:boolean}={}){
  const tags:Tags=new WeakMap();
  function node(name:string,tag:number,value?:NativeNode['value'],children:NativeNode[]=[]){
    const n={name,value,children};
    tags.set(n,tag);
    return n;
  }
  const group=(name:string,...children:NativeNode[])=>node(name,0,undefined,children);
  const num=(key:string,value:number)=>node(key,5,value);
  const text=(key:string,value:string)=>node(key,6,value);
  const coord=(v:number[],prefix='')=>v.map((x,i)=>num(prefix+'XYZ'[i],x));
  const frame=(x:number)=>group('Trans',...coord([x,0,0]),num('Rx',0),num('Ry',0),num('Rz',0),num('Rw',1));
  const common=(type:number,id:number)=>[node('Type',4,type),text('Name','Деталь'),node('ID',4,id)];
  const shape=Buffer.alloc(4+33*4+(opts.curve?17:0));
  shape.writeUInt32LE(4);
  const corners=[[0,0],[100,0],[100,60],[0,60]];
  let at=4;
  for(const [index,start]of corners.entries()){
    const end=corners[(index+1)%4],arc=index===2&&opts.curve;
    shape[at++]=arc?0x12:0x10;
    const values=arc?[50,60,...start,...end]:index===1?[...end,...start]:[...start,...end];
    for(const v of values){shape.writeDoubleLE(v,at);at+=8;}
    if(arc)shape[at++]=1;
  }
  const props=group('Params',group('User',
    group('Var',text('Name','PERO_PANEL_ID'),text('Value','plate')),
    group('Var',text('Name','PERO_ORIGIN_PART_ID'),text('Value','origin')),
    group('Var',text('Name','other'),text('Value','NOT_FOR_CARD')),
    ...Object.entries(opts.properties??{}).map(([k,v])=>group('Var',text('Name',k),text('Value',v)))));
  const {direction,angle}=opts.texture??{direction:2,angle:Math.PI/2};
  const board=group('Obj',...common(4002,23),frame(0),props,num('Thick',opts.badThickness?0:18),
    text('Mat','Дуб\rPRIVATE_SKU'),...direction===undefined?[]:[node('TexDir',3,direction)],
    ...angle===undefined?[]:[num('TexAngle',angle)],node('Contour',7,shape),
    group('Butts',
      group('Butt',node('Elem',4,opts.badBand?99:1),text('Mat','Лента\rPRIVATE_SKU'),num('Thick',1),
        num('Width',22),node('Clip',2,false),num('Allowance',2),num('Overhung',.4)),
      group('Butt',node('Elem',4,opts.repeatedBand?1:2),num('Thick',opts.zeroBand?0:.8),text('Sign','NOT_FOR_CARD'))));
  const other=group('Obj',...common(4002,opts.duplicate?23:9),frame(220),num('Thick',16),node('Contour',7,shape),
    ...opts.noMaterial?[]:[text('Mat','Ясень')]);
  const owner=group('Obj',...common(3001,43),frame(0),group('Params'),node('FastID',4,81),node('SalonType',3,0));
  const drill=(entry:number[],direction:number[])=>group('Hole',...coord(entry),...coord(direction,'Dir'),
    num('Radius',2),num('Depth',8),node('DrillMode',3,2));
  const catalog=group('F81',node('FastID',4,81),text('Name','NOT_FOR_CARD'),num('ParamOffset',0),
    ...coord([-100,-100,-100],'Min'),...coord([500,500,500],'Max'),
    group('Holes',drill([100,30,9],[-1,0,0]),drill([50,30,0],[0,0,1]),drill([0,24,9],[1,0,0]),
      drill([opts.partial?340:320,26,8],[-1,0,0])));
  const model=group('Model',group('Obj',...common(1005,2),frame(50),
    group('Objs',board,other,...opts.owner?[owner]:[])));
  const minor=opts.modern?15:13;
  return encodeTree({tags,header:group('Header',node('Version',3,minor)),document:group('Document',
    node('VersionMajor',3,opts.modern?23:10),node('VersionMinor',3,minor),model,group('FurnList',...opts.owner&&!opts.broken?[catalog]:[]))});
}

it('показывает фактические поля двух панелей и нули каталожных отверстий в эскизе без крепежа',()=>{
  const result=panelSheet(fixture());
  expect(result.coverage).toBe('checked');
  expect(result.panels).toHaveLength(2);
  expect(result.panels.find(p=>p.panelId===23)).toEqual({panelId:23,sourceId:'origin',name:'Деталь',material:'Дуб',
    sizes:{basis:'unresolved',contourMm:[100,60],finishedMm:null,coreMm:null,blankMm:null,note:expect.any(String)},
    thicknessMm:18,textureDirection:2,textureAngleRad:Math.PI/2,segmentCount:4,catalogHoles:0,edgeHoles:0,bands:[
      {segment:1,material:'Лента',thicknessMm:1,widthMm:22,clip:false,allowanceMm:2,overhungMm:.4,lengthMm:60,holes:0},
      {segment:2,material:null,thicknessMm:.8,widthMm:null,clip:null,allowanceMm:null,overhungMm:null,lengthMm:100,holes:0},
    ]});
  expect(result.panels.find(p=>p.panelId===9)).toMatchObject({name:'Деталь',sourceId:null,material:'Ясень',
    thicknessMm:16,textureDirection:null,textureAngleRad:null,bands:[],catalogHoles:0,edgeHoles:0});
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE_SKU|NOT_FOR_CARD/);
});

it('считает кромку по исходной дуге и не подставляет другие материалы вместо пропущенного',()=>{
  const result=panelSheet(fixture({curve:true,noMaterial:true}));
  expect(result.panels.find(p=>p.panelId===23)?.bands.find(b=>b.segment===2)?.lengthMm).toBeCloseTo(50*Math.PI,6);
  expect(result.panels.find(p=>p.panelId===9)?.material).toBeNull();
});

it('привязывает каналы по UID и номеру торца, различает пласть и торцы с кромкой и без неё',()=>{
  const bytes=fixture({owner:true});
  const audit=boring.auditBoring(bytes);
  expect(audit).toMatchObject({coverage:'checked',matched:4,banded:1});
  const spy=vi.spyOn(boring,'auditBoring');
  try{
    const result=panelSheet(bytes,audit);
    expect(spy).not.toHaveBeenCalled();
    expect(panelSheet(bytes)).toEqual(result);
    expect(spy).toHaveBeenCalledOnce();
    expect(result.coverage).toBe('checked');
    expect(result.panels.find(p=>p.panelId===23)).toMatchObject({catalogHoles:3,edgeHoles:2,
      bands:[{segment:1,holes:1},{segment:2,holes:0}]});
    expect(result.panels.find(p=>p.panelId===9)).toMatchObject({catalogHoles:1,edgeHoles:1,bands:[]});
    expect(JSON.stringify(result)).not.toContain('NOT_FOR_CARD');
  }finally{spy.mockRestore();}
});

it('отличает отсутствие владельцев от неполной сверки или повреждённой ссылки на каталог',()=>{
  for(const opts of [{broken:true},{partial:true}]){
    const result=panelSheet(fixture({owner:true,...opts}));
    expect(result.coverage).toBe('partial');
    expect(result.panels).toHaveLength(2);
    expect(result.panels.every(p=>p.catalogHoles===null&&p.edgeHoles===null&&p.bands.every(b=>b.holes===null))).toBe(true);
  }
});

it('не принимает чужую сверку и не выдаёт повреждённые ссылки на участки как точные данные',()=>{
  const bytes=fixture({owner:true}),audit=boring.auditBoring(bytes);
  const foreign={...audit,holes:audit.holes.map(h=>h.status==='matched'?{...h,panelId:999}:h)};
  const unknown=panelSheet(bytes,foreign);
  expect(unknown.coverage).toBe('partial');
  expect(unknown.panels.every(p=>p.catalogHoles===null)).toBe(true);
  for(const opts of [{badBand:true},{badThickness:true},{duplicate:true}])
    expect(panelSheet(fixture(opts)).coverage).not.toBe('checked');
  expect(panelSheet(Buffer.from('не B3D'))).toEqual({coverage:'unavailable',panels:[]});
});

it('не удваивает число отверстий на торце с двумя записями кромки',()=>{
  const result=panelSheet(fixture({repeatedBand:true}));
  expect(result.coverage).toBe('partial');
  expect(result.panels.find(p=>p.panelId===23)?.bands).toMatchObject([
    {segment:1,holes:null},{segment:1,holes:null},
  ]);
});

it('показывает фактический ноль как неподтверждённое назначение, сохраняя остальные участки и плиты',()=>{
  const result=panelSheet(fixture({zeroBand:true}));
  expect(result.coverage).toBe('partial');
  expect(result.panels).toHaveLength(2);
  expect(result.panels.find(p=>p.panelId===23)?.bands).toMatchObject([
    {segment:1,material:'Лента',thicknessMm:1,holes:0},
    {segment:2,material:null,thicknessMm:0,lengthMm:100,holes:null},
  ]);
  expect(result.panels.find(p=>p.panelId===9)).toMatchObject({material:'Ясень',catalogHoles:0,edgeHoles:0});
});

const projection={PERO_TEXTURE_IMAGE:'facade-ash-1',PERO_TEXTURE_ROTATION_DEG:'-90',
  PERO_TEXTURE_SCALE_MM:'560.5',PERO_TEXTURE_SCALE_MM_Y:'930'};
const product={PERO_MATERIAL_MANUFACTURER:'Фабрика',PERO_MATERIAL_ARTICLE:'А-24.07',PERO_MATERIAL_DECOR:'Ясень светлый'};
const projected={id:'facade-ash-1',rotationDeg:270,scaleMm:560.5,scaleMmY:930};

it('читает проекцию, резервный цвет и декор только из нативных полей конкретной панели',()=>{
  const properties={...projection,...product,PERO_MATERIAL_COLOR:'#a85E10',PERO_MATERIAL_SOURCE:'C:\\private\\source',
    PERO_TEXTURE_FILENAME:'/private/textures/ash.jpg',PERO_MATERIAL_COLLECTION:'PRIVATE_COLLECTION'};
  const result=panelSheet(fixture({properties,owner:true}));
  expect(result.coverage).toBe('checked');
  expect(result.panels.find(p=>p.panelId===23)?.decor).toEqual({...projected,fallbackColor:'#a85E10',
    product:{manufacturer:'Фабрика',article:'А-24.07',decor:'Ясень светлый'}});
  expect(result.panels.find(p=>p.panelId===9)?.decor).toBeUndefined();
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE|textures|NOT_FOR_CARD|PERO_/i);
});

it('нормализует угол и не достраивает неполную или недопустимую проекцию из названия материала',()=>{
  const read=(properties:Record<string,string>)=>panelSheet(fixture({properties})).panels.find(p=>p.panelId===23);
  expect(read({...projection,PERO_TEXTURE_ROTATION_DEG:'450',PERO_TEXTURE_SCALE_MM:'0.001',
    PERO_TEXTURE_SCALE_MM_Y:'1000000'})?.decor).toEqual({...projected,rotationDeg:90,scaleMm:.001,scaleMmY:1_000_000});
  for(const angle of ['0','-360','720'])
    expect(read({...projection,PERO_TEXTURE_IMAGE:'a'.repeat(64),PERO_TEXTURE_ROTATION_DEG:angle})?.decor?.rotationDeg).toBe(0);
  for(const key of Object.keys(projection)){
    const row:Record<string,string>={...projection,...product};
    delete row[key];
    expect(read(row)?.decor).toBeUndefined();
  }
  for(const value of ['','BAD','x_/1','a'.repeat(65),'-first','../file.png','C:\\private\\ash.jpg','https://invalid.test/a'])
    expect(read({...projection,PERO_TEXTURE_IMAGE:value})?.decor).toBeUndefined();
  for(const key of ['PERO_TEXTURE_SCALE_MM','PERO_TEXTURE_SCALE_MM_Y'])
    for(const value of ['0','-1','0.0009','1000001','0x10','NaN','1.2m','Infinity','1e20'])
      expect(read({...projection,[key]:value})?.decor).toBeUndefined();
  for(const value of ['',' ','NaN','Infinity','45deg','0x1a'])
    expect(read({...projection,PERO_TEXTURE_ROTATION_DEG:value})?.decor).toBeUndefined();
  expect(read(product)?.decor).toBeUndefined();
});

it('отбрасывает пути и неполные подписи товара, сохраняет корректную геометрию и рисунок',()=>{
  for(const properties of [{...projection,PERO_MATERIAL_ARTICLE:'А-24.07'},
    {...projection,...product,PERO_MATERIAL_MANUFACTURER:'C:\\private\\model.png'},
    {...projection,...product,PERO_MATERIAL_ARTICLE:'https://test.invalid/private'},
    {...projection,...product,PERO_MATERIAL_DECOR:'/private/folder'},
    {...projection,...product,PERO_MATERIAL_DECOR:'Декор\rPRIVATE'},
    {...projection,...product,PERO_MATERIAL_DECOR:'Н'.repeat(1024)}]){
    const result=panelSheet(fixture({properties:{...properties,PERO_MATERIAL_COLOR:'url(private)'},owner:true}));
    expect(result.panels.find(p=>p.panelId===23)).toMatchObject({decor:projected,catalogHoles:3,textureDirection:2});
    expect(result.panels.find(p=>p.panelId===23)?.decor).toEqual(projected);
    expect(JSON.stringify(result)).not.toMatch(/private/i);
  }
});

it('распознаёт только калиброванные локальные направления 10.13 и не выводит их из поворота PERO',()=>{
  const read=(texture:{direction?:number;angle?:number},modern=false)=>
    panelSheet(fixture({properties:projection,texture,modern})).panels.find(p=>p.panelId===23);
  for(const angle of [Math.PI/2,1.5707963705062866]){
    expect(read({direction:1,angle})).toMatchObject({grain:'u',textureAngleRad:angle,decor:projected});
    expect(read({direction:1,angle},true)).toMatchObject({textureDirection:1,textureAngleRad:angle});
    expect(read({direction:1,angle},true)?.grain).toBeUndefined();
  }
  expect(read({direction:2})).toMatchObject({grain:'v',textureAngleRad:null,decor:projected});
  expect(read({direction:2},true)?.grain).toBeUndefined();
  for(const texture of [{},{direction:1},{direction:2,angle:0},{direction:2,angle:Math.PI/2},
    {direction:1,angle:Math.PI/2+.001},{direction:4,angle:Math.PI/2}])
    expect(read(texture)?.grain).toBeUndefined();
});
