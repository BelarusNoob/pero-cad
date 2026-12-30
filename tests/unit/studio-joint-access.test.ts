import {expect,it} from 'vitest';
import {encodeTree,type Tags} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import type {NativeNode} from '../../packages/web-model/src/native-artifact.js';
import type {Vec3} from '../../packages/web-model/src/spec.js';
import {reviewJointAccess} from '../../studio/kernel/joint-access.js';

// У всех деталей одно и то же имя. Подсказки о назначении крепежа в тексте нет.
function example(opts:{
  catalogMesh?:boolean;oblique?:boolean;reverse?:boolean;type?:number;panel?:Vec3;profile?:Vec3;tilt?:boolean;missing?:boolean;
  mate?:'matched'|'unmarked'|'ambiguous';obstacleUnmarked?:boolean;
}={}){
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
  const frame=(p:Vec3,ry=0,rw=1)=>group('Trans',...coords(p),number('Rx',0),number('Ry',ry),number('Rz',0),number('Rw',rw));
  const common=(type:number,id:number)=>[node('Type',4,type),text('Name','Элемент'),node('ID',4,id)];
  const contour=Buffer.alloc(136);
  contour.writeUInt32LE(4);
  const corners=[[0,0],[100,0],[100,60],[0,60]];
  corners.forEach((start,i)=>{
    const at=4+33*i;
    contour[at]=16;
    [...start,...corners[(i+1)%4]].forEach((v,k)=>contour.writeDoubleLE(v,at+1+8*k));
  });
  const board=(id:number,p:Vec3,unmarked=false,turn=false)=>group('Obj',...common(4002,id),
    turn?frame(p,Math.SQRT1_2,Math.SQRT1_2):frame(p),
    group('Params',group('User',...unmarked?[]:[
      group('Var',text('Name','PERO_PANEL_ID'),text('Value','leaf'+id)),
      ...id===14?[group('Var',text('Name','PERO_ORIGIN_PART_ID'),text('Value','base14'))]:[],
    ])),number('Thick',18),node('Contour',7,contour));
  const owner=group('Obj',...common(3001,11),frame([0,0,0]),group('Params'),node('FastID',4,27),node('SalonType',3,0));
  const bore=(p:Vec3,d:Vec3,r:number,depth:number)=>group('Hole',...coords(p),...coords(d,'Dir'),
    number('Radius',r),number('Depth',depth),node('DrillMode',3,2));
  const catalog=group('F27',node('FastID',4,27),text('Name','Элемент'),node('ParamType',3,opts.type??2),
    number('ParamOffset',16),...['Min','Max'].flatMap((key,i)=>Array.from('XYZ',c=>number(key+c,i?1000:-1000))),
    group('Holes',bore([0,30,9],[1,0,0],3,30),bore([30,30,0],opts.tilt?[.6,0,.8]:[0,0,1],7.5,12),
      bore([opts.mate?0:100,30,9],[-1,0,0],2,10)));
  const parts=[board(13,[0,0,0]),owner];
  const extra:NativeNode[]=[];
  if(opts.panel)parts.push(board(14,opts.panel,opts.obstacleUnmarked));
  // Из одного торца канал идёт по +X в деталь 13, а винт входит по −X в пласть детали 16.
  if(opts.mate)parts.push(board(16,[-18,0,100],opts.mate==='unmarked',true));
  if(opts.mate==='ambiguous')parts.push(board(17,[-18,0,100],false,true));
  if(opts.profile){
    const tri=Buffer.alloc(253);
    tri.writeUInt32LE(1);
    tri.writeUInt32LE(1,137);
    [0,0,0,10,0,0,0,10,0,...Array(4).fill([0,0,1]).flat()].forEach((v,i)=>tri.writeFloatLE(v,141+i*4));
    if(opts.catalogMesh){
      parts.push(group('Obj',...common(3001,15),frame(opts.profile),group('Params'),node('FastID',4,28),node('SalonType',3,0)));
      extra.push(group('F28',node('FastID',4,28),text('Name','Элемент'),number('ParamOffset',0),
        ...['Min','Max'].flatMap((key,i)=>Array.from('XYZ',c=>number(key+c,i?1000:-1000))),
        group('Holes',bore([20,0,5],[0,0,1],1,8)),node('TriData',7,tri)));
    }else parts.push(group('Obj',...common(10000,15),frame(opts.profile),group('Params'),text('Mat','Сталь'),node('TriData',7,tri)));
  }
  const assembly=group('Obj',...common(1005,5),frame([100,200,300],opts.oblique?Math.sin(Math.PI/8):opts.reverse?1:0,opts.oblique?Math.cos(Math.PI/8):opts.reverse?0:1),group('Objs',...parts));
  return encodeTree({tags,header:group('Header',node('Version',3,13)),document:group('Document',
    node('VersionMajor',3,10),node('VersionMinor',3,13),group('Model',assembly),group('FurnList',...opts.missing?[]:[catalog,...extra]))});
}

it('видимость на фасаде определяется мировой нормалью и препятствиями вдоль луча вперёд',()=>{
  const front=reviewJointAccess(example());
  expect(front).toMatchObject({coverage:'checked',examined:1,issues:[
    {ownerId:11,panelId:13,obstacleId:13,sourceId:'leaf13',kind:'front',distanceMm:0,overlapMm:null}]});
  expect(reviewJointAccess(example({reverse:true})).issues).toEqual([]);
  expect(reviewJointAccess(example({oblique:true})).coverage).toBe('partial');
  expect(reviewJointAccess(example({panel:[0,0,-80]})).issues).toEqual([]);
});

it('различает частичное перекрытие устья плитой и препятствие в глубине закрытой сборки',()=>{
  const mouth=reviewJointAccess(example({reverse:true,panel:[35,0,-18]}));
  expect(mouth).toMatchObject({coverage:'checked',examined:1,issues:[
    {ownerId:11,panelId:13,obstacleId:14,kind:'panel',distanceMm:0,overlapMm:expect.closeTo(2.5,6)}]});
  expect(reviewJointAccess(example({panel:[0,0,-48]})).issues).toMatchObject([{kind:'panel',distanceMm:30}]);
  expect(reviewJointAccess(example({reverse:true,panel:[37.5,0,-18]})).issues).toEqual([]);
});

it('проверяет ось на треугольниках профиля, а не только по его габаритам',()=>{
  const hit=reviewJointAccess(example({profile:[28,28,-5]}));
  expect(hit).toMatchObject({coverage:'checked',examined:1,issues:[
    {ownerId:11,panelId:13,obstacleId:15,kind:'profile',distanceMm:expect.closeTo(5,6),overlapMm:null}]});
  expect(reviewJointAccess(example({profile:[21,21,-5]})).issues).toMatchObject([{kind:'front'}]);
  expect(reviewJointAccess(example({profile:[28,28,-55]})).issues).toEqual([]);
});

it('учитывает геометрию из каталога в системе координат владельца',()=>{
  const report=reviewJointAccess(example({profile:[28,28,-5],catalogMesh:true}));
  expect(report).toMatchObject({coverage:'checked',examined:1,issues:[
    {kind:'profile',ownerId:11,obstacleId:15,distanceMm:expect.closeTo(5,6)}]});
  expect(reviewJointAccess(example({profile:[21,21,-5],catalogMesh:true})).issues).toMatchObject([{kind:'front'}]);
});

it('различает плиту стыка и плиту у края чашки, измеряет вход после поворота сборки',()=>{
  const report=reviewJointAccess(example({reverse:true,panel:[35,0,-18],mate:'matched'}));
  expect(report).toMatchObject({coverage:'checked',examined:1,issues:[{
    ownerId:11,panelId:13,sourceId:'leaf13',mateSourceId:'leaf16',obstacleId:14,obstacleSourceId:'base14',
    kind:'panel',overlapMm:2.5,distanceMm:0,
    cup:{entry:[70,230,300],diameterMm:15,depthMm:12,outward:[0,0,1],axisBlocked:false},
  }]});
});

it('различает пересечение оси плитой и сеткой, видимость без препятствия и частичные сведения о стыке',()=>{
  expect(reviewJointAccess(example({mate:'matched',panel:[0,0,-48]})).issues).toMatchObject([{
    kind:'panel',distanceMm:30,obstacleSourceId:'base14',mateSourceId:'leaf16',
    cup:{entry:[130,230,300],outward:[0,0,-1],axisBlocked:true},
  }]);
  expect(reviewJointAccess(example({mate:'matched',profile:[28,28,-5]})).issues).toMatchObject([{
    kind:'profile',obstacleSourceId:null,mateSourceId:'leaf16',cup:{axisBlocked:true},
  }]);
  expect(reviewJointAccess(example({mate:'matched'})).issues).toMatchObject([{
    kind:'front',obstacleSourceId:null,mateSourceId:'leaf16',cup:{axisBlocked:null},
  }]);
  for(const mate of [undefined,'unmarked','ambiguous'] as const){
    const report=reviewJointAccess(example({mate,panel:[0,0,-18],obstacleUnmarked:true}));
    expect(report.issues).toMatchObject([{kind:'panel',obstacleSourceId:null,mateSourceId:null,cup:{axisBlocked:true}}]);
    if(mate==='ambiguous')expect(report.coverage).toBe('partial');
  }
});

it('не объявляет отсутствие доступа проверенным без подтверждённых осей и каталога',()=>{
  for(const file of [Buffer.from('abc'),example({missing:true}),example({tilt:true}),example({type:3})]){
    const result=reviewJointAccess(file);
    expect(result.coverage).not.toBe('checked');
    expect(result.examined).toBe(0);
    expect(result.issues).toEqual([]);
  }
});
