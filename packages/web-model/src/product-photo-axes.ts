import sharp from 'sharp';
import type {Scene} from './spec.js';

type Point={x:number;y:number};
type Trace={start:Point;end:Point;angle:number;span:number};
export type PhotoAxes={upper:Trace;returnEdge:Trace;lower:Trace;relation:'parallel'|'crosswise';divisions:number[]};
const rounded=(x:number)=>Math.round(x*1000)/1000;

// Прямолинейные отрезки силуэта с допуском на пиксельную ступеньку границы.
function traces(points:Point[],width:number,height:number){
  const found:Trace[]=[];
  const ranges:[number,number][]=[];
  let i=0;
  for(let j=1;j<=points.length;j++){
    if(j===points.length||points[j].x-points[j-1].x>2||Math.abs(points[j].y-points[j-1].y)>height*.025){
      ranges.push([i,j-1]);i=j;
    }
  }
  while(ranges.length){
    const [a,b]=ranges.pop()!;
    const start=points[a],end=points[b];
    if(!start||!end||end.x-start.x<.065*width)continue;
    const span=end.x-start.x,slope=(end.y-start.y)/span;
    let worst=0,split=a;
    for(let k=a+1;k<b;k++){
      const delta=Math.abs(points[k].y-start.y-slope*(points[k].x-start.x));
      if(delta>worst){worst=delta;split=k;}
    }
    if(worst>Math.max(2,width*.003)){ranges.push([a,split],[split,b]);continue;}
    const angle=Math.atan(slope)*180/Math.PI;
    if(Math.abs(angle)<2||Math.abs(angle)>36)continue;
    found.push({start,end,angle:rounded(angle),span});
  }
  return found.sort((a,b)=>b.span-a.span);
}

function adjacent(a:Trace,b:Trace,w:number,h:number){
  const [left,right]=a.start.x<b.start.x?[a,b]:[b,a];
  return Math.abs(left.end.x-right.start.x)<w*.045&&Math.abs(left.end.y-right.start.y)<h*.04&&
    left.angle*right.angle<0&&Math.abs(left.angle-right.angle)>8;
}

export async function measurePhotoAxes(bytes:Buffer):Promise<PhotoAxes|undefined>{
  try{
    const {data,info}=await sharp(bytes,{limitInputPixels:36_000_000})
      .resize({width:920,height:920,fit:'inside',withoutEnlargement:true})
      .flatten({background:'white'}).greyscale().raw().toBuffer({resolveWithObject:true});
    const {width:w,height:h}=info;
    if(w<160||h<120||info.channels!==1)return;
    const at=(x:number,y:number)=>data[y*w+x];
    const border:number[]=[];
    for(let x=0;x<w;x++)border.push(at(x,0),at(x,h-1));
    for(let y=0;y<h;y++)border.push(at(0,y),at(w-1,y));
    border.sort((a,b)=>a-b);
    const bg=border[border.length>>1];
    if(border[Math.floor(.9*border.length)]-border[Math.floor(.1*border.length)]>40)return;
    const contrast=new Uint32Array(256);
    for(const n of data)contrast[Math.abs(n-bg)]++;
    let max=255,sum=0;
    while(max>0&&(sum+=contrast[max])<w*h*.02)max--;
    if(max<55)return;
    const foreground=(x:number,y:number)=>Math.abs(at(x,y)-bg)>max*.45;
    // У падающей тени фон меняется плавно, граница детали даёт резкий перепад.
    const boundary=(x:number,y:number,inside:number)=>foreground(x,y)&&foreground(x,y+inside)&&
      Math.abs(at(x,y-inside)-at(x,y+inside))>max*.15;
    const top:Point[]=[],bottom:Point[]=[];
    for(let x=1;x<w-1;x++){
      let lo=1,hi=h-2;
      while(lo<h-2&&!boundary(x,lo,1))lo++;
      while(hi>lo&&!boundary(x,hi,-1))hi--;
      if(hi>lo){top.push({x,y:lo});bottom.push({x,y:hi});}
    }
    if(top.length<w*.3)return;
    const lines=traces(top,w,h),base=traces(bottom,w,h);
    const upper=lines[0];
    if(!upper||upper.span<w*.25)return;
    const lower=base.find(line=>line.span>=w*.16&&
      Math.min(line.start.y,line.end.y)-Math.max(upper.start.y,upper.end.y)>=.13*h&&
      base.some(other=>other!==line&&adjacent(line,other,w,h)));
    if(!lower)return;
    const returnEdge=lines.find(other=>other!==upper&&adjacent(upper,other,w,h));
    if(!returnEdge||upper.span<1.2*returnEdge.span)return;
    const depthEdge=Math.sign(upper.angle)!==Math.sign(lower.angle);
    const candidates:{x:number;contrast:number}[]=[];
    const step=Math.max(2,Math.floor(w*.003));
    const heights=new Map(top.map(p=>[p.x,p.y]));
    for(let x=lower.start.x+step;x<lower.end.x-step;x++){
      const y=lower.start.y+(lower.end.y-lower.start.y)*(x-lower.start.x)/lower.span;
      const roof=heights.get(x);
      if(roof===undefined||y-roof<h*.1)continue;
      const leftRight:number[]=[];
      for(let j=0;j<21;j++){
        const level=Math.round(y-(y-roof)*(.10+j*.03));
        leftRight.push(Math.abs(at(x-step,level)-at(x+step,level)));
      }
      const value=leftRight.sort((a,b)=>a-b)[10];
      if(value>=4)candidates.push({x,contrast:value});
    }
    const marks:number[]=[];
    for(const peak of candidates.sort((a,b)=>b.contrast-a.contrast)){
      const u=(peak.x-lower.start.x)/lower.span;
      if(u>.065&&u<.935&&marks.every(f=>Math.abs(f-u)>.06))marks.push(rounded(u));
    }
    // Много соседних пиков бывает на текстуре, их нельзя считать секциями.
    const normalized=(line:Trace)=>({...line,span:rounded(line.span/w),
      start:{x:rounded(line.start.x/w),y:rounded(line.start.y/h)},end:{x:rounded(line.end.x/w),y:rounded(line.end.y/h)}});
    return {upper:normalized(upper),returnEdge:normalized(returnEdge),lower:normalized(lower),
      relation:depthEdge?'crosswise':'parallel',divisions:marks.length<8?marks.sort((a,b)=>a-b):[]};
  }catch{return;}
}

export function photoAxisConflict(scene:Scene,hint?:PhotoAxes){
  if(!hint)return;
  const tops=scene.panels.filter(p=>p.role==='countertop');
  const fronts=scene.panels.filter(p=>p.role==='drawer-front'||p.role==='front');
  if(tops.length!==1||!fronts.length)return;
  const top=tops[0],x=top.max[0]-top.min[0],z=top.max[2]-top.min[2];
  if(Math.max(x,z)<1.2*Math.min(x,z))return;
  const directions=new Set(fronts.map(p=>p.max[0]-p.min[0]>p.max[2]-p.min[2]?0:2));
  if(directions.size!==1)return;
  const alongTop=directions.has(x>z?0:2);
  if(alongTop===(hint.relation==='parallel'))return;
  return 'Проверьте ориентацию блока в плане. Измеренные направления верхней длинной кромки и нижнего пояса '+
    hint.upper.angle+'° и '+hint.lower.angle+'°. Если нижний пояс является фронтом, фасады должны идти '+
    (hint.relation==='crosswise'?'поперёк длинной оси верхней плиты.':'вдоль длинной оси верхней плиты.');
}
