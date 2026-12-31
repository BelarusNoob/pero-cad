import {expect,it} from 'vitest';
import {exportB3dBytesForTest,hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {throughEntries} from '../../studio/agent/through-entries.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {boringSummary} from '../../studio/kernel/boring-summary.js';
import {installHardware} from '../../studio/kernel/hardware-native.js';
import {panelSheet} from '../../studio/kernel/panel-sheet.js';
import {jointScene} from './studio-joint-native-fixture.js';
import {runner,setup,turn} from './studio-mount-fixture.js';

const test=it.skipIf(!hasB3dExporter);
function source(name='Узел\rАртикул 123'){
  const scene=jointScene();
  scene.panels[1].contours=[
    [{type:'line',start:[0,0],end:[200,0]},{type:'line',start:[200,0],end:[200,300]},
      {type:'line',start:[200,300],end:[0,300]},{type:'line',start:[0,300],end:[0,0]}],
    [{type:'circle',center:[80,160],radius:4}],
  ];
  return installHardware(exportB3dBytesForTest(scene),[{
    definition:{id:'sample',maker:'Фабрика',article:'123',title:'Пример',notes:[],fit:{thicknessMm:18},
      parts:[{type:3001,anchor:'surface',bind:'host',targets:['host','host','host'],name:'Крепление',
        origin:[0,0,0],rotation:[0,0,0,1],record:{Name:name,DatumMode:1,ParamOffset:0,
          MinX:-5,MinY:190,MinZ:0,MaxX:405,MaxY:220,MaxZ:300,RotHoleIndex:-1,RotEdgeIndex:-1,Holes:[
            {X:110,Y:218,Z:45,DirX:0,DirY:-1,DirZ:0,Radius:2.5,Depth:18,DrillMode:1},
            {X:210,Y:218,Z:85,DirX:0,DirY:-1,DirZ:0,Radius:2,Depth:7,DrillMode:2},
            {X:0,Y:209,Z:125,DirX:1,DirY:0,DirZ:0,Radius:3,Depth:400,DrillMode:1},
          ]}}]},
    bindings:{host:'cover'},anchors:{surface:{origin:[0,0,0],rotation:[0,0,0,1]}},
  }]).b3d;
}

function read(bytes:Buffer){
  const audit=auditBoring(bytes);
  const summary=boringSummary(audit,audit.holes.length);
  const {panels}=panelSheet(bytes,audit);
  return {bytes,audit,summary,panels};
}

test('отличает каталожные сквозные от выборок контура и глухой оси, сохраняет номера входа в пласть и торец',()=>{
  const {bytes,audit,summary,panels}=read(source());
  expect(summary).toMatchObject({coverage:'checked',through:2,matched:3});
  const first=audit.holes[0];
  const base={sourceId:'cover',panelId:first.panelId,panel:'Деталь',ownerId:first.ownerId,owner:'Узел Артикул 123',edgeBand:false};
  const entries=throughEntries(bytes,audit,summary,panels);
  expect(entries).toEqual([
    {...base,holeIndex:0,side:'face',diameterMm:5,entryMm:[110,218,45]},
    {...base,holeIndex:2,side:'edge',diameterMm:6,entryMm:[0,209,125]},
  ]);
  entries![0].entryMm[0]=0;
  expect(first.entry[0]).toBeCloseTo(110,6);
});

test('не объединяет два экземпляра одного артикула и сверяет мировые входы на подвижном фасаде',async()=>{
  const {prior,library,snapshot}=await setup();
  const {bytes,audit,summary,panels}=read(prior.b3d);
  const entries=throughEntries(bytes,audit,summary,panels);
  expect(entries).toHaveLength(3);
  expect(entries).toContainEqual(expect.objectContaining({owner:'Винт 5х36',sourceId:'l',diameterMm:6,holeIndex:0}));
  const pulls=entries!.filter(x=>x.sourceId==='face');
  expect(pulls).toHaveLength(2);
  expect(new Set(pulls.map(x=>x.ownerId)).size).toBe(2);
  expect(pulls.every(x=>x.owner==='Кнопка one'&&x.side==='face'&&x.diameterMm===4&&x.holeIndex===0)).toBe(true);
  expect(Math.abs(pulls[0].entryMm[0]-pulls[1].entryMm[0])).toBe(144);
  const only=turn(snapshot,library);
  await only.run('assess_runner','rail',runner);
  const blind=read(only.file!.b3d);
  expect(throughEntries(blind.bytes,blind.audit,blind.summary,blind.panels)).toEqual([]);
});

test('не выдаёт позиции при противоречии в учёте, идентификаторах, геометрии или повреждении B3D',()=>{
  const {bytes,audit,summary,panels}=read(source());
  expect(throughEntries(bytes,audit,summary,panels)).toHaveLength(2);
  for(const wrong of [{...summary,through:1},{...summary,face:0},{...summary,coverage:'partial' as const}]){
    expect(throughEntries(bytes,audit,wrong,panels)).toBeUndefined();
  }
  expect(throughEntries(bytes,{...audit,coverage:'partial'},summary,panels)).toBeUndefined();
  expect(throughEntries(Buffer.from('bad'),audit,summary,panels)).toBeUndefined();
  expect(throughEntries(bytes,audit,summary,[panels[0],panels[0]])).toBeUndefined();
  expect(throughEntries(bytes,audit,summary,panels.map(p=>({...p,sourceId:'чужая'})))).toBeUndefined();
  const first=audit.holes[0];
  for(const patch of [{ownerId:first.ownerId+300},{fastId:first.fastId+180},{sourceId:'foreign'},
    {panelId:9999},{diameterMm:6},{entry:[12,99,115]},{direction:[1,0,0]},{holeIndex:9}]){
    const changed=structuredClone(audit);
    Object.assign(changed.holes[0],patch);
    expect(throughEntries(bytes,changed,summary,panels)).toBeUndefined();
  }
});

test('убирает служебные символы из внешнего названия, сохраняет артикул и ограничивает длину',()=>{
  const {bytes,audit,summary,panels}=read(source('Пример\t'+'аб'.repeat(130)+'\r\u202e T-15'));
  const [entry]=throughEntries(bytes,audit,summary,panels)??[];
  expect(entry?.owner).toMatch(/^Пример .*T-15$/u);
  expect(entry.owner).not.toMatch(/[\p{C}\p{Zl}\p{Zp}]/u);
  expect(entry.owner.length).toBeLessThanOrEqual(120);
});
