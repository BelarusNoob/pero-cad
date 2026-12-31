import type {Vec3} from '../../packages/web-model/src/spec.js';
import type {HardwareDefinition,HardwareHole,HardwarePart,ThroughProfile} from '../../studio/library/hardware-catalog.js';

type Mode='separate'|'body';
export function throughProfile(mode:Mode='separate'):ThroughProfile{
  if(mode==='body')return {mode,diameterMm:5};
  return {mode,diameterMm:5,screw:{threadMm:4,lengthMm:22,
    variants:[20,24,25].map(lengthMm=>({id:'m4-'+lengthMm,name:'Винт М4×'+lengthMm,lengthMm}))}};
}

// Учебная ручка. У исполнения с винтами открытые гнёзда Ø4 глубиной 5 мм.
// Оси на общей линии. Под перемычкой пласти нет, хотя габарит её закрывает.
export function throughDefinition(mode:Mode='separate',count:1|2=2):HardwareDefinition{
  const centers=count===1?[0]:[-32,32],width=centers.at(-1)!+6;
  const faces:Vec3[][]=[];
  const quad=(a:Vec3,b:Vec3,c:Vec3,d:Vec3)=>faces.push([a,b,c],[c,d,a]);
  for(const x of centers){
    function ring(i:number,r:number,z:number):Vec3{
      const angle=i%16*Math.PI/8;
      return [x+r*Math.cos(angle),r*Math.sin(angle),z];
    }
    for(let i=0;i<16;i++){
      const a=ring(i,6,0),b=ring(i+1,6,0),c=ring(i+1,6,18),d=ring(i,6,18);
      const e=ring(i,2,0),f=ring(i+1,2,0),g=ring(i+1,2,5),h=ring(i,2,5);
      quad(a,b,c,d);
      faces.push([[x,0,18],d,c]);
      if(mode==='body')faces.push([[x,0,0],b,a]);
      else{
        quad(b,a,e,f);quad(f,e,h,g);
        faces.push([[x,0,5],g,h]);
      }
    }
  }
  const box:Vec3[]=[[-width,-6,18],[width,-6,18],[width,6,18],[-width,6,18],
    [-width,-6,24],[width,-6,24],[width,6,24],[-width,6,24]];
  for(const [a,b,c,d]of [[0,3,2,1],[4,5,6,7],[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7]])
    quad(box[a],box[b],box[c],box[d]);
  const mesh=Buffer.alloc(141+faces.length*112);
  mesh.writeUInt32LE(1);
  for(let i=0;i<4;i++)mesh.writeDoubleLE(1,8+i*40);
  mesh.writeUInt32LE(faces.length,137);
  faces.forEach((face,i)=>[...face,...Array(4).fill([0,0,1])].flat()
    .forEach((value,k)=>mesh.writeFloatLE(value,141+i*112+k*4)));
  const edges=Buffer.alloc(60);
  edges.writeUInt32LE(1);edges.writeUInt32LE(1,4);edges.writeUInt32LE(2,8);
  [...box[4],...box[5]].forEach((v,i)=>edges.writeDoubleLE(v,12+i*8));
  const bore=(X:number):HardwareHole=>({X,Y:0,Z:0,DirX:0,DirY:0,DirZ:-1,Radius:2.5,Depth:18,DrillMode:1});
  const Holes=mode==='body'?centers.map(bore):[];
  const physical:HardwarePart={type:3001,anchor:'surface',bind:'host',targets:Holes.map(()=>'host'),
    name:'Корпус',origin:[0,0,0],rotation:[0,0,0,1],
    record:{Name:'Корпус',DatumMode:1,ParamOffset:0,MinX:-width,MinY:-6,MinZ:Holes.length?-18:0,
      MaxX:width,MaxY:6,MaxZ:24,Holes,TriData:mesh.toString('base64'),Edges:edges.toString('base64'),
      RotTriIndex:1,RotHoleIndex:Holes.length||-1,RotEdgeIndex:1}};
  const screw=(x:number):HardwarePart=>({type:3001,anchor:'surface',bind:'host',targets:['host'],
    name:'Винт М4×22',origin:[x,0,0],rotation:[0,0,0,1],
    record:{Name:'Винт М4×22',DatumMode:1,ParamType:5,ParamOffset:16,MinX:-2.5,MinY:-2.5,MinZ:-18,
      MaxX:2.5,MaxY:2.5,MaxZ:0,Holes:[bore(0)],RotHoleIndex:-1,RotEdgeIndex:-1}});
  return {id:'sample-'+mode+'-'+count,maker:'Фабрика',article:'Т'+count,title:'Учебный образец',notes:[],
    fit:{thicknessMm:18},parts:[physical,...(mode==='separate'?centers.map(screw):[])]};
}
