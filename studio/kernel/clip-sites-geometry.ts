import {Vector3} from 'three';
import type {B3dMeshGeometry} from '../../packages/web-model/src/b3d-triangle-mesh.js';
import type {ClipProfile} from './clip-sites.js';

type Site=ClipProfile['sides'][number]['points'][number];
type Projected={x:number;y:number;z:number};
const eps=.00005; // Погрешность вершины Float32 после перевода из метров в мм.
const distance=(a:Projected,b:Projected)=>Math.hypot(a.x-b.x,a.y-b.y);

function rim(){
  return {face:new Map<string,string>(),wall:new Map<string,string>(),angle:0};
}

// У каждого ребра есть обратное на торце. Один полный обход должен
// использовать все рёбра, иначе дубликат может скрыть пропущенную грань.
function continuous({face,wall,angle}:ReturnType<typeof rim>){
  if(wall.size<3||wall.size!==face.size||Math.abs(Math.abs(angle)-2*Math.PI)>eps)return false;
  const first=wall.keys().next().value!;
  let key=first;
  for(let i=0;i<wall.size;i++){
    const next=wall.get(key);
    if(!next||face.get(next)!==key)return false;
    if(next===first)return i+1===wall.size;
    key=next;
  }
  return false;
}

// Рассматриваем не размер между вершинами огранки, а минимальное расстояние
// до материала по всей проекции. Устья и стенку сверяем независимо от него.
export function openPassage({primitives}:B3dMeshGeometry,point:Site){
  const n=new Vector3(...point.normal),o=new Vector3(...point.centerMm);
  const u=(Math.abs(n.x)<.8?new Vector3(1,0,0):new Vector3(0,1,0)).cross(n).normalize();
  const v=n.clone().cross(u);
  const radius=point.apertureMm/2,wall=point.wallMm;
  const rims=[rim(),rim()];
  const project=(p:Float32Array,i:number)=>{
    const d=new Vector3(p[i]*1000,p[i+1]*1000,p[i+2]*1000).sub(o);
    return {x:d.dot(u),y:d.dot(v),z:-d.dot(n)};
  };
  if(radius<=eps||wall<=2*eps)return false;
  for(const {positions:p} of primitives){
    for(let i=0;i<p.length;i+=9){
      const tri=[project(p,i),project(p,i+3),project(p,i+6)];
      let left=false,right=false;
      for(let j=0;j<3;j++){
        const a=tri[j],b=tri[(j+1)%3],c=tri[(j+2)%3];
        const cross=a.x*b.y-a.y*b.x;
        if(cross>0)left=true;
        if(cross<0)right=true;
        const x=b.x-a.x,y=b.y-a.y,dd=x*x+y*y;
        const t=dd===0?0:Math.min(1,Math.max(0,-(a.x*x+a.y*y)/dd));
        const gap=Math.hypot(a.x+t*x,a.y+t*y);
        if(gap<radius-eps)return false;
        if(gap>radius+eps||dd<eps*eps||Math.abs(t-.5)*Math.sqrt(dd)>eps)continue;
        // На обоих торцах нужна полная граница между плоской гранью и
        // стенкой проёма. Число граней и порядок обхода сетки не задаём.
        const end=Math.abs(a.z)<eps?0:1;
        if(Math.max(Math.abs(a.z-end*wall),Math.abs(b.z-end*wall))>eps)continue;
        const flat=Math.abs(c.z-end*wall)<=eps;
        if(!flat&&(Math.abs(c.z-(1-end)*wall)>eps||Math.min(distance(a,c),distance(b,c))>eps))continue;
        const segments=flat?rims[end].face:rims[end].wall;
        const start=a.x+','+a.y;
        if(segments.has(start))return false;
        segments.set(start,b.x+','+b.y);
        if(!flat)rims[end].angle+=Math.atan2(cross,a.x*b.x+a.y*b.y);
      }
      // Ось внутри проекции даже одной поперечной грани означает заглушку.
      if(left!==right)return false;
    }
  }
  return rims.every(continuous)&&Math.abs(rims[0].angle+rims[1].angle)<eps;
}
