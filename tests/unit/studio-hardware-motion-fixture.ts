import {fileURLToPath} from 'node:url';
import type {Vec3} from '../../packages/web-model/src/spec.js';
import {deliverArtifact} from '../../studio/kernel/delivery.js';
import {explicitRotation} from '../../studio/kernel/explicit-rotation.js';
import {installHardware} from '../../studio/kernel/hardware-native.js';
import type {KernelScene} from '../../studio/kernel/runtime/result.js';
import type {HardwareDefinition,HardwarePart} from '../../studio/library/hardware-catalog.js';

export function blockFaces([a,b,c]:Vec3,[x,y,z]:Vec3){
  const vertices:Vec3[]=[[a,b,c],[x,b,c],[x,y,c],[a,y,c],[a,b,z],[x,b,z],[x,y,z],[a,y,z]];
  return [[0,3,2,1],[4,5,6,7],[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7]].flatMap(([i,j,k,l])=>
    [[vertices[i],vertices[j],vertices[k]],[vertices[k],vertices[l],vertices[i]]]);
}

function samplePull():HardwareDefinition{
  const faces=blockFaces([-9,-6,0],[9,6,28]);
  const data=Buffer.alloc(141+faces.length*112);
  data.writeUInt32LE(1);
  for(let i=0;i<4;i++)data.writeDoubleLE(1,8+i*40);
  data.writeUInt32LE(faces.length,137);
  faces.forEach((face,i)=>[...face,...Array(4).fill([0,0,1])].flat()
    .forEach((value,k)=>data.writeFloatLE(value,141+i*112+k*4)));
  const edges=Buffer.alloc(60);
  edges.writeUInt32LE(1);edges.writeUInt32LE(1,4);edges.writeUInt32LE(2,8);
  [-9,-6,0,9,-6,0].forEach((v,i)=>edges.writeDoubleLE(v,12+i*8));
  const screw=(x:number):HardwarePart=>({name:'Ось',type:3001,anchor:'surface',bind:'host',targets:['host'],
    origin:[x,0,0],rotation:[0,0,0,1],record:{Name:'Винт учебный',DatumMode:1,ParamOffset:0,
      MinX:-2,MinY:-2,MinZ:-18,MaxX:2,MaxY:2,MaxZ:0,RotHoleIndex:-1,RotEdgeIndex:-1,
      Holes:[{X:0,Y:0,Z:0,DirX:0,DirY:0,DirZ:-1,Radius:2,Depth:18,DrillMode:1}]}});
  return {id:'sample-pull',maker:'Фабрика',article:'T1',title:'Пример',notes:[],fit:{thicknessMm:18},
    parts:[{type:3001,name:'Корпус',anchor:'surface',bind:'host',targets:[],origin:[0,0,0],rotation:[0,0,0,1],
      record:{Name:'Корпус',DatumMode:1,ParamOffset:0,MinX:-9,MaxX:9,MinY:-6,MaxY:6,MinZ:0,MaxZ:28,
        TriData:data.toString('base64'),Edges:edges.toString('base64'),Holes:[],
        RotHoleIndex:-1,RotEdgeIndex:1,RotTriIndex:1}},screw(-5),screw(5)]};
}

function panel(id:string,min:Vec3,max:Vec3,groupId?:string):KernelScene['panels'][number]{
  const w=max[0]-min[0],h=max[1]-min[1];
  const corner:[number,number][]=[[0,0],[w,0],[w,h],[0,h]];
  return {id,moduleId:'m',name:'Плита',materialId:'b',groupId,plane:'xy',min,max,holes:[],edges:[],
    contours:[corner.map((p,i)=>({type:'line' as const,start:p,end:corner[(i+1)%4]}))]};
}

// От оси до препятствия 83 мм, радиус створки меньше 82 мм. Радиус ручки до 91 мм.
export async function hardwareMotionSample(clear=false){
  const shift=clear?-12:0;
  const scene:KernelScene={units:'mm',name:'Поворот',materials:[{id:'b',name:'Плита',color:'#87663C'}],
    modules:[{id:'m',name:'Контроль'}],explicitGroupFrames:true,groups:[{id:'turn',name:'Ход створки',moduleId:'m',
      rotationMotion:{origin:[0,0,18],axis:[0,1,0],angleDegrees:128}}],panels:[
      panel('door',[0,0,0],[80,140,18],'turn'),panel('obstacle',[-5,62,-83+shift],[5,78,-65+shift])
    ]};
  const exporter=process.env.BAZIS_B3D_EXPORTER??fileURLToPath(new URL(
    '../../crates/b3d-export/target/release/pero-b3d-export'+(process.platform==='win32'?'.exe':''),import.meta.url));
  const artifact=await deliverArtifact(scene,exporter);
  // При экспорте отражение по X выполняется относительно середины габарита (-5 + 80) / 2.
  const {b3d}=installHardware(explicitRotation(artifact.b3d),[{definition:samplePull(),bindings:{host:'door'},
    anchors:{surface:{origin:[75-69,70,0],rotation:[0,1,0,0]}}}]);
  return {scene,artifact,b3d};
}
