import {expect,it} from 'vitest';
import {exportB3dBytesForTest,hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {jointScene} from './studio-joint-native-fixture.js';
import {bodyPlacement} from './studio-hardware-body-fixture.js';
import type {HardwareDefinition} from '../../studio/library/hardware-catalog.js';
import {installHardware} from '../../studio/kernel/hardware-native.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {nativeChild,nativeProperties,nativeValue,readNativePreviewModel} from '../../packages/web-model/src/native-artifact.js';
import {encodeTree,readTree} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';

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

test('записывает каталожное тело без Holes и отдельные экземпляры винтов со своими осями',()=>{
  const base=exportB3dBytesForTest(jointScene());
  const first=bodyPlacement(80),second=bodyPlacement(200);
  const body=first.definition.parts[0];
  if(body.type!==3001)throw Error();
  const mounted=installHardware(base,[first,second]);
  expect(mounted).toMatchObject({meshes:2,owners:4,axes:4});
  const {model,furnitureList}=readNativePreviewModel(mounted.b3d);
  expect(furnitureList!.children).toHaveLength(2);
  const [shell,screw]=furnitureList!.children;
  expect(nativeValue(shell,'Name')).toBe(body.record.Name);
  expect(nativeValue(shell,'TriData')).toEqual(Buffer.from(body.record.TriData!,'base64'));
  expect(nativeValue(shell,'Edges')).toEqual(Buffer.from(body.record.Edges!,'base64'));
  expect(nativeChild(shell,'Holes')).toBeUndefined();
  expect(nativeChild(shell,'RotHoleIndex')).toBeUndefined();
  expect(nativeChild(screw,'Holes')!.children).toHaveLength(1);
  const tray=nativeChild(model.children[0],'Objs')!.children.find(n=>nativeProperties(n).get('PERO_GROUP_ID')==='tray')!;
  const branches=nativeChild(tray,'Objs')!.children.filter(n=>nativeProperties(n).has('PERO_MOUNT_ID'));
  expect(branches).toHaveLength(2);
  const owners:number[]=[],all:number[]=[];
  for(const [i,branch] of branches.entries()){
    const parts=nativeChild(branch,'Objs')!.children;
    const ids=parts.map(n=>Number(nativeValue(n,'ID')));
    const references=parts.map(n=>nativeValue(n,'FastID'));
    expect(references).toEqual([nativeValue(shell,'FastID'),nativeValue(screw,'FastID'),nativeValue(screw,'FastID')]);
    expect(mounted.installations[i][0].meshIds).toEqual([ids[0]]);
    expect(JSON.parse(nativeProperties(branch).get('PERO_MOUNT_SPEC')!).parts).toEqual([
      [ids[0],3001,references[0],0,1],[ids[1],3001,references[1],1,0],[ids[2],3001,references[2],1,0],
    ]);
    all.push(...ids);owners.push(ids[1],ids[2]);
  }
  expect(new Set(all).size).toBe(6);
  expect([...mounted.expected.keys()]).toEqual(owners);
  const audit=auditBoring(mounted.b3d);
  expect(audit.holes.map(h=>h.ownerId)).toEqual(owners);
  expect(audit.holes.map(h=>Math.round(h.entry[0]))).toEqual([72,88,192,208]);
});

test('при повторной записи тела удаляет только служебные копии конечной точки ребра',()=>{
  const placement=bodyPlacement();
  const [body]=placement.definition.parts;
  if(body.type!==3001)throw Error();
  placement.definition.parts=[body];
  const original=Buffer.from(body.record.Edges!,'base64');
  const point=Buffer.alloc(32);
  point.writeUInt32LE(1,4);
  original.subarray(-24).copy(point,8);
  const saved=Buffer.concat([original,...Array(4).fill(point)]);
  saved.writeUInt32LE(6);
  body.record.Edges=saved.toString('base64');
  const result=installHardware(exportB3dBytesForTest(jointScene()),[placement]);
  expect(result).toMatchObject({meshes:1,owners:0,axes:0});
  const row=readNativePreviewModel(result.b3d).furnitureList!.children[0];
  expect(nativeValue(row,'Edges')).toEqual(original);
  expect(nativeValue(row,'RotEdgeIndex')).toBe(1);
});

test('не выпускает пустую запись без винтов при прямой передаче монтажной схемы',()=>{
  const base=exportB3dBytesForTest(jointScene());
  for(const patch of [{RotHoleIndex:1},{TriData:undefined,Edges:undefined},{Edges:'AQAAAA=='},{TriData:'////'}]){
    const placement=bodyPlacement();
    const [body]=placement.definition.parts;
    if(body.type!==3001)throw Error();
    placement.definition.parts=[body];
    Object.assign(body.record,patch);
    expect(()=>installHardware(base,[placement])).toThrow();
  }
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

// Единственный треугольник и две разные установки общей каталожной записи.
function coloredPart(x:number){
  const mount=position(x,[0]);
  const tri=Buffer.alloc(253);
  tri.writeUInt32LE(1);
  tri.writeUInt32LE(1,137);
  [0,0,0,3,0,0,0,3,1,...Array(4).fill([0,0,1]).flat()].forEach((value,i)=>tri.writeFloatLE(value,141+4*i));
  const owner=mount.definition.parts[0];
  if(owner.type!==3001)throw Error('Для проверки нужен владелец сверления.');
  const triData=tri.toString('base64'),edges=Buffer.alloc(4).toString('base64');
  Object.assign(owner.record,{TriData:triData,Edges:edges,RotHoleIndex:1,RotTriIndex:1,RotEdgeIndex:0});
  const profile={type:10000,material:'Металл',bind:'host',anchor:'surface',name:'Профиль',
    origin:[10,0,0],rotation:[0,0,0,1],triData,edges} satisfies HardwareDefinition['parts'][number];
  mount.definition.parts.push(profile,{...profile,travelMm:80});
  return mount;
}

test('записывает отделку на UID сетки в своей ветви при общем FastID и сохраняет остальные байты B3D',()=>{
  const base=exportB3dBytesForTest(jointScene());
  const first=coloredPart(80),second=coloredPart(200);
  const old=installHardware(base,[first,second]);
  const black={name:'Чёрный матовый',color:'#121212',quality:'specified'} as const;
  const brass={name:'Латунь',color:'#BBA670',quality:'estimated'} as const;
  Object.assign(first.definition.parts[0],{appearance:black});
  Object.assign(first.definition.parts[1],{appearance:brass});
  Object.assign(second.definition.parts[0],{appearance:brass});
  Object.assign(second.definition.parts[2],{appearance:black});
  const changed=installHardware(base,[first,second]);
  expect(changed.installations).toEqual(old.installations);
  expect(auditBoring(changed.b3d)).toEqual(auditBoring(old.b3d));
  const tree=readTree(changed.b3d);
  const catalog=nativeChild(tree.document,'FurnList')!;
  expect(catalog.children).toHaveLength(1);
  const root=nativeChild(tree.document,'Model')!.children[0];
  const moving=nativeChild(root,'Objs')!.children.find(q=>nativeProperties(q).get('PERO_GROUP_ID')==='tray')!;
  const branches=nativeChild(moving,'Objs')!.children.filter(n=>nativeProperties(n).has('PERO_MOUNT_ID'));
  expect(branches).toHaveLength(4);
  const leaves=branches.map(b=>nativeChild(b,'Objs')!.children);
  const uid=(branch:number,part:number)=>nativeValue(leaves[branch][part],'ID');
  const fastId=nativeValue(catalog.children[0],'FastID');
  for(const i of [0,2]){
    expect(nativeValue(leaves[i][0],'FastID')).toBe(fastId);
    expect(uid(i,0)).not.toBe(fastId);
  }
  const expected=[
    [[uid(0,0),black.name,black.color,black.quality],[uid(0,1),brass.name,brass.color,brass.quality]],
    [],[[uid(2,0),brass.name,brass.color,brass.quality]],[[uid(3,0),black.name,black.color,black.quality]],
  ];
  for(const [index,b] of branches.entries()){
    const properties=nativeProperties(b);
    const items=expected[index];
    expect([...properties.keys()]).toEqual(['PERO_MOUNT_ID','PERO_MOUNT_MAKER','PERO_MOUNT_ARTICLE','PERO_MOUNT_SPEC',
      ...(items.length?['PERO_MOUNT_APPEARANCE']:[])]);
    if(items.length){
      expect(properties.get('PERO_MOUNT_APPEARANCE')).toBe(JSON.stringify({v:1,items}));
      const field=nativeChild(nativeChild(b,'Params'),'User')!.children.pop()!;
      expect(tree.tags.get(nativeChild(field,'Value')!)).toBe(6);
    }
  }
  // Снимаем только три дополнительные строки. Включая каталог, номера,
  // движения и все бинарные свойства, снова должен получиться прежний файл.
  expect(encodeTree(tree).equals(old.b3d)).toBe(true);
});

test('отвергает цвет без объёмной детали и повреждённые описания отделки до выдачи B3D',()=>{
  const base=exportB3dBytesForTest(jointScene()),copy=Buffer.from(base);
  const ok={name:'Покрытие',color:'#A0B1C2',quality:'estimated'};
  const bare=position(75);
  Object.assign(bare.definition.parts[0],{appearance:ok});
  expect(()=>installHardware(base,[bare])).toThrow();
  for(const invalid of [{name:''},{name:' Синий'},{name:'Синий '},{name:'А\rБ'},{name:'А'.repeat(101)},
    {color:'#a0b1c2'},{color:'123456'},{quality:'invalid'}]){
    const mount=coloredPart(75);
    Object.assign(mount.definition.parts[1],{appearance:{...ok,...invalid}});
    expect(()=>installHardware(base,[mount])).toThrow();
  }
  expect(base.equals(copy)).toBe(true);
});
