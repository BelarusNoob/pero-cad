import {expect,it} from 'vitest';
import type {RunnerCard} from '../../studio/library/runner-catalog.js';
import type {Vec3} from '../../packages/web-model/src/spec.js';
import type {DrawerSelection} from '../../studio/agent/drawer.js';
import type {Snapshot} from '../../studio/agent/workspace.js';
import {assessRunner} from '../../studio/agent/runner-fit.js';

const roles:DrawerSelection={leftSide:'a',rightSide:'b',bottom:'c',rear:'d',facade:'e',
  leftSupport:'f',rightSupport:'g',backSupport:'h'};
// Условный паспорт с другими пропорциями, отличными от закрытых образцов.
const profile:RunnerCard={
  maker:'Образец',article:'Контроль',nominalMm:360,physicalDepthMm:370,minWidthExclusiveMm:194,
  supportThicknessMm:[16,18],facadeThicknessMm:20,facadeOffsetZMm:3,
  baseOffsetYMm:20,meshMinY:-17,meshMaxY:42,meshMinZ:-364,reservedAboveWallMm:2,facadeInsetMm:12,
  box:{bottom:'insetRear',gapMm:8,wallMm:12,bottomMm:10,riseMm:8,depthMm:350,travelMm:320},
};

type Part=Snapshot['artifact']['readback']['parts'][number];
function plate(id:string,k:number,min:Vec3,max:Vec3):Part{
  const a=[...min] as Vec3,b=[...max] as Vec3,c=[...max] as Vec3,d=[...max] as Vec3;
  b[k]=c[k]=d[k]=min[k];
  b[(k+2)%3]=min[(k+2)%3];
  d[(k+1)%3]=min[(k+1)%3];
  return {id,type:4002,bounds:{min,max},thickness:max[k]-min[k],cuts:[],edges:[],bend:null,turned:null,development:null,
    worldMatrixColumnMajor:k===0?[0,1,0,0,0,0,1,0,1,0,0,0,...min,1]:
      k===1?[1,0,0,0,0,0,-1,0,0,1,0,0,...min,1]:[1,0,0,0,0,1,0,0,0,0,1,0,...min,1],
    segments:[[a,b],[b,c],[c,d],[d,a]].map(([start,end])=>({type:'line' as const,start,end}))};
}
function sample():Snapshot{
  const parts=[
    plate('a',0,[38,60,27],[50,210,377]),
    plate('b',0,[510,60,27],[522,210,377]),
    plate('c',1,[50,68,27],[510,78,365]),
    plate('d',2,[50,68,365],[510,210,377]),
    plate('e',2,[14,22,7],[548,250,27]),
    plate('f',0,[14,40,30],[30,260,482]),
    plate('g',0,[530,40,30],[548,260,482]),
    plate('h',2,[30,40,482],[530,260,490]),
    plate('low',1,[30,20,30],[530,40,482]),
    plate('high',1,[30,260,30],[530,280,482]),
  ];
  return {id:'sample',parentId:null,program:{source:'пример',params:{}},
    result:{status:'calculated',scene:{name:'Образец',modules:[],materials:[],panels:[],units:'mm'},
      info:{partCount:parts.length},proof:{protocol:1,runtime:'vm',image:'sample',inputHash:'in',sceneHash:'shape',elapsedMs:1}},
    artifact:{b3d:Buffer.from('BZ85'),glb:Buffer.from('glTF'),issues:[],hashes:{scene:'shape',glb:'mesh',b3d:'sample'},
      scene:{name:'Образец',modules:[],materials:[],panels:[],units:'mm',bounds:{min:[14,20,7],max:[548,280,490]}},
      readback:{profile:'10.13',verified:true,complete:true,limitations:[],parts,
        slides:[{id:'motion',origin:[0,0,0],delta:[0,0,-320],movingIds:['a','b','c','d','e']}],rotations:[]},
      geometryReview:{coverage:'checked',examined:0,notes:[],findings:[],
        contacts:{coverage:'checked',examined:0,notes:[],pairs:[],unconnected:[]},
        motion:{coverage:'checked',examined:1,notes:[],findings:[],
          motions:[{id:'motion',kind:'drawer',label:'Выдвижение',tested:20}]}}}};
}

it('сверяет ширину, глубину, нижнюю и верхнюю границы по паспорту без обещания выпуска',()=>{
  const snapshot=sample();
  const report=assessRunner(snapshot,roles,profile);
  expect(report).toMatchObject({
    status:'candidate',releaseAllowed:false,drillingVerified:false,
    actual:{openingWidthMm:500,freeDepthMm:452,boxWidthMm:484,leftGapMm:8,rightGapMm:8,
      leftWallBottomYMm:60,rightWallBottomYMm:60,facadeOffsetMm:3,travelMm:320},
    required:{minDepthMm:370,boxWidthMm:484,bottomWidthMm:460,rearWidthMm:460,bottomDepthMm:338,
      wallBottomYMm:60,workingBottomYMm:40,workingTopYMm:238,maxWallHeightMm:176,
      bottomBottomYMm:68,boxFrontZMm:27,boxRearZMm:377,travelMm:320},
    differences:[],blockers:[],unknowns:[],
  });
});

function band(part:Part,count=1){
  part.edges=Array.from({length:count},(_,i)=>({material:'Контрольная лента',thickness:i%2 ? .6 : 1,
    width:i%2?null:22,contourIndex:0,segmentIndex:i,nativeIndex:i}));
}

it('сверяет номинальные размеры по тому же паспорту с кромкой на фасаде и любых деталях ящика',()=>{
  const plain=assessRunner(sample(),roles,profile);
  for(const id of Object.values(roles)){
    const snapshot=sample();
    band(snapshot.artifact.readback.parts.find(p=>p.id===id)!,id===roles.facade?4:1);
    const copy=structuredClone(snapshot.artifact.readback);
    const report=assessRunner(snapshot,roles,profile);
    expect(report).toMatchObject({status:'candidate',bandedPanelIds:[id],actual:plain.actual,required:plain.required,
      differences:[],blockers:[],unknowns:[],releaseAllowed:false,drillingVerified:false});
    expect(report.notes.join(' ')).toMatch(/номинальн/i);
    expect(report.notes.join(' ')).toMatch(/технолог/i);
    expect(snapshot.artifact.readback).toEqual(copy);
  }
});

it('при кромлении сохраняет проверку зазоров и препятствий, не пересчитывает габариты по толщине ленты',()=>{
  const snapshot=sample();
  const {parts}=snapshot.artifact.readback;
  for(const part of parts.slice(0,8))band(part,4);
  const mismatch=assessRunner(snapshot,roles,{...profile,box:{...profile.box,gapMm:7}});
  expect(mismatch.status).toBe('change');
  expect(new Set(mismatch.bandedPanelIds)).toEqual(new Set(Object.values(roles)));
  expect(mismatch.bandedPanelIds).toHaveLength(8);
  expect(mismatch.differences).toContainEqual({field:'leftGapMm',expectedMm:7,actualMm:8});
  parts.push(plate('obstacle',0,[35,43,360],[40,51,400]));
  expect(assessRunner(snapshot,roles,profile)).toMatchObject({status:'blocked',actual:{obstacleId:'obstacle'}});
});

it('не принимает разрыв контура, повтор ребра или наклонную грань за прямоугольную панель с кромкой',()=>{
  for(const damage of ['gap','repeated','diagonal','normal']){
    const snapshot=sample();
    const part=snapshot.artifact.readback.parts[4];
    band(part,4);
    const line=part.segments[0];
    if(line.type!=='line')throw Error('Для проверки нужен прямой участок.');
    if(damage==='gap')line.end[0]-=2;
    if(damage==='repeated')part.segments[0]=part.segments[2];
    if(damage==='diagonal')line.end[1]+=1;
    if(damage==='normal')part.worldMatrixColumnMajor[10]=0;
    expect(assessRunner(snapshot,roles,profile).status).toBe('incomplete');
  }
});

it('выявляет несовместимые толщину, положение, длину и ход без подгонки уже сохранённой сборки',()=>{
  const snapshot=sample();
  const original=JSON.stringify(snapshot);
  const assessment=assessRunner(snapshot,roles,{...profile,
    facadeOffsetZMm:1,box:{...profile.box,gapMm:9,depthMm:340,travelMm:311,bottomMm:9,riseMm:10}});
  expect(assessment.status).toBe('change');
  expect(assessment.actual).toMatchObject({bottomWidthMm:460,bottomDepthMm:338,bottomMm:10,
    rearWidthMm:460,rearBackZMm:377,travelMm:320,facadeOffsetMm:3});
  expect(assessment.required).toMatchObject({bottomWidthMm:458,bottomDepthMm:328,bottomMm:9,
    rearWidthMm:458,boxRearZMm:369,travelMm:311,facadeOffsetMm:1});
  expect(assessment.differences).toEqual(expect.arrayContaining([
    {field:'leftGapMm',actualMm:8,expectedMm:9},
    {field:'rightGapMm',actualMm:8,expectedMm:9},
    {field:'travelMm',actualMm:320,expectedMm:311},
    {field:'rearBackZMm',actualMm:377,expectedMm:369},
    {field:'bottomDepthMm',actualMm:338,expectedMm:328},
  ]));
  expect(assessment.notes.join(' ')).toContain('присадк');
  expect(JSON.stringify(snapshot)).toBe(original);
});

it('не даёт положительного заключения без фасада, проверенных осей, задней стенки или полного паспорта',()=>{
  const saved=sample();
  const partial=assessRunner(saved,{leftSide:'a',rightSide:'b'},profile);
  expect(partial.status).toBe('incomplete');
  expect(partial.required.boxWidthMm).toBeNull();
  expect(partial.actual.freeDepthMm).toBeNull();
  expect(partial.unknowns.join(' ')).toContain('фасад');
  expect(assessRunner(saved,roles,{...profile,facadeInsetMm:undefined}).status).toBe('incomplete');
  const upper=saved.artifact.readback.parts.pop()!;
  expect(assessRunner(saved,roles,profile).status).toBe('incomplete');
  saved.artifact.readback.parts.push(upper);
  saved.artifact.readback.slides=[];
  expect(assessRunner(saved,roles,profile).status).toBe('incomplete');
});

it('ограничивает ширину строго, учитывает глубину и высоту узла, резерв сверху и препятствия',()=>{
  const saved=sample();
  const blocked=(changes:Partial<RunnerCard>)=>assessRunner(saved,roles,{...profile,...changes});
  expect(blocked({physicalDepthMm:453})).toMatchObject({status:'blocked',actual:{freeDepthMm:452}});
  expect(blocked({physicalDepthMm:452}).status).toBe('candidate');
  expect(blocked({minWidthExclusiveMm:500}).status).toBe('blocked');
  expect(blocked({meshMinY:-21}).status).toBe('blocked');
  expect(blocked({meshMaxY:177}).status).toBe('blocked');
  expect(blocked({supportThicknessMm:[16]}).status).toBe('blocked');
  const pin=plate('pin',0,[35,43,360],[40,51,400]);
  saved.artifact.readback.parts.push(pin);
  expect(blocked({})).toMatchObject({status:'blocked',actual:{freeDepthMm:330,obstacleId:'pin'}});
  pin.bounds.min[0]=6;
  pin.bounds.max[0]=10;
  expect(blocked({}).status).toBe('candidate');
});

it('не использует произвольную грань вместо монтажной плоскости и отмечает неоднозначность опоры',()=>{
  const front=sample();
  const [, , , ,facade,left,right]=front.artifact.readback.parts;
  facade!.worldMatrixColumnMajor[10]=0;
  expect(assessRunner(front,roles,profile).status).toBe('incomplete');
  facade!.worldMatrixColumnMajor[10]=1;
  left!.segments.pop();
  expect(assessRunner(front,roles,profile).status).toBe('incomplete');
  right!.bounds.min[2]+=7;
  expect(assessRunner(front,roles,profile).status).toBe('blocked');
  const short=sample();
  short.artifact.readback.parts[7]=plate('h',2,[30,100,482],[530,260,490]);
  expect(assessRunner(short,roles,profile).status).toBe('incomplete');
  const duplicated=sample();
  duplicated.artifact.readback.parts.push({...structuredClone(duplicated.artifact.readback.parts[5]),id:'u'});
  expect(assessRunner(duplicated,roles,profile).status).toBe('incomplete');
});

it('отмечает выступ опоры за задник и не пропускает скрытую стенку внутри движущейся группы',()=>{
  const saved=sample();
  const {parts,slides}=saved.artifact.readback;
  parts[5]=plate('f',0,[14,40,30],[30,260,487]);
  const check=assessRunner(saved,roles,profile);
  expect(check.status).toBe('change');
  expect(check.differences).toContainEqual({field:'leftRearExtensionMm',actualMm:5,expectedMm:0});
  parts.push(plate('inside',2,[50,68,27],[510,210,39]));
  slides[0].movingIds.push('inside');
  const extra=assessRunner(saved,roles,profile);
  expect(extra.status).toBe('incomplete');
  expect(extra.unknowns.join(' ')).toContain('inside');
  parts[parts.length-1]=plate('inside',2,[120,140,-3],[200,160,7]);
  expect(assessRunner(saved,roles,profile).status).toBe('change');
});

function inset(){
  const saved=sample();
  const {parts}=saved.artifact.readback;
  parts[5]=plate('f',0,[14,40,30],[30,260,490]);
  parts[6]=plate('g',0,[530,40,30],[546,260,490]);
  saved.artifact.geometryReview!.contacts!.pairs=[
    {partIds:['f','h'],axis:'x',areaMm2:1760,gapMm:0},
    {partIds:['h','g'],axis:'x',areaMm2:1760,gapMm:0},
  ];
  return saved;
}

it('различает вкладной и накладной задники по плоскостям, сохраняя прежнюю сверку рельса при нулевом выпуске',()=>{
  const saved=inset();
  const {parts}=saved.artifact.readback;
  band(parts[7]);
  const original=structuredClone(parts);
  const fit=assessRunner(saved,roles,profile);
  expect(fit).toMatchObject({status:'candidate',backPlacement:'inset',bandedPanelIds:['h'],
    actual:{leftRearExtensionMm:8,rightRearExtensionMm:8,freeDepthMm:452},
    required:{leftRearExtensionMm:8,rightRearExtensionMm:8},differences:[],releaseAllowed:false});
  expect(fit.notes.join(' ')).toMatch(/вкладн/iu);
  expect(parts).toEqual(original);
  parts[7]=plate('h',2,[30,40,479],[530,260,487]);
  expect(assessRunner(saved,roles,profile)).toMatchObject({
    status:'candidate',backPlacement:'inset',differences:[],
    actual:{leftRearExtensionMm:11,rightRearExtensionMm:11,freeDepthMm:449},
    backSupport:{thicknessMm:8,leftBeyondMm:3,rightBeyondMm:3},
  });
  const overlay=sample();
  overlay.artifact.readback.parts[7]=plate('h',2,[14,40,482],[548,260,490]);
  overlay.artifact.geometryReview!.contacts!.pairs=[
    {partIds:['f','h'],axis:'z',areaMm2:3520,gapMm:0},
    {partIds:['h','g'],axis:'z',areaMm2:3520,gapMm:0},
  ];
  expect(assessRunner(overlay,roles,profile)).toMatchObject({
    status:'candidate',backPlacement:'overlay',actual:{leftRearExtensionMm:0,rightRearExtensionMm:0}});
  const old=assessRunner(sample(),roles,profile);
  expect(old).toMatchObject({status:'candidate',backPlacement:'unconfirmed'});
  expect(old.notes.join(' ')).toMatch(/креплен|опирани/iu);
});

function circle(x:number,y:number,radius=4.5,z=482){
  return {type:'circle' as const,center:[x,y,z] as Vec3,radius};
}

function flatPart(p:Part){
  if(p.thickness===null)throw Error('Для проверки нужна плита.');
  return p;
}

function perforatedBack(overlay=false){
  const saved=overlay?sample():inset();
  const {parts}=saved.artifact.readback;
  if(overlay){
    parts[7]=plate('h',2,[14,40,482],[548,260,490]);
    saved.artifact.geometryReview!.contacts!.pairs=[
      {partIds:['f','h'],axis:'z',areaMm2:3520,gapMm:0},
      {partIds:['h','g'],axis:'z',areaMm2:3960,gapMm:0},
    ];
  }
  flatPart(parts[7]).segments.push(circle(60,70),circle(500,70),circle(60,230),circle(500,230));
  return saved;
}

it('сохраняет круглые проёмы задника вдали от опор и не считает их подтверждением подвесов',()=>{
  for(const overlay of [false,true]){
    const saved=perforatedBack(overlay);
    const original=structuredClone(saved.artifact.readback);
    const result=assessRunner(saved,roles,profile);
    expect(result).toMatchObject({status:'candidate',backPlacement:overlay?'overlay':'inset',
      backSupport:{circularOpenings:4},actual:{freeDepthMm:452},differences:[],releaseAllowed:false});
    expect(result.notes.join(' ')).toMatch(/подвес/i);
    expect(saved.artifact.readback).toEqual(original);
    saved.artifact.readback.parts.push(plate('pin',0,[35,43,360],[40,51,400]));
    expect(assessRunner(saved,roles,profile)).toMatchObject({
      status:'blocked',actual:{freeDepthMm:330,obstacleId:'pin'}});
  }
});

it('не подтверждает опору при попадании круга в опорную полосу, выходе на край или дефекте контура',()=>{
  for(const [overlay,opening] of [
    [true,circle(34,150)],[true,circle(530,150)],[false,circle(34.5,150)],[false,circle(530,150)],
    [false,circle(300,259)],[false,circle(60,75)],[false,circle(280,135,0)],
    [false,circle(280,135,4,490)],[false,circle(NaN,135)],
  ] as const){
    const saved=perforatedBack(overlay);
    flatPart(saved.artifact.readback.parts[7]).segments.push(opening);
    const report=assessRunner(saved,roles,profile);
    expect(report.backPlacement).toBe('unconfirmed');
    expect(report.status).not.toBe('candidate');
  }
  const short=perforatedBack();
  short.artifact.readback.parts[7].segments.shift();
  expect(assessRunner(short,roles,profile).status).not.toBe('candidate');
  const absent=perforatedBack(true);
  absent.artifact.geometryReview!.contacts!.pairs.pop();
  expect(assessRunner(absent,roles,profile).status).not.toBe('candidate');
  const moving=perforatedBack(true);
  moving.artifact.readback.slides[0].movingIds.push('h');
  expect(()=>assessRunner(moving,roles,profile)).toThrow(/неподвижные детали корпуса/i);
});

it('разрешение на внутренние контуры задника не ослабляет проверку других ролей или фрезеровки',()=>{
  for(const i of [0,1,2,3,4,5,6]){
    const saved=perforatedBack();
    flatPart(saved.artifact.readback.parts[i]).segments.push(circle(280,120));
    expect(assessRunner(saved,roles,profile).status).not.toBe('candidate');
  }
  const cut=perforatedBack();
  flatPart(cut.artifact.readback.parts[7]).cuts.push({type:'TFurnCut',face:null,entry:null,direction:null,
    diameter:9,depth:8,developmentCenter:null,calculated:null});
  expect(assessRunner(cut,roles,profile)).toMatchObject({status:'incomplete',backPlacement:'unconfirmed'});
});

it('не принимает неполную опору, зазор, наложение или только одну совпавшую сторону за вкладной узел',()=>{
  for(const [key,replacement] of [
    [6,plate('g',0,[530,40,30],[546,260,482])],
    [7,plate('h',2,[30,40,482],[530,260,492])],
    [7,plate('h',2,[31,40,482],[530,260,490])],
    [7,plate('h',2,[29,40,482],[530,260,490])],
    [7,plate('h',2,[30,40,482],[531,260,490])],
    [7,plate('h',2,[30,41,482],[530,260,490])],
  ] as const){
    const saved=inset();
    saved.artifact.readback.parts[key]=replacement;
    const result=assessRunner(saved,roles,profile);
    expect(result.backPlacement).toBe('unconfirmed');
    expect(result.status).not.toBe('candidate');
  }
  const slanted=inset();
  slanted.artifact.readback.parts[7].worldMatrixColumnMajor[10]=0;
  expect(assessRunner(slanted,roles,profile)).toMatchObject({status:'incomplete',backPlacement:'unconfirmed'});
  const missing=inset();
  missing.artifact.geometryReview!.contacts!.pairs.pop();
  expect(assessRunner(missing,roles,profile)).toMatchObject({backPlacement:'unconfirmed'});
  expect(assessRunner(missing,roles,profile).status).not.toBe('candidate');
  const obstruction=inset();
  obstruction.artifact.readback.parts.push(plate('crossbar',2,[30,80,330],[530,120,348]));
  expect(assessRunner(obstruction,roles,profile)).toMatchObject({
    status:'blocked',actual:{freeDepthMm:300,obstacleId:'crossbar'},layout:{ok:false,releaseAllowed:false}});
});

it('предлагает общие целевые границы в случае ошибки положения задника ящика без изменения замеров',()=>{
  const saved=inset();
  saved.artifact.readback.parts[3]=plate('d',2,[50,68,377],[510,210,389]);
  const check=assessRunner(saved,roles,profile);
  expect(check).toMatchObject({status:'change',actual:{rearBackZMm:389},
    layout:{ok:true,releaseAllowed:false,parts:{
      leftSide:{min:[38,60,27],max:[50,210,377]},rightSide:{min:[510,60,27],max:[522,210,377]},
      bottom:{min:[50,68,27],max:[510,78,365]},rear:{min:[50,68,365],max:[510,210,377]},
    },facade:{frontZ:7,backZ:27},workingBottomY:40,workingTopY:238,travel:320,delta:[0,0,-320]}});
  expect(check.differences).toContainEqual({field:'rearBackZMm',actualMm:389,expectedMm:377});
});

it('показывает цель по надёжным опорам, даже если фактические борта оказались вне проёма',()=>{
  const saved=inset();
  const {parts}=saved.artifact.readback;
  parts[0]=plate('a',0,[38,360,27],[50,510,377]);
  parts[1]=plate('b',0,[510,360,27],[522,510,377]);
  const check=assessRunner(saved,roles,profile);
  expect(check).toMatchObject({status:'incomplete',actual:{openingWidthMm:null,leftWallBottomYMm:360},
    layout:{ok:true,releaseAllowed:false,parts:{leftSide:{min:[38,60,27]},rightSide:{min:[510,60,27]}}}});
  expect(check.unknowns.join(' ')).toMatch(/положени.*короб/iu);
  parts.push({...structuredClone(parts[5]),id:'другая'});
  expect(assessRunner(saved,roles,profile).layout).toBeUndefined();
});

it('учитывает верхний резерв под утопленной полкой по всей глубине установки',()=>{
  const saved=sample();
  const over=plate('over',1,[30,211,45],[530,220,430]);
  saved.artifact.readback.parts.push(over);
  expect(assessRunner(saved,roles,profile)).toMatchObject({
    status:'blocked',actual:{obstacleId:'over',freeDepthMm:15},
  });
  // Верх боковины 210 мм, полный паспортный резерв — 2 мм.
  over.bounds.min[1]=212;
  expect(assessRunner(saved,roles,profile).status).toBe('candidate');
  over.bounds.min[1]=211;
  over.bounds.min[2]=400;
  expect(assessRunner(saved,roles,profile).status).toBe('candidate');
});

it('выделяет только связанные с ящиком и опорами замечания и учитывает неподтверждённое движение',()=>{
  const saved=sample();
  const report=saved.artifact.geometryReview!;
  const moving=report.motion!;
  const motion={motionId:'motion',partIds:['e','obstacle'] as [string,string],fraction:.1,volumeMm3:400};
  saved.artifact.readback.parts.push(plate('obstacle',2,[0,100,-30],[550,200,-10]));
  moving.findings.push(motion);
  report.findings.push({kind:'overlap',partIds:['f','over'],volumeMm3:6},
    {kind:'duplicate',partIds:['other','another'],volumeMm3:420});
  const result=assessRunner(saved,roles,profile);
  expect(result.status).toBe('incomplete');
  expect(result.unknowns.join(' ')).toContain('сетк');
  expect(result.review).toMatchObject({
    closed:{total:1,findings:[{partIds:['f','over'],volumeMm3:6}]},
    motion:{total:1,findings:[motion]},
  });
  const clean=sample();
  clean.artifact.geometryReview!.motion!.coverage='partial';
  expect(assessRunner(clean,roles,profile).status).toBe('incomplete');
  clean.artifact.geometryReview!.motion!.coverage='checked';
  clean.artifact.geometryReview!.motion!.motions=[];
  expect(assessRunner(clean,roles,profile).status).toBe('incomplete');
  clean.artifact.geometryReview!.coverage='partial';
  expect(assessRunner(clean,roles,profile).status).toBe('incomplete');
});

it('учитывает пространство перед торцами опор и не считает будущий ход проверенным',()=>{
  const saved=sample();
  saved.artifact.readback.parts.push(plate('strip',1,[34,80,28],[524,90,30]));
  const result=assessRunner(saved,roles,profile);
  expect(result.status).toBe('incomplete');
  expect(result.unknowns.join(' ')).toContain('strip');
  const moved=assessRunner(sample(),roles,{...profile,box:{...profile.box,travelMm:300}});
  expect(moved.status).toBe('change');
  expect(moved.notes.join(' ')).toContain('новый ход');
});
