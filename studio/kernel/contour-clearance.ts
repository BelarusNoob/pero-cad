import type {Segment,Vec2} from '../../packages/web-model/src/spec.js';
import {distance,sweep} from '../../packages/web-model/src/contours.js';

export function clearance(p:Vec2,s:Segment){
  if(s.type==='line'){
    const [x,y]=s.start, dx=s.end[0]-x,dy=s.end[1]-y;
    const t=Math.max(0,Math.min(1,((p[0]-x)*dx+(p[1]-y)*dy)/(dx*dx+dy*dy)));
    return Math.hypot(p[0]-x-t*dx,p[1]-y-t*dy);
  }
  if(s.type==='circle')return Math.abs(distance(p,s.center)-s.radius);
  const theta=(q:Vec2)=>Math.atan2(q[1]-s.center[1],q[0]-s.center[0]);
  const turn=sweep(s),full=2*Math.PI;
  const along=((theta(p)-theta(s.start))*Math.sign(turn)%full+full)%full;
  return along<=Math.abs(turn)?Math.abs(distance(p,s.center)-distance(s.start,s.center)):
    Math.min(distance(p,s.start),distance(p,s.end));
}

// Вклад участка в чётность пересечений луча вправо. Для дуги вычисляем
// пересечения по окружности. В экстремумах по Y меняется ветвь корня.
function crosses([x,y]:Vec2,s:Segment){
  if(s.type==='circle')return Math.hypot(x-s.center[0],y-s.center[1])<s.radius;
  if(s.type==='line'){
    const [x0,y0]=s.start,[x1,y1]=s.end;
    return (y0>y)!==(y1>y)&&x<x0+(x1-x0)*(y-y0)/(y1-y0);
  }
  const [cx,cy]=s.center,r=distance(s.start,s.center);
  const a=s.clockwise?s.end:s.start,b=s.clockwise?s.start:s.end;
  const start=Math.atan2(a[1]-cy,a[0]-cx),end=start+Math.abs(sweep(s));
  const root=Math.sqrt(Math.max(0,r*r-(y-cy)**2));
  let angle=start,height=a[1],odd=false;
  const check=(next:number,top:number)=>{
    const right=Math.cos((angle+next)/2)>0;
    if((height>y)!==(top>y)&&x<cx+(right?root:-root))odd=!odd;
    angle=next;
    height=top;
  };
  // start в [-π, π], end не превосходит 3π. Касание в точке смены
  // ветви попадает либо в оба соседних интервала, либо ни в один.
  for(let i=-1;i<=2;i++){
    const t=Math.PI*(i+.5);
    if(start<t&&t<end)check(t,cy+(i%2===0?r:-r));
  }
  check(end,b[1]);
  return odd;
}

// Топология колец уже проверена при привязке сверлений. Для точного
// пересечения дополнительно исключаем зазоры между концами сегментов,
// которые допустимы при отрисовке, но меняют чётность на границе.
export function closedOutline(segments:Segment[]){
  const unmatched=new Set<string>();
  for(const s of segments){
    if(s.type==='circle')continue;
    if(s.type==='arc'&&Math.abs(distance(s.start,s.center)-distance(s.end,s.center))>1e-6)return false;
    for(const [x,y] of [s.start,s.end]){
      const key=x+','+y;
      if(!unmatched.delete(key))unmatched.add(key);
    }
  }
  return !unmatched.size;
}

// Чётность учитывает и внутренние кольца независимо от порядка их записи.
// Знак плюс соответствует материалу, минус — пустоте.
export function signedClearance(point:Vec2,segments:Segment[]){
  let inside=false,margin=Infinity;
  for(const s of segments){
    margin=Math.min(margin,clearance(point,s));
    if(crosses(point,s))inside=!inside;
  }
  return inside?margin:-margin;
}
