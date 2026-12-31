import type {Vec3} from '../../packages/web-model/src/spec.js';
import type {HardwareDefinition,HardwarePart} from '../../studio/library/hardware-catalog.js';

type Face=[Vec3,Vec3,Vec3];
function block([x,y,z]:Vec3,[u,v,w]:Vec3):Face[]{
  const p:Vec3[]=[[x,y,z],[u,y,z],[u,v,z],[x,v,z],[x,y,w],[u,y,w],[u,v,w],[x,v,w]];
  return [[0,3,2,1],[4,5,6,7],[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7]].flatMap(([a,b,c,d]):Face[]=>
    [[p[a],p[b],p[c]],[p[c],p[d],p[a]]]);
}

function cup(x:number){
  const faces=block([x+6,-27,0],[x+13,27,1]);
  faces.push(...block([x-17,-2,0],[x+13,2,.5]));
  const rim=(i:number,z:number):Vec3=>[x+17*Math.cos(i*Math.PI/8),17*Math.sin(i*Math.PI/8),z];
  for(let i=0;i<16;i++){
    const a=rim(i,-12),b=rim(i+1,-12),c=rim(i+1,0),d=rim(i,0);
    faces.push([a,b,c],[c,d,a],[[x,0,-12],b,a],[[x,0,0],d,c]);
  }
  return faces;
}

function mesh(bind:'moving'|'fixed',faces:Face[]):HardwarePart{
  const data=Buffer.alloc(141+faces.length*112);
  data.writeUInt32LE(1);
  data.writeUInt32LE(faces.length,137);
  faces.forEach((face,i)=>[...face,...Array(4).fill([0,0,1])].flat()
    .forEach((value,k)=>data.writeFloatLE(value,141+i*112+k*4)));
  return {type:10000,name:bind==='fixed'?'Планка':'Чашка',bind,anchor:'surface',origin:[0,0,0],rotation:[0,0,0,1],
    material:'Металл',triData:data.toString('base64'),edges:Buffer.alloc(4).toString('base64')};
}

function bore(target:'host'|'facade',origin:Vec3,diameter=3,depth=3):HardwarePart{
  const door=target==='facade',r=diameter/2;
  return {type:3001,anchor:'surface',bind:door?'moving':'fixed',name:'Ось',origin,rotation:[0,0,0,1],targets:[target],
    record:{Name:'Учебный канал',DatumMode:1,ParamOffset:0,MinX:door?-r:-depth,MaxX:r,MinY:-r,MaxY:r,MinZ:door?-depth:-r,MaxZ:r,
      RotHoleIndex:-1,RotEdgeIndex:-1,Holes:[{X:0,Y:0,Z:0,DirX:door?0:-1,DirY:0,DirZ:door?-1:0,Radius:r,Depth:depth,DrillMode:2}]}};
}

// Ноль по пересечению внутренних плоскостей стойки и двери. Две учебные сетки без деталей рычажного механизма.
export function pivotDefinition(inset=false):HardwareDefinition{
  const doorEdgeXmm=inset?3:-15,cupFromEdgeMm=21.5,x=doorEdgeXmm+cupFromEdgeMm;
  return {id:inset?'pivot-inset':'pivot-overlay',maker:'Фабрика',article:inset?'T2':'T1',title:'Петля',notes:[],
    fit:{pivot:{doorThicknessMm:18,supportThicknessMm:18,doorEdgeXmm,supportFrontZmm:inset?-21:2,cupFromEdgeMm,
      axisXmm:doorEdgeXmm,axisZmm:inset?-18:0,angleDeg:inset?85:110,kinematicsProven:false,plateArticle:'P1'}},
    parts:[mesh('moving',cup(x)),mesh('fixed',block([0,-7,14],[6,7,58])),
      bore('facade',[x,0,0],35,13),bore('facade',[x+9.5,-22.5,0]),bore('facade',[x+9.5,22.5,0]),
      bore('host',[0,0,20]),bore('host',[0,0,52])]};
}
