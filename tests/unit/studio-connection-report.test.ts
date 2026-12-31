import {expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {auditBoring,type BoringAudit,type BoringHole} from '../../studio/kernel/boring-audit.js';
import {connectionReport,type ConnectionReport} from '../../studio/kernel/connection-report.js';
import {setup} from './studio-mount-fixture.js';

const names=['side','base','shelf','wall','bottom','rear','face','other','door','tower'];
type Snapshot=Parameters<typeof connectionReport>[1];
function sample():Snapshot{
  const groups:Snapshot['result']['scene']['groups']=[
    {moduleId:'box',name:'Ящик',id:'first',linearMotion:{origin:[0,0,0],delta:[0,0,-300]}},
    {moduleId:'box',name:'Ящик',id:'second',linearMotion:{origin:[0,0,0],delta:[0,0,-300]}},
    {moduleId:'box',name:'Дверца',id:'hinge',rotationMotion:{origin:[0,0,0],axis:[0,1,0],angleDegrees:80}},
  ];
  const panels=names.map((id,i)=>({id,name:'Деталь',moduleId:id==='tower'?'cupboard':'box',
    groupId:i<3||i===9?undefined:i<7?'first':i===7?'second':'hinge'}));
  const modules=[{id:'box',name:'Корпус'},{id:'cupboard',name:'Корпус'}];
  const solids=[{id:'knob',name:'Тело',moduleId:'box',groupId:'hinge',geometry:{kind:'turned' as const}}];
  const native=panels.map(({id,name},i)=>({id:'b3d-'+(100+i),name,sourcePartId:id})).reverse();
  const readback:Snapshot['artifact']['readback']={verified:true,complete:true,
    parts:[...panels.map(({id})=>({id,type:4002})),{id:'knob',type:2001}],
    slides:[{id:'first',movingIds:['rear','bottom','wall','face']},{id:'second',movingIds:['other']}],
    rotations:[{id:'hinge',movingIds:['door','knob']}]};
  return {result:{scene:{modules,groups,panels,solids}},artifact:{scene:{panels:native},readback}};
}

function owner(ownerId:number,...ids:string[]):BoringHole[]{
  return ids.map((sourceId,holeIndex)=>({ownerId,fastId:42,holeIndex,status:'matched',
    entry:[holeIndex,0,0],direction:[0,0,1],diameterMm:3,depthMm:10,drillMode:2,
    panelId:100+names.indexOf(sourceId),sourceId,face:'N-',side:'face',segment:null,effectiveDepthMm:10,
    through:false,edgeBand:false,sideStockMm:2,farStockMm:8}));
}
function audit(...groups:BoringHole[][]):BoringAudit{
  const holes=groups.flat();
  return {coverage:'checked',owners:groups.length,panels:names.length,matched:holes.length,through:0,banded:0,notes:[],holes};
}
function parts(report:ConnectionReport,id:string|null,moduleId='box'){
  return report.groups.find(g=>g.groupId===id&&g.moduleId===moduleId)?.components.map(list=>list.map(p=>p.sourceId));
}

it('связывает плиты по владельцу осей и оставляет отдельно фасад со сверлениями только под ручку',()=>{
  const data=audit(owner(1,'wall','bottom','bottom'),owner(2,'rear','bottom'),owner(3,'face','face'),owner(4,'side','base'));
  const snapshot=sample(),saved=structuredClone(data);
  const report=connectionReport(data,snapshot,9);
  expect(report).toMatchObject({coverage:'checked',panels:10,linkedOwners:3,crossGroupOwners:0,unknownHoles:0});
  expect(parts(report,'first')).toEqual([['wall','bottom','rear'],['face']]);
  expect(parts(report,null)).toEqual([['side','base'],['shelf']]);
  expect(report.groups.find(g=>g.groupId==='first')?.components.flat()).toContainEqual({sourceId:'face',name:'Деталь',holes:2});
  expect(data).toEqual(saved);
  expect(connectionReport({...data,holes:[...data.holes].reverse()},snapshot,9)).toEqual(report);
});

it('различает два выдвижения, поворот и модули с совпадающими именами, не учитывает точёное тело как плиту',()=>{
  const data=audit(owner(1,'side','wall','other'),owner(2,'door','side'),owner(3,'tower','shelf'));
  const report=connectionReport(data,sample(),7);
  expect(report).toMatchObject({panels:10,linkedOwners:0,crossGroupOwners:3});
  expect(report.groups).toHaveLength(5);
  expect(parts(report,'second')).toEqual([['other']]);
  expect(parts(report,'hinge')).toEqual([['door']]);
  expect(parts(report,null,'cupboard')).toEqual([['tower']]);
  expect(parts(report,null)).toEqual([['side'],['base'],['shelf']]);
  expect(report.groups.filter(g=>g.kind==='slide')).toHaveLength(2);
  expect(report.groups.find(g=>g.groupId==='hinge')?.kind).toBe('rotation');
  expect(JSON.stringify(report)).not.toMatch(/knob|ошибка сборки|механизм установлен|направляющие установлены/u);
});

it('сохраняет подтверждённые каналы одного владельца при неполной проверке, не угадывает цель неизвестной оси',()=>{
  const data=audit(owner(1,'side','base','shelf'),owner(2,'face','wall'));
  data.holes[2]={...data.holes[2],status:'ambiguous',panelId:null,sourceId:null,face:null,side:null,segment:null,
    effectiveDepthMm:null,through:null,edgeBand:null,sideStockMm:null,farStockMm:null};
  data.coverage='partial';
  data.matched--;
  const report=connectionReport(data,sample(),5);
  expect(report).toMatchObject({coverage:'partial',unknownHoles:1,linkedOwners:2});
  expect(parts(report,null)).toEqual([['side','base'],['shelf']]);
  expect(report.notes.length).toBeGreaterThan(0);
  const noId=audit(owner(8,'face','bottom'));
  noId.holes[1].sourceId=null;
  expect(connectionReport(noId,sample(),2)).toMatchObject({coverage:'partial',unknownHoles:1,linkedOwners:0});
});

it('не принимает чужой UID, повтор номера оси, подмену FastID и расходящийся состав плиты или движения',()=>{
  const data=audit(owner(1,'side','base'));
  const invalid=(a:BoringAudit,s:Snapshot,expected=2)=>{
    const report=connectionReport(a,s,expected);
    expect(report).toMatchObject({coverage:'unavailable',groups:[]});
    expect(report.notes.length).toBeGreaterThan(0);
  };
  invalid(data,sample(),3);
  invalid({...data,panels:9},sample());
  invalid({...data,matched:0},sample());
  for(const changes of [{panelId:102},{sourceId:'missing'},{holeIndex:0},{fastId:43}]){
    const changed=structuredClone(data);
    Object.assign(changed.holes[1],changes);
    invalid(changed,sample());
  }
  const motion=sample();
  motion.artifact.readback.slides[1].movingIds.push('face');
  invalid(data,motion);
  const wrongKind=sample();
  wrongKind.artifact.readback.rotations[0].id='second';
  invalid(data,wrongKind);
  const missing=sample();
  missing.artifact.scene.panels.pop();
  invalid(data,missing);
  const wrong=sample();
  wrong.result.scene.panels[3].moduleId='cupboard';
  invalid(data,wrong);
});

it('без проверяемых владельцев или без подтверждения чтения не объявляет граф проверенным',()=>{
  const empty=audit();
  empty.coverage='unavailable';
  expect(connectionReport(empty,sample(),0).coverage).not.toBe('checked');
  const snapshot=sample();
  snapshot.artifact.readback.complete=false;
  expect(connectionReport(audit(owner(5,'wall','rear')),snapshot,2).coverage).not.toBe('checked');
});

it.skipIf(!hasB3dExporter)('сверяет реальные адреса присадки сборки без повторного чтения файла в графе',async()=>{
  const {snapshot,prior}=await setup();
  const data=auditBoring(prior.b3d);
  const report=connectionReport(data,snapshot,data.holes.length);
  expect(report.coverage).toBe('checked');
  const group=report.groups.find(g=>g.kind==='slide')!;
  expect(group.components).toContainEqual([{sourceId:'face',name:'Панель face',holes:2}]);
  expect(parts(report,null,'m')).toContainEqual(['l','base']);
});
