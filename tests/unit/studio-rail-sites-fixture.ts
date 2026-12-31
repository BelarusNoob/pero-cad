import type {HardwarePart} from '../../studio/library/hardware-catalog.js';
import type {RailProfile} from '../../studio/kernel/rail-sites.js';
import type {Vec3} from '../../packages/web-model/src/spec.js';

const positions=[40,151.5];
function metal(sign:number){
  const a=sign,b=3*sign;
  const vertices:Vec3[]=[[a,0,-12],[b,0,-12],[b,23,-12],[a,23,-12],
    [a,0,-202],[b,0,-202],[b,23,-202],[a,23,-202]];
  const faces=[[0,3,2,1],[4,5,6,7],[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7]].flatMap(([w,x,y,z])=>
    [[vertices[w],vertices[x],vertices[y]],[vertices[y],vertices[z],vertices[w]]]);
  const data=Buffer.alloc(141+faces.length*112);
  data.writeUInt32LE(1);
  data.writeUInt32LE(faces.length,137);
  faces.forEach((face,i)=>[...face,...Array(4).fill([0,0,1])].flat()
    .forEach((value,k)=>data.writeFloatLE(value,141+i*112+k*4)));
  return data.toString('base64');
}

function circles(){
  const data=Buffer.alloc(4+positions.length*25);
  data.writeUInt32LE(positions.length);
  positions.forEach((z,i)=>{
    const at=4+25*i;
    data[at]=17;
    data.writeDoubleLE(z,at+1);
    data.writeDoubleLE(12,at+9);
    data.writeDoubleLE(3.2,at+17);
  });
  return data.toString('base64');
}

export function railFixture(offset=0):{parts:HardwarePart[];profile:RailProfile}{
  const parts:HardwarePart[]=[];
  function prepare(anchor:'left'|'right'):RailProfile['sides'][number]{
    const sign=anchor==='left'?1:-1;
    const base=offset+parts.length;
    const fixed={bind:'fixed' as const,anchor,name:'Деталь'};
    parts.push({...fixed,type:10000,material:'Металл',origin:[0,0,0],rotation:[0,0,0,1],
      triData:metal(sign),edges:Buffer.alloc(4).toString('base64')});
    for(const x of [1,3])parts.push({...fixed,type:8100,origin:[x*sign,x===1?0:.012,0],
      rotation:[0,Math.SQRT1_2,0,Math.SQRT1_2],contour:circles()});
    const target=anchor==='left'?'leftSupport':'rightSupport';
    parts.push({...fixed,type:3001,origin:[0,12,0],rotation:[0,0,0,1],targets:[target,target],
      record:{Name:'Две оси',DatumMode:1,ParamOffset:0,MinX:-4,MaxX:4,MinY:-1.5,MaxY:1.5,MinZ:-153,MaxZ:-38.5,
        RotHoleIndex:-1,RotEdgeIndex:-1,Holes:positions.map(z=>({
          X:0,Y:0,Z:-z,DirX:-sign,DirY:0,DirZ:0,Radius:1.5,Depth:4,DrillMode:2}))}});
    return {side:anchor,profilePart:base,points:positions.map((_,i)=>({ownerPart:base+3,holeIndex:i,
      marks:[{contourPart:base+1,segment:i},{contourPart:base+2,segment:i}]}))};
  }
  return {parts,profile:{maxAxisOffsetMm:.02,sides:[prepare('left'),prepare('right')]}};
}
