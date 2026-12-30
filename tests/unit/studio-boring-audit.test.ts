import {expect,it} from 'vitest';
import {encodeTree,type Tags} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import type {NativeNode} from '../../packages/web-model/src/native-artifact.js';
import type {Vec2, Vec3} from '../../packages/web-model/src/spec.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';

type Drill={p:Vec3;d:Vec3;depth:number;mode?:number;radius?:number};
const side:Drill={p:[100,30,9],d:[-1,0,0],depth:25};
const face:Drill={p:[57,37,0],d:[0,0,1],depth:10};

// Два вложенных поворота. Каналы заданы в координатах владельца, контур панели
// записан с перевёрнутым участком. Имена деталей не указывают, где сверлить.
function mock(options:{drills?:Drill[];duplicate?:boolean;broken?:boolean;cut?:boolean;band?:number;
  outline?:Vec2[];bite?:'half'|'short';major?:10|23;noOwners?:boolean;noCatalog?:boolean;repeatUid?:boolean;badFrame?:boolean}={}){
  const tags:Tags=new WeakMap();
  function node(name:string,tag:number,value?:NativeNode['value'],children:NativeNode[]=[]){
    const n={name,value,children};
    tags.set(n,tag);
    return n;
  }
  const group=(name:string,...children:NativeNode[])=>node(name,0,undefined,children);
  const number=(name:string,v:number)=>node(name,5,v);
  const text=(name:string,v:string)=>node(name,6,v);
  const coords=(p:Vec3,prefix='')=>p.map((v,i)=>number(prefix+'XYZ'[i],v));
  const frame=(p:Vec3,rz=0,rw=1)=>group('Trans',...coords(p),number('Rx',0),number('Ry',0),number('Rz',rz),number('Rw',rw));
  const common=(type:number,id:number)=>[node('Type',4,type),text('Name','Элемент'),node('ID',4,id)];
  const corners:Vec2[]=options.bite==='short'?[[0,0],[100,0],[100,60],[70,60],[62,44],[62,60],[0,60]]:
    options.bite?[[0,0],[100,0],[100,60],[70,60],[30,60],[0,60]]:
    options.outline??[[0,0],[100,0],[100,60],[0,60]];
  const blob=Buffer.alloc(4+33*corners.length+(options.bite?17:0));
  blob.writeUInt32LE(corners.length);
  corners.forEach((start,i)=>{
    const end=corners[(i+1)%corners.length];
    const off=4+33*i+(options.bite&&i>3?17:0);
    if(options.bite&&i===3){
      blob[off]=0x12;
      [50,60,...start,...end].forEach((v,k)=>blob.writeDoubleLE(v,off+1+8*k));
      blob[off+49]=0;
      return;
    }
    blob[off]=16;
    (i===1?[...end,...start]:[...start,...end]).forEach((v,k)=>blob.writeDoubleLE(v,off+1+8*k));
  });
  const panel=(id:number)=>group('Obj',...common(4002,id),frame([0,0,0]),
    group('Params',group('User',group('Var',text('Name','PERO_PANEL_ID'),text('Value','part'+id)))),
    number('Thick',18),node('Contour',7,blob),
    group('Butts',group('Butt',node('Elem',4,options.band??1),text('Mat','Кромка'),number('Thick',1),number('Allowance',1))),
    ...(options.cut?[group('Cuts',group('Cut'))]:[]));
  const owner=group('Obj',...common(3001,11),frame([4,3,7],1,0),group('Params'),node('FastID',4,options.broken?77:27),node('SalonType',3,0));
  const holes=(options.drills??[face,side]).map(({p:[x,y,z],d:[dx,dy,dz],depth,mode=2,radius=3})=>
    group('Hole',...coords([4-x,3-y,z-7]),...coords([-dx,-dy,dz],'Dir'),number('Radius',radius),
      number('Depth',depth),node('DrillMode',3,mode)));

  const catalog=group('F27',node('FastID',4,27),text('Name','Крепёж'),number('ParamOffset',0),
    ...['Min','Max'].flatMap((key,i)=>Array.from('XYZ',c=>number(key+c,i?1000:-1000))),group('Holes',...holes));
  const assembly=group('Obj',...common(1005,5),frame([100,200,300],Math.SQRT1_2,Math.SQRT1_2),
    group('Objs',panel(13),...(options.duplicate?[panel(options.repeatUid?13:14)]:[]),...(options.noOwners?[]:[owner])));
  if(options.badFrame){
    const trans=assembly.children.find(c=>c.name==='Trans')!;
    trans.children.push(number('X',7));
  }
  const major=options.major??10, minor=major===10?13:15;
  return encodeTree({tags,header:group('Header',node('Version',3,minor)),document:group('Document',
    node('VersionMajor',3,major),node('VersionMinor',3,minor),group('Model',assembly),
    group('FurnList',...options.noCatalog?[]:[catalog]))});
}

it.each([10,23] as const)('находит отверстия с пласти и торца во вложенной группе B3D %i',major=>{
  const result=auditBoring(mock({major}));
  expect(result).toMatchObject({coverage:'checked',panels:1,owners:1,matched:2,through:0,banded:1});
  expect(result.holes[0]).toMatchObject({status:'matched',ownerId:11,fastId:27,holeIndex:0,panelId:13,sourceId:'part13',
    face:'N-',side:'face',segment:null,diameterMm:6,depthMm:10,drillMode:2,edgeBand:false,through:false,
    effectiveDepthMm:expect.closeTo(10,8),farStockMm:expect.closeTo(8,8),sideStockMm:expect.closeTo(20,8),
    entry:[expect.closeTo(63,8),expect.closeTo(257,8),expect.closeTo(300,8)]});
  expect(result.holes[1]).toMatchObject({face:'U+',side:'edge',segment:1,edgeBand:true,through:false,holeIndex:1,
    sideStockMm:expect.closeTo(6,8),farStockMm:expect.closeTo(75,8),
    direction:[expect.closeTo(0,8),expect.closeTo(-1,8),expect.closeTo(0,8)]});
});

it('отличает численную погрешность у пласти от смещённого или выходящего за материал канала',()=>{
  const result=auditBoring(mock({drills:[
    {...face,p:[57,37,-.00002],depth:18,mode:1},{...face,p:[57,37,-.1]}, {...face,p:[57,37,18]}, {...face,p:[2.9,37,0]},
    {...face,depth:20},{...side,p:[100,29,17]},{...face,p:[80,30,18],d:[0,0,-1]},
  ]}));
  expect(result).toMatchObject({coverage:'partial',matched:2,through:1});
  expect(result.holes[0]).toMatchObject({through:true,effectiveDepthMm:expect.closeTo(17.99998,8)});
  expect(result.holes.at(-1)).toMatchObject({face:'N+',through:false});
  expect(result.holes.slice(1,6).every(h=>h.panelId===null)).toBe(true);
});

it('учитывает впадину и радиус сверла на непрямоугольной пласти',()=>{
  const result=auditBoring(mock({outline:[[0,0],[100,0],[100,20],[60,20],[60,60],[0,60]],
    drills:[{...face,p:[58,32,0]},{...face,p:[80,30,0]},{...face,p:[54,40,0]}]}));
  expect(result.holes.map(h=>h.status)).toEqual(['outside','outside','matched']);
  expect(result.holes[2].sideStockMm).toBeCloseTo(3,8);
  const inward=auditBoring(mock({outline:[[0,0],[100,0],[100,20],[60,20],[60,60],[0,60]],drills:[{...side,p:[60,30,9]}]}));
  expect(inward.holes[0].status).toBe('unsupported');
});

it('проверяет канал от прямого торца до дуги выреза, встречный вход и кромку исходного отрезка',()=>{
  const entry:Drill={p:[100,34,9],d:[-1,0,0],depth:60};
  const r=auditBoring(mock({bite:'half',drills:[
    entry,{...entry,depth:40},{...entry,p:[0,34,9],d:[1,0,0]},
    {...entry,p:[100,38,9]},{...entry,d:[1,0,0]},{...entry,p:[50,40,9],d:[0,-1,0]},
  ]}));
  expect(r.matched).toBe(3);
  expect(r.holes[0]).toMatchObject({segment:1,edgeBand:true,face:'U+',sideStockMm:expect.closeTo(3,8)});
  expect(r.holes[1].sideStockMm).toBeCloseTo(Math.hypot(10,26)-20-3,8);
  expect(r.holes[2]).toMatchObject({segment:5,edgeBand:false,face:'U-',sideStockMm:expect.closeTo(3,8)});
  expect(r.holes.slice(3).map(h=>h.status)).toEqual(['outside','outside','unsupported']);
  // Ближайшая точка всей окружности не принадлежит короткой дуге.
  const short=auditBoring(mock({bite:'short',drills:[{p:[0,39,9],d:[1,0,0],depth:51}]}));
  expect(short.holes[0].sideStockMm).toBeCloseTo(6,8);
});

it('не подменяет неопределённые привязки выбором первой панели или поиском ближайшей',()=>{
  expect(auditBoring(mock({duplicate:true})).holes[0]).toMatchObject({status:'ambiguous',panelId:null});
  for(const options of [{broken:true},{noCatalog:true},{drills:[]},{cut:true},{noOwners:true},
      {duplicate:true,repeatUid:true},{band:7},{drills:[{...face,d:[0.6,0,0.8] as Vec3}]}]){
    const result=auditBoring(mock(options));
    expect(result.coverage).not.toBe('checked');
    expect(result.matched).toBe(0);
    expect(result.notes.length).toBeGreaterThan(0);
  }
  expect(auditBoring(mock({badFrame:true}))).toMatchObject({coverage:'unavailable',matched:0});
  expect(auditBoring(Buffer.from('не модель'))).toMatchObject({coverage:'unavailable',holes:[],matched:0});
});
