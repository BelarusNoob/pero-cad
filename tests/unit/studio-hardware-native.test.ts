import {expect,it} from 'vitest';
import {exportB3dBytesForTest,hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {jointScene} from './studio-joint-native-fixture.js';
import type {HardwareDefinition} from '../../studio/library/hardware-catalog.js';
import {installHardware} from '../../studio/kernel/hardware-native.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {nativeChild,nativeProperties,nativeValue,readNativePreviewModel} from '../../packages/web-model/src/native-artifact.js';

const test=it.skipIf(!hasB3dExporter);
const demo=(offsets:number[]):HardwareDefinition=>({
  id:'example',maker:'Фабрика',article:'Учебный 7',title:'Пример',notes:['Проверка'],fit:{thicknessMm:18},
  parts:[{bind:'host',anchor:'surface',name:'Узел',origin:[0,0,0],rotation:[0,0,0,1],type:3001,
    targets:offsets.map(()=>'host'),record:{Name:'Крепление',DatumMode:1,ParamOffset:0,
      MinX:-10,MinY:-18,MinZ:-8,MaxX:120,MaxY:15,MaxZ:8,RotEdgeIndex:-1,RotHoleIndex:-1,
      Holes:offsets.map(X=>({X,Y:0,Z:0,DirX:0,DirY:-1,DirZ:0,Radius:2,Depth:18,DrillMode:1}))}}],
});
const position=(x:number,offsets=[0,32])=>({definition:demo(offsets),bindings:{host:'cover'},
  anchors:{surface:{origin:[x,218,120] as [number,number,number],rotation:[0,0,0,1] as [number,number,number,number]}}});

test('выдаёт повторяющийся компонент без дублирования паспорта, отличает владельцев от их каналов',()=>{
  const base=exportB3dBytesForTest(jointScene()),original=Buffer.from(base);
  const a=installHardware(base,[position(75),position(192),position(288,[0])]);
  expect(a).toMatchObject({owners:3,axes:5,meshes:0});
  expect(base).toEqual(original);
  const parsed=readNativePreviewModel(a.b3d);
  expect(parsed.furnitureList!.children).toHaveLength(2);
  const nodes=nativeChild(parsed.model.children[0],'Objs')!.children;
  const drawer=nodes.find(n=>nativeProperties(n).get('PERO_GROUP_ID')==='tray')!;
  const groups=nativeChild(drawer,'Objs')!.children.filter(n=>nativeProperties(n).has('PERO_MOUNT_ID'));
  expect(groups).toHaveLength(3);
  const ids=groups.map(g=>nativeValue(nativeChild(g,'Objs')!.children[0],'FastID'));
  expect(ids[0]).toBe(ids[1]);expect(ids[0]).not.toBe(ids[2]);
  const check=auditBoring(a.b3d);
  expect(check.matched).toBe(5);
  expect(check.holes.map(h=>Math.round(h.entry[0])).sort((a,b)=>a-b)).toEqual([75,107,192,224,288]);
});

test('не возвращает частичный результат при неверной привязке, пропавшем основании или пересечении каналов',()=>{
  const base=exportB3dBytesForTest(jointScene());
  for(const entry of [position(399),position(75),{...position(200),bindings:{host:'other'}},
    {...position(200),anchors:{}}]){
    expect(()=>installHardware(base,[position(75),entry])).toThrow();
  }
});

test('один и тот же элемент крепится в разных ориентациях по координатам установочной базы',()=>{
  const base=exportB3dBytesForTest(jointScene({move:'neither'}));
  const p=position(222,[0,56,112]);
  p.anchors.surface.rotation=[0,-Math.SQRT1_2,0,Math.SQRT1_2];
  const a=installHardware(base,[p]);
  expect(auditBoring(a.b3d).holes.map(h=>Math.round(h.entry[2]))).toEqual([120,176,232]);
});
