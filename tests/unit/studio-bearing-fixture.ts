import type {Vec3} from '../../packages/web-model/src/spec.js';
import type {BearingProfile,HardwareDefinition} from '../../studio/library/hardware-catalog.js';

export function bearingProfile(profile:Partial<BearingProfile>={}):BearingProfile{
  return {startMm:1,endMm:9,heightMm:2.5,shoulderMm:1,...profile};
}

// Все размеры учебного образца в локальном кадре установки. Ось Z выходит из
// пласти, ось Y идёт вверх. Образующие точные, вершины огранки ниже касательной.
export function bearingDefinition(profile:Partial<BearingProfile>={}):HardwareDefinition{
  const {startMm:start,endMm:end,heightMm:height,shoulderMm:shoulder}=bearingProfile(profile);
  const lip=Math.max(2.5,height)+1;
  const triangles:Vec3[][]=[],lines:[Vec3,Vec3][]=[];
  function barrel(radius:number,lo:number,hi:number){
    if(hi<=lo)return;
    const ring=(i:number,z:number):Vec3=>[radius*Math.cos((i+.5)*Math.PI/8),radius*Math.sin((i+.5)*Math.PI/8),z];
    for(let i=0;i<16;i++){
      const a=ring(i,lo),b=ring((i+1)%16,lo),c=ring((i+1)%16,hi),d=ring(i,hi);
      triangles.push([a,b,c],[c,d,a],[[0,0,lo],b,a],[[0,0,hi],d,c]);
    }
    for(const y of [radius,-radius])lines.push([[0,y,lo],[0,y,hi]]);
  }
  barrel(2.5,-8,0);
  barrel(lip,0,shoulder);
  barrel(height/2,shoulder,start);
  barrel(height,start,end);
  const tri=Buffer.alloc(141+triangles.length*112);
  tri.writeUInt32LE(1);
  for(let i=0;i<4;i++)tri.writeDoubleLE(1,8+i*40);
  tri.writeUInt32LE(triangles.length,137);
  triangles.forEach((face,i)=>[...face,...Array(4).fill([0,0,1])].flat()
    .forEach((value,k)=>tri.writeFloatLE(value,141+i*112+k*4)));
  const edges=Buffer.alloc(4+lines.length*56);
  edges.writeUInt32LE(lines.length);
  lines.forEach((line,i)=>{
    const at=4+i*56;
    edges.writeUInt32LE(1,at);edges.writeUInt32LE(2,at+4);
    line.flat().forEach((value,k)=>edges.writeDoubleLE(value,at+8+k*8));
  });
  return {id:'sample-bearing',maker:'Фабрика',article:'Т1',title:'Учебный штифт',notes:[],fit:{thicknessMm:18},
    parts:[{name:'Держатель',type:3001,anchor:'surface',bind:'host',targets:['host'],origin:[0,0,0],rotation:[0,0,0,1],
      record:{Name:'Держатель',DatumMode:2,ParamOffset:0,MinX:-lip,MinY:-lip,MinZ:-9,MaxX:lip,MaxY:lip,MaxZ:end,
        Holes:[{X:0,Y:0,Z:0,DirX:0,DirY:0,DirZ:-1,Radius:2.5,Depth:9,DrillMode:2}],
        TriData:tri.toString('base64'),Edges:edges.toString('base64'),
        RotTriIndex:1,RotHoleIndex:1,RotEdgeIndex:lines.length}}]};
}
