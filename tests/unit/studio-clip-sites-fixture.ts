import {createHash} from 'node:crypto';
import type {Vec3} from '../../packages/web-model/src/spec.js';
import type {ClipProfile} from '../../studio/kernel/clip-sites.js';
import type {HardwarePart} from '../../studio/library/hardware-catalog.js';

// Учебные проёмы с разной толщиной стенок. Ни винтов, ни сверлений в плите.
export function clipFixture(offset=0):{parts:HardwarePart[];profile:ClipProfile}{
  const parts:HardwarePart[]=[],sides:ClipProfile['sides']=[];
  for(const side of ['left','right'] as const){
    const sign=side==='left'?1:-1;
    const points:ClipProfile['sides'][number]['points']=[];
    const triangles:Vec3[][]=[];
    function ring(x:number,r:number,h:number){
      const n=16;
      const at=(i:number,radius:number,depth:number):Vec3=>[
        x+radius*Math.cos(2*Math.PI*(i%n)/n),radius*Math.sin(2*Math.PI*(i%n)/n),-sign*depth,
      ];
      function quad(a:Vec3,b:Vec3,c:Vec3,d:Vec3){
        if(sign===1)triangles.push([a,b,c],[a,c,d]);
        else triangles.push([c,b,a],[d,c,a]);
      }
      for(let i=0;i<n;i++){
        const a=at(i,r,0),b=at(i+1,r,0),c=at(i+1,r,h),d=at(i,r,h);
        const e=at(i,5,0),f=at(i+1,5,0),g=at(i+1,5,h),j=at(i,5,h);
        quad(a,b,c,d);quad(e,j,g,f);quad(a,e,f,b);quad(d,c,g,j);
      }
      points.push({centerMm:[x,0,0],normal:[0,0,sign],wallMm:h,apertureMm:2*r*Math.cos(Math.PI/n)});
    }
    ring(0,2,3);
    ring(30*sign,2.4,6);
    const data=Buffer.alloc(141+triangles.length*112);
    data.writeUInt32LE(1);
    for(let i=0;i<4;i++)data.writeDoubleLE(1,8+i*40);
    data.writeUInt32LE(triangles.length,137);
    triangles.forEach((face,i)=>[...face,...Array(4).fill([0,0,1])].flat()
      .forEach((value,k)=>data.writeFloatLE(value,141+i*112+k*4)));
    sides.push({side,part:parts.length+offset,sha256:createHash('sha256').update(data).digest('hex'),points});
    parts.push({type:10000,name:'Зажим',material:'Полимер',bind:'moving',anchor:side,origin:[28*sign,10,-20],
      rotation:[-sign*Math.SQRT1_2,0,0,Math.SQRT1_2],triData:data.toString('base64'),edges:Buffer.alloc(4).toString('base64')});
  }
  return {parts,profile:{sides}};
}
