import {exportB3dBytesForTest} from '../../packages/web-model/tests/b3d-test-helper.js';
import {encodeTree,readTree} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {nativeChild,nativeProperties,nativeValue,type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import type {HardwareDefinition,HardwarePart} from '../../studio/library/hardware-catalog.js';
import {installHardware,type HardwarePlacement} from '../../studio/kernel/hardware-native.js';
import {jointScene} from './studio-joint-native-fixture.js';

// Учебный тетраэдр. Первая грань нулевой площади не должна мешать чтению остальных.
export function bodyDefinition():HardwareDefinition{
  const a=[-30,-12,0],b=[30,-12,0],c=[0,18,0],d=[0,0,9];
  const faces=[[a,a,b],[a,c,b],[a,b,d],[b,c,d],[c,a,d]];
  const mesh=Buffer.alloc(141+faces.length*112);
  mesh.writeUInt32LE(1);
  for(let i=0;i<4;i++)mesh.writeDoubleLE(1,8+i*40);
  mesh.writeUInt32LE(faces.length,137);
  faces.forEach((face,i)=>[...face,...Array(4).fill([0,0,1])].flat()
    .forEach((value,k)=>mesh.writeFloatLE(value,141+i*112+k*4)));
  const edges=Buffer.alloc(60);
  edges.writeUInt32LE(1);edges.writeUInt32LE(1,4);edges.writeUInt32LE(2,8);
  [...a,...b].forEach((value,i)=>edges.writeDoubleLE(value,12+i*8));
  const screw=(x:number):HardwarePart=>({
    type:3001,anchor:'surface',bind:'host',targets:['host'],name:'Ось',origin:[x,0,0],rotation:[0,0,0,1],
    record:{Name:'Винт учебный',DatumMode:1,ParamOffset:0,MinX:-2,MinY:-2,MinZ:-18,MaxX:2,MaxY:2,MaxZ:0,
      RotHoleIndex:-1,RotEdgeIndex:-1,Holes:[{X:0,Y:0,Z:0,DirX:0,DirY:0,DirZ:-1,Radius:2,Depth:18,DrillMode:1}]}});
  return {id:'sample-pull',maker:'Фабрика',article:'T1',title:'Пример',notes:[],fit:{thicknessMm:18},
    parts:[{type:3001,anchor:'surface',bind:'host',targets:[],name:'Корпус',origin:[0,0,0],rotation:[0,0,0,1],
      record:{Name:'Корпус\rУчебный',DatumMode:1,ParamOffset:0,MinX:-30,MinY:-12,MinZ:0,MaxX:30,MaxY:18,MaxZ:9,
        Holes:[],TriData:mesh.toString('base64'),Edges:edges.toString('base64'),RotTriIndex:1,RotHoleIndex:-1,RotEdgeIndex:1}},
      screw(-8),screw(8)]};
}

export function bodyPlacement(x=80):HardwarePlacement{
  return {definition:bodyDefinition(),bindings:{host:'cover'},
    anchors:{surface:{origin:[x,218,120],rotation:[-Math.SQRT1_2,0,0,Math.SQRT1_2]}}};
}

// Независимый образец для тестов чтения. Переносим только сетку в FurnList,
// сохраняя монтаж двух винтов и движение родительской группы.
export function bodySample():Buffer{
  const placement=bodyPlacement();
  const body=placement.definition.parts[0];
  if(body.type!==3001)throw Error();
  const r=body.record;
  placement.definition.parts[0]={type:10000,name:body.name,material:'Металл',anchor:body.anchor,bind:body.bind,
    origin:body.origin,rotation:body.rotation,triData:r.TriData!,edges:r.Edges!};
  const source=installHardware(exportB3dBytesForTest(jointScene()),[placement]);
  const tree=readTree(source.b3d);
  function node(name:string,tag:number,value?:NativeNode['value'],children:NativeNode[]=[]){
    const n={name,value,children};
    tree.tags.set(n,tag);
    return n;
  }
  const root=nativeChild(tree.document,'Model')!.children[0];
  const tray=nativeChild(root,'Objs')!.children.find(n=>nativeProperties(n).get('PERO_GROUP_ID')==='tray')!;
  const branch=nativeChild(tray,'Objs')!.children.find(n=>nativeProperties(n).has('PERO_MOUNT_ID'))!;
  const part=nativeChild(branch,'Objs')!.children[0];
  const key=901;
  const list=nativeChild(tree.document,'FurnList')!;
  list.children.push(node('F'+key,0,undefined,[
    node('Name',6,r.Name),node('FastID',4,key),node('DatumMode',3,r.DatumMode),node('ParamOffset',5,r.ParamOffset),
    ...(['MinX','MinY','MinZ','MaxX','MaxY','MaxZ'] as const).map(k=>node(k,5,r[k])),
    nativeChild(part,'TriData')!,nativeChild(part,'Edges')!,node('RotTriIndex',3,r.RotTriIndex),node('RotEdgeIndex',3,r.RotEdgeIndex),
  ]));
  nativeChild(part,'Type')!.value=3001;
  nativeChild(part,'Name')!.value=r.Name;
  part.children.splice(5,3,node('FastID',4,key),node('SalonType',3,0));
  const row=nativeChild(nativeChild(branch,'Params'),'User')!.children.find(q=>nativeValue(q,'Name')==='PERO_MOUNT_SPEC')!;
  const field=nativeChild(row,'Value')!;
  const spec=JSON.parse(String(field.value));
  spec.parts[0]=[nativeValue(part,'ID'),3001,key,0,1];
  field.value=JSON.stringify(spec);
  return encodeTree(tree);
}
