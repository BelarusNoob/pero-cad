import sharp from 'sharp';
import type * as OpenCV from '@techstark/opencv-js';
import { casterPhotoOutlines, outlineExtent } from './caster-photo-shape.js';
import { openCv } from './facade-line-plane.js';
import { hoodedCasterParts, type HoodedCaster } from './photo-caster-profile.js';
import type { Vec2, Vec3 } from './spec.js';

type Photo={ data:Buffer; width:number; height:number };
type Ring={ center:Vec2; diameter:number; foreshortening:number };
type Observation={ size:number; origin:Vec2; platePx:number; pitch:number; ring:Ring; scans:{axis:0|1; at:number; extent:Vec2}[] };
type Bounds=[number,number,number,number];
const mid=(values:number[])=>[...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];
const robust=(value:number)=>value<1?value**2:2*value-1;

function mountingPlate(photo:Photo,[l,t,w,h]:Bounds) {
  const points:Vec2[]=[];
  for(let y=t;y<t+h*.21;y++)for(let x=l;x<l+w;x++){
    const gray=photo.data[y*photo.width+x];
    if(gray>115&&gray<222)points.push([x,y]);
  }
  if(points.length<w*h*.024)return;
  const lo=Math.min(...points.map(p=>p[0])),hi=Math.max(...points.map(p=>p[0])),high=Math.min(...points.map(p=>p[1]));
  if(hi-lo<w*.49)return;
  const left:Vec2=[lo,mid(points.filter(p=>p[0]<lo+2).map(p=>p[1]))];
  const right:Vec2=[hi,mid(points.filter(p=>p[0]>hi-2).map(p=>p[1]))];
  const tip:Vec2=[mid(points.filter(p=>p[1]<high+2).map(p=>p[0])),high];
  const x=right[0]-tip[0],z=left[0]-tip[0],y=right[1]-tip[1],k=left[1]-tip[1];
  if(Math.min(x,-z)<(hi-lo)*.25||Math.min(y,k)<h*.027||Math.max(y,k)>h*.19)return;
  const sum=x*x+z*z+y*y+k*k,determinant=(x*k-y*z)**2;
  const longer=Math.sqrt((sum+Math.sqrt(Math.max(0,sum**2-4*determinant)))/2);
  const foreshortening=Math.sqrt(determinant)/longer**2;
  if(foreshortening<.10||foreshortening>.67)return;
  return {origin:[(lo+hi)/2,(left[1]+right[1])/2] as Vec2,platePx:longer,pitch:Math.asin(foreshortening)};
}

function visibleRim(cv:typeof OpenCV,whole:OpenCV.Mat,[l,t,w,h]:Bounds):Ring|undefined {
  const roi=whole.roi(new cv.Rect(l,t,w,h)), edge=new cv.Mat(), lines=new cv.MatVector(), hierarchy=new cv.Mat();
  const candidates:Ring[]=[];
  try{
    for(const threshold of [12,24,35]){
      cv.Canny(roi,edge,threshold,threshold*2.2,3,false);
      cv.findContours(edge,lines,hierarchy,cv.RETR_LIST,cv.CHAIN_APPROX_NONE);
      for(let i=0;i<lines.size();i++){
        const contour=lines.get(i);
        try {
          if(contour.rows<Math.max(20,h*.35))continue;
          const ellipse=cv.fitEllipse(contour), center=ellipse.center;
          const major=Math.max(ellipse.size.width,ellipse.size.height),minor=Math.min(ellipse.size.width,ellipse.size.height);
          const aspect=minor/major;
          if(center.x<w*.39||center.x>w*.87||center.y<h*.61||center.y>h*.79||
            major<h*.42||major>h*.57||aspect<.46||aspect>.93)continue;
          candidates.push({center:[center.x+l,center.y+t],diameter:major,foreshortening:aspect});
        }finally{contour.delete();}
      }
    }
  }finally{hierarchy.delete();lines.delete();edge.delete();roi.delete();}
  const consensus=candidates.map(candidate=>candidates.filter(other=>Math.hypot(other.center[0]-candidate.center[0],
    other.center[1]-candidate.center[1])<h*.024&&Math.abs(other.diameter-candidate.diameter)<h*.045&&
    Math.abs(other.foreshortening-candidate.foreshortening)<.09)).sort((a,b)=>b.length-a.length)[0];
  if(!consensus||consensus.length<3)return;
  return {center:[mid(consensus.map(p=>p.center[0])),mid(consensus.map(p=>p.center[1]))],
    diameter:mid(consensus.map(p=>p.diameter)),foreshortening:mid(consensus.map(p=>p.foreshortening))};
}

function silhouette(photo:Photo,[l,t,w,h]:Bounds) {
  const lines:Observation['scans']=[];
  for(let i=0;i<=22;i++){
    const y=t+Math.round(h*(.215+i*.775/22));
    let a=-1,b=-1;
    for(let x=l;x<l+w;x++)if(photo.data[y*photo.width+x]<119){if(a<0)a=x;b=x;}
    if(b-a>w*.06)lines.push({axis:0,at:y,extent:[a,b]});
  }
  // These columns see the lower rounded tire envelope without the silver plate.
  for(let i=0;i<=12;i++){
    const x=l+Math.round(w*(.22+i*.59/12));
    let a=-1,b=-1;
    for(let y=t+Math.round(h*.30);y<t+h;y++)if(photo.data[y*photo.width+x]<119){if(a<0)a=y;b=y;}
    if(b-a>h*.18)lines.push({axis:1,at:x,extent:[a,b]});
  }
  return lines;
}

async function observations(bytes:Buffer):Promise<Observation[]> {
  const cv=(await openCv()).cv;
  const raw=await sharp(bytes,{limitInputPixels:40_000_000}).rotate().resize({width:1280,height:1280,fit:'inside',withoutEnlargement:true})
    .flatten({background:'#fff'}).greyscale().raw().toBuffer({resolveWithObject:true});
  const photo={data:raw.data,width:raw.info.width,height:raw.info.height};
  const {width,height,data}=photo;
  const frame=Array.from({length:36},(_,i)=>{
    const x=Math.floor((width-1)*i/35),y=Math.floor((height-1)*i/35);
    return [data[x],data[(height-1)*width+x],data[y*width],data[y*width+width-1]];
  }).flat();
  if(frame.filter(v=>v>=235).length<frame.length*.94)return [];
  const source=cv.matFromArray(height,width,cv.CV_8UC1,data), binary=new cv.Mat();
  const labels=new cv.Mat(),stats=new cv.Mat(),centroids=new cv.Mat();
  try{
    cv.threshold(source,binary,229,255,cv.THRESH_BINARY_INV);
    const total=cv.connectedComponentsWithStats(binary,labels,stats,centroids,8,cv.CV_32S);
    const boxes=Array.from({length:total-1},(_,i)=>{
      const at=(i+1)*5;
      return Array.from(stats.data32S.slice(at,at+5));
    }).filter(([x,y,w,h,area])=>w>=55&&h>=82&&w/h>.56&&w/h<1.75&&area>w*h*.43&&x>2&&y>2&&x+w<width-2&&y+h<height-2);
    if(!boxes.length||boxes.length>8)return [];
    return boxes.flatMap(group=>{
      const box:Bounds=[group[0],group[1],group[2],group[3]],size=group[3];
      const plate=mountingPlate(photo,box),ring=visibleRim(cv,source,box);
      if(!plate||!ring||ring.foreshortening>=Math.cos(plate.pitch)*.97)return [];
      const scans=silhouette(photo,box);
      return scans.length>=21?[{...plate,ring,size,scans}]:[];
    });
  }finally{centroids.delete();stats.delete();labels.delete();binary.delete();source.delete();}
}

function projector(observation:Observation,capRadius:number,mountingHeight:number) {
  const scale=observation.ring.diameter/(2*capRadius);
  const pitch=observation.pitch,angle=Math.asin(observation.ring.foreshortening/Math.cos(pitch));
  const c=Math.cos(angle),s=Math.sin(angle),a=Math.cos(pitch),b=Math.sin(pitch);
  const project=([x,y,z]:Vec3):Vec2=>[observation.origin[0]+scale*(c*x+s*z),
    observation.origin[1]+scale*(s*b*x-a*(y-mountingHeight)-c*b*z)];
  return {project,scale};
}

function readProfile(values:number[],marks:Observation[],height:number):HoodedCaster {
  const [diameterMm,axleSpanMm,trailMm,hoodOuterRadiusMm,coverInsetMm,capRadius,projectionMm,gap]=values;
  const width=mid(marks.map(o=>o.platePx/projector(o,capRadius,height).scale));
  return {diameterMm,axleSpanMm,trailMm,hoodOuterRadiusMm,coverInsetMm,plateWidthMm:width,
    cap:{radiusMm:capRadius,projectionMm},treadWidthMm:axleSpanMm-2*projectionMm-gap};
}

function error(marks:Observation[],profile:HoodedCaster,height:number,heldOut=false) {
  const axle={xMm:0,zMm:-profile.trailMm,directionDeg:0},cap=profile.cap!;
  return marks.flatMap(mark=>{
    const {project}=projector(mark,cap.radiusMm,height);
    const shape=casterPhotoOutlines(project,profile,axle,height,true);
    const capCenter=project([profile.axleSpanMm!/2,profile.diameterMm/2,-profile.trailMm]);
    const scale=Math.max(1.5,mark.size*.020);
    const width=mark.platePx/projector(mark,cap.radiusMm,height).scale;
    const additional=[Math.abs(capCenter[0]-mark.ring.center[0])/scale,Math.abs(capCenter[1]-mark.ring.center[1])/scale,
      Math.abs(width-profile.plateWidthMm)*.45];
    return [...additional,...mark.scans.filter((_,i)=>(i%3===1)===heldOut).flatMap(({axis,at,extent})=>{
      const predicted=outlineExtent(shape,at,axis);
      const indices=axis===1?[1]:[0,1];
      return indices.map(i=>predicted?Math.abs(predicted[i]-extent[i])/scale:5);
    })];
  });
}

/** Recover the same physical swivel profile from a clean isolated part view. Plate and cap supply independent camera constraints. */
export async function readCasterCloseup(bytes:Buffer,height:number,diameter?:number) {
  if(height<30||height>150)return;
  const marks=await observations(bytes);
  if(!marks.length)return;
  const d=diameter??height*.72;
  const base=[d,d,d*.35,d*.58,d*.078,d*.425,d*.044,d*.14];
  const ranges=[diameter===undefined?d*.18:0,d*.28,d*.13,d*.08,d*.063,d*.10,d*.033,d*.075];
  const steps=[3.2,5,2.5,1.5,1.25,1.2,.55,1.50].map(step=>step*d/50);
  const train=marks.length>2?marks.filter((_,i)=>i%2===0):marks;
  const reserve=marks.length>2?marks.filter((_,i)=>i%2===1):marks;
  function compare(parameters:number[]) {
    const profile=readProfile(parameters,train,height);
    if(!hoodedCasterParts({xMm:0,zMm:-profile.trailMm,directionDeg:0},profile,height))return Infinity;
    const costs=error(train,profile,height).map(robust);
    return costs.reduce((sum,item)=>sum+item,0)/costs.length+.015*parameters.reduce((sum,item,i)=>
      sum+((item-base[i])/(ranges[i]||1))**2,0);
  }
  let best=base,loss=compare(base);
  for(const span of [.83,.95,1.1,1.21]){
    const start=[...base];start[1]*=span;
    const score=compare(start);if(score<loss){best=start;loss=score;}
  }
  for(const ratio of [1,.63,.36,.2])for(const axis of [5,2,1,0,3,4,6,7])for(const direction of [-1,1]){
    const candidate=[...best];candidate[axis]+=steps[axis]*ratio*direction;
    if(Math.abs(candidate[axis]-base[axis])>ranges[axis])continue;
    const score=compare(candidate);if(score<loss){best=candidate;loss=score;}
  }
  const profile=readProfile(best,train,height),checks=error(reserve,profile,height,true);
  if(!Number.isFinite(loss)||loss>1.8||mid(checks)>1.20||checks.filter(value=>value<2.65).length<checks.length*.76)return;
  return {profile,views:marks.length};
}
