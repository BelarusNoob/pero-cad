import sharp from 'sharp';
import { openCv } from './facade-line-plane.js';
import type { Vec2, Vec3 } from './spec.js';

type Body = { width: number; height: number; depth: number; lift: number; frontInset?: number };
type Raster = { data: Buffer; width: number; height: number };
type Camera = { project: (point: Vec3) => Vec2 | undefined; frame: Vec2[]; rms: number };
export type CasterScan = { y: number; left?: number; right?: number };
export type VisibleCasterView = { camera: Camera; wheels: [CasterScan[], CasterScan[]] };
type WheelRegion = [number,number,number,number];
type Visibility = 'clear'|'occluded'|'unknown';
export type MountedCasterGuide = { front:Vec2[]; visibleSide:'left'|'right'|'neither'|'unknown';
  supportSurface:'continuous'|'grid'|'unknown';
  wheels:[{bounds:WheelRegion;rubber:Visibility;attachment:Visibility;floor:Visibility},
    {bounds:WheelRegion;rubber:Visibility;attachment:Visibility;floor:Visibility}] };

const mid = (values: number[]) => [...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];
const length = ([x,y]:Vec2) => Math.hypot(x,y);
const gap = ([x,y]:Vec2,[u,v]:Vec2) => length([x-u,y-v]);
const pixel = (image:Raster,x:number,y:number) => image.data[Math.round(y)*image.width+Math.round(x)];
const between = ([x,y]:Vec2,[u,v]:Vec2,t:number):Vec2 => [x+(u-x)*t,y+(v-y)*t];

/** A sustained material step near the approximate edge is stronger than a short decorative seam. */
function border(image: Raster, a:Vec2, b:Vec2, across:number, minimum=10) {
  const tangent:Vec2=[b[0]-a[0],b[1]-a[1]], span=length(tangent);
  const normal:Vec2=[-tangent[1]/span,tangent[0]/span];
  const samples=Array.from({length:43},(_,i)=>(i+4)/51);
  const offsetStep=Math.max(1,across/22),angleLimit=Math.min(across,span*.15);
  let best:{a:Vec2;b:Vec2;score:number}|undefined;
  for(let offset=-across;offset<=across;offset+=offsetStep)for(let tilt=-angleLimit;tilt<=angleLimit;tilt+=Math.max(1,angleLimit/12)){
    const moves=samples.map(t=>{
      const [x,y]=between(a,b,t),d=offset+(2*t-1)*tilt,u=x+d*normal[0],v=y+d*normal[1];
      if(u<5||v<5||u>=image.width-5||v>=image.height-5)return 0;
      return (pixel(image,u+normal[0]*3,v+normal[1]*3)+pixel(image,u+normal[0]*2,v+normal[1]*2)-
        pixel(image,u-normal[0]*3,v-normal[1]*3)-pixel(image,u-normal[0]*2,v-normal[1]*2))/2;
    });
    const sign=Math.sign(mid(moves));
    const segments=Array.from({length:7},(_,i)=>mid(moves.slice(i*6,i*6+6))*sign);
    if(segments.filter(value=>value>=minimum).length<5)continue;
    const score=mid(segments)/(1+.24*Math.abs(offset)/across+.21*Math.abs(tilt)/angleLimit);
    if(score<minimum||best&&score<=best.score)continue;
    const move=([x,y]:Vec2,r:number):Vec2=>[x+normal[0]*r,y+normal[1]*r];
    best={a:move(a,offset-tilt),b:move(b,offset+tilt),score};
  }
  return best;
}

function intersection(a:{a:Vec2;b:Vec2},b:{a:Vec2;b:Vec2}):Vec2|undefined {
  const u:Vec2=[a.b[0]-a.a[0],a.b[1]-a.a[1]],v:Vec2=[b.b[0]-b.a[0],b.b[1]-b.a[1]];
  const determinant=u[0]*v[1]-u[1]*v[0];
  if(Math.abs(determinant)<length(u)*length(v)*.15)return;
  const t=((b.a[0]-a.a[0])*v[1]-(b.a[1]-a.a[1])*v[0])/determinant;
  return [a.a[0]+u[0]*t,a.a[1]+u[1]*t];
}

function outline(image:Raster,guess:readonly Vec2[],body:Body) {
  const w=(gap(guess[0],guess[1])+gap(guess[3],guess[2]))/2,h=(gap(guess[0],guess[3])+gap(guess[1],guess[2]))/2;
  if(w<70||h<175)return;
  const borders=guess.map((a,i)=>border(image,a,guess[(i+1)%4],i%2?Math.min(w*.18,24):Math.min(h*.06,33)));
  if(borders.some(line=>!line))return;
  const corners=borders.map((line,i)=>intersection(borders[(i+3)%4]!,line!));
  if(corners.some((v,i)=>!v||gap(v,guess[i])>Math.min(h*.135,w*.32)))return;
  const frame=corners as Vec2[];
  const measuredWidth=(gap(frame[0],frame[1])+gap(frame[3],frame[2]))/2,
    measuredHeight=(gap(frame[0],frame[3])+gap(frame[1],frame[2]))/2;
  const desiredWidth=measuredHeight*body.width/body.height;
  // An inset front can have stronger inner seams than the case edges.
  // Consider an outside material edge only inside the symmetric rim predicted by the upright front.
  if(!body.frontInset&&desiredWidth/measuredWidth>1.035&&desiredWidth/measuredWidth<1.16&&
     Math.max(Math.abs(frame[1][1]-frame[0][1]),Math.abs(frame[2][1]-frame[3][1]))<measuredWidth*.038){
    const correction=(desiredWidth-measuredWidth)/2;
    const improved=frame.map(([x,y],i):Vec2=>[x+(i===0||i===3?-correction:correction),y]);
    const left=border(image,improved[3],improved[0],Math.max(4,correction*.65),4);
    const right=border(image,improved[1],improved[2],Math.max(4,correction*.65),4);
    const rim=left&&right&&(gap(left.a,right.b)+gap(left.b,right.a))/2;
    const raised=rim&&rim*body.height/body.width-measuredHeight;
    const top=raised&&raised>3&&raised<measuredHeight*.06&&border(image,
      [frame[0][0],frame[0][1]-raised],[frame[1][0],frame[1][1]-raised],Math.max(3,raised*.4),5)||borders[0]!;
    const exterior=left&&right&&[intersection(left,top),intersection(top,right),intersection(right,borders[2]!),intersection(borders[2]!,left)];
    if(exterior&&exterior.every(p=>p))return exterior as Vec2[];
  }
  return frame;
}

async function camera(image:Raster,frame:Vec2[],body:Body,rear?:{point:Vec2;world:Vec3}) {
  const ctx=await openCv().catch(()=>undefined);
  if(!ctx)return;
  const {cv}=ctx,{width,height}=image,cx=width/2,cy=height/2;
  const mode='SOLVEPNP_SQPNP' in cv&&typeof cv.SOLVEPNP_SQPNP==='number'?cv.SOLVEPNP_SQPNP:cv.SOLVEPNP_IPPE;
  const stock=body.frontInset??0,top=body.lift+body.height-stock;
  const world:Vec3[]=[[stock,top,0],[body.width-stock,top,0],[body.width-stock,body.lift,0],[stock,body.lift,0]];
  const marks=[...frame];
  if(rear){world.push(rear.world);marks.push(rear.point);}
  const object=cv.matFromArray(world.length,1,cv.CV_64FC3,world.flatMap(([x,y,z])=>[x,y,-z]));
  const observed=cv.matFromArray(marks.length,1,cv.CV_64FC2,marks.flat());
  const distortion=cv.matFromArray(4,1,cv.CV_64F,[0,0,0,0]);
  let best:Camera|undefined;
  try {
    for(const focalFactor of [.62,.70,.75,.80,.88,1.0,1.18]){
      const f=Math.max(width,height)*focalFactor;
      const lens=cv.matFromArray(3,3,cv.CV_64F,[f,0,cx,0,f,cy,0,0,1]);
      const rvec=new cv.Mat(),tvec=new cv.Mat(),rotation=new cv.Mat();
      try{
        if(!cv.solvePnP(object,observed,lens,distortion,rvec,tvec,false,mode))continue;
        cv.Rodrigues(rvec,rotation);
        const r=Array.from(rotation.data64F),t=Array.from(tvec.data64F);
        if(r[8]>=-.09)continue;
        const project=([x,y,z]:Vec3):Vec2|undefined=>{
          const w=r[6]*x+r[7]*y-r[8]*z+t[2];
          return w>0?[f*(r[0]*x+r[1]*y-r[2]*z+t[0])/w+cx,f*(r[3]*x+r[4]*y-r[5]*z+t[1])/w+cy]:undefined;
        };
        const rms=Math.sqrt(world.reduce((n,p,i)=>n+(project(p)?gap(project(p)!,marks[i])**2:Infinity),0)/marks.length);
        if(rms>Math.min(8,Math.max(2.5,gap(frame[0],frame[1])*(rear?.05:.035))))continue;
        if(!best||rms+.65*Math.abs(focalFactor-.76)<best.rms)best={project,frame,rms};
      }catch{ /* Unsupported camera candidates cannot be used for a dimensional estimate. */ }
      finally{rotation.delete();tvec.delete();rvec.delete();lens.delete();}
    }
  } finally {distortion.delete();observed.delete();object.delete();}
  return best;
}

function rearCorner(image:Raster,view:Camera,body:Body) {
  const top=body.lift+body.height,frame=view.frame;
  const height=gap(frame[0],frame[3]);
  const corners=[0,body.width].map((x,i)=>{
    const projection=view.project([x,top,body.depth]);
    return {i,x,projection,offset:projection&&(projection[0]-frame[i][0])*(i===0?-1:1)};
  }).sort((a,b)=>(b.offset??0)-(a.offset??0));
  const {x,i,offset,projection}=corners[0];
  if(!projection||offset===undefined||offset<height*.23)return;
  const bottom=view.project([x,body.lift,body.depth]);
  if(!bottom)return;
  const side=border(image,between(projection,bottom,.07),between(projection,bottom,.58),Math.min(height*.073,60),8);
  const upper=border(image,frame[i],projection,Math.min(height*.045,36),9);
  const point=side&&upper&&intersection(side,upper);
  if(!point||gap(point,projection)>height*.13)return;
  return {point,world:[x,top,body.depth] as Vec3};
}

function observeCasterWheel(image:Raster,camera:Camera,body:Body,side:0|1,region?:WheelRegion) {
  const target=(x:number)=>side===0?x:body.width-x;
  const middle=camera.project([target(body.width*.105),body.lift*.36,body.lift*.23]);
  const opposite=camera.project([target(body.width*.105),body.lift*.80,body.lift*.23]);
  if(!middle||!opposite)return;
  const r=gap(middle,opposite)*.82;
  if(r<7||r>90)return;
  const seed:Vec2=region?[(region[0]+region[2])/2,(region[1]+region[3])/2]:middle;
  if(region&&(gap(seed,middle)>r*2.1 || region[2]-region[0]<r*.75 || region[2]-region[0]>r*3.9 ||
    region[3]-region[1]<r||region[3]-region[1]>r*3.9))return;
  const hit=(x:number,y:number)=>pixel(image,x,y);
  const options:{center:Vec2;score:number}[]=[];
  const faceWidth=gap(camera.frame[0],camera.frame[1]),faceHeight=gap(camera.frame[0],camera.frame[3]);
  const span=region ? .60 : faceWidth/faceHeight<body.width/body.height*.75 ? .60 : 1.25;
  for(let x=Math.round(seed[0]-span*r);x<=seed[0]+span*r;x+=2)for(let y=Math.round(seed[1]-.63*r);y<=seed[1]+.63*r;y+=2){
    if(x-r*3<3||x+r*3>=image.width-3||y-r*2<3||y+r*2>=image.height-3)continue;
    const center=mid([hit(x,y),hit(x-2,y),hit(x+2,y),hit(x,y+2),hit(x,y-2)]);
    if(center>103)continue;
    for(const factor of [.83,1.05,1.27]){
      const d=r*factor;
      const surround=Array.from({length:7},(_,i)=>.42+(i-.5)*.38).map(angle=>{
        const u=Math.cos(angle),v=Math.sin(angle);
        return hit(x+u*(d+3),y+v*(d+3))-hit(x+u*(d-2),y+v*(d-2));
      });
      if(surround.filter(value=>value>=20).length<4)continue;
      const score=mid(surround)/(1+gap([x,y],seed)/r);
      options.push({center:[x,y],score});
    }
  }
  if(region&&!options.length)return;
  const [cx,cy]=(options.sort((a,b)=>b.score-a.score)[0]?.center??seed).map(Math.round);
  if(cx-r*2<4||cx+r*2>=image.width-4||cy-r<4||cy+r>=image.height-4)return;
  const rows=Array.from({length:9},(_,i)=>Math.round(cy+(i-4)*r*.18)).filter(y=>!region||
    y>=region[1]+.10*(region[3]-region[1])&&y<=region[3]-.16*(region[3]-region[1]));
  function flank(direction:1|-1){
    const candidates=rows.map(y=>{
      const list:{x:number;power:number}[]=[];
      for(let x=Math.round(cx+.40*r*direction);direction*(x-cx)<=r*(span<1?1.70:2.12);x+=direction){
        if(region&&(x<region[0]-r*.32||x>region[2]+r*.32))continue;
        const dark=mid([x-direction,x-2*direction,x-3*direction].map(u=>hit(u,y)));
        const light=mid([x+direction,x+2*direction,x+3*direction].map(u=>hit(u,y)));
        if(dark>99||light-dark<(dark<38?17:26)||light<34)continue;
        list.push({x,power:light-dark});
      }
      return list;
    });
    let line:{x:number;slope:number;score:number}|undefined;
    for(const {x} of candidates.flat())for(const slope of [-.42,-.21,0,.21,.42]){
      const measurements=candidates.flatMap((list,i)=>{
        const at=x+(rows[i]-cy)*slope;
        const local=list.filter(p=>Math.abs(p.x-at)<=Math.max(1.4,r*.14));
        return local.sort((a,b)=>b.power-a.power).slice(0,1);
      });
      if(measurements.length<4)continue;
      const score=measurements.length*12+mid(measurements.map(p=>p.power))*.62+direction*(x-cx)*1.75;
      if(!line||score>line.score)line={x,slope,score};
    }
    return candidates.map((list,i)=>{
      if(!line)return;
      const at=line.x+(rows[i]-cy)*line.slope;
      return list.filter(p=>Math.abs(p.x-at)<=Math.max(1.4,r*.14)).sort((a,b)=>b.power-a.power)[0]?.x;
    });
  }
  const left=flank(-1),right=flank(1);
  const visible=rows.flatMap((y,i)=>left[i]===undefined&&right[i]===undefined||left[i]!==undefined&&right[i]!==undefined&&
    (right[i]!-left[i]!<r*.9||right[i]!-left[i]!>r*3.05)?[]:[{y,left:left[i],right:right[i]}]);
  if(region)return visible;
  const rim=visible.find(row=>row.left!==undefined&&row.right!==undefined);
  if(!rim||rim.y>cy-r*.41)return visible;
  // Use the exposed roof when the source gives two bright outside transitions.
  // A narrow shaft or the side of an unlit display shelf does not fill this span.
  const select=(y:number,at:number,direction:-1|1)=>{
    let best:{x:number;power:number}|undefined;
    for(let x=Math.round(at-r*.35);x<=at+r*.35;x++){
      if((x-at)*direction>r*.12)continue;
      const inside=mid([1,2,3].map(d=>hit(x-d*direction,y)));
      const outside=mid([1,2,3].map(d=>hit(x+d*direction,y)));
      const power=outside-inside;
      if(inside<79&&outside>=104&&power>=40&&(!best||power>best.power))best={x,power};
    }
    return best?.x;
  };
  const roof:CasterScan[]=[];
  for(const factor of [1.18,1.04,.91,.82]){
    const y=Math.round(cy-r*factor);
    if(y>=rim.y)continue;
    const a=select(y,rim.left!,-1),b=select(y,rim.right!,1);
    if(a!==undefined&&b!==undefined&&b-a>=r&&b-a<=rim.right!-rim.left!+3)roof.push({y,left:a,right:b});
  }
  return roof.length>=2?[...roof,...visible]:visible;
}

/** The camera uses the cabinet alone. Wheel pixels cannot change the lens or the measured body. */
async function calibratePhotoCasterView(bytes:Buffer,guess:readonly Vec2[],body:Body) {
  if(guess.length!==4||body.lift<30||body.lift>130)return;
  const raw=await sharp(bytes,{limitInputPixels:40_000_000}).rotate().greyscale().raw().toBuffer({resolveWithObject:true});
  const image={data:raw.data,width:raw.info.width,height:raw.info.height};
  return calibrateCasterRaster(image,guess,body);
}

async function calibrateCasterRaster(image:Raster,guess:readonly Vec2[],body:Body):Promise<{image:Raster;view?:Camera}> {
  const frame=outline(image,guess,body);
  if(!frame)return {image};
  let view=await camera(image,frame,body);
  const corner=view&&rearCorner(image,view,body);
  if(corner)view=await camera(image,frame,body,corner)??view;
  return {image,view};
}

export async function readCasterView(bytes:Buffer,guess:readonly Vec2[],body:Body):Promise<VisibleCasterView|undefined> {
  const calibrated=await calibratePhotoCasterView(bytes,guess,body);
  if(!calibrated?.view)return;
  const {image,view}=calibrated;
  const left=observeCasterWheel(image,view,body,0),right=observeCasterWheel(image,view,body,1);
  return left&&right&&left.length>=4&&right.length>=4?{camera:view,wheels:[left,right]}:undefined;
}

function frontGuideFromSupportLanes(guide:MountedCasterGuide) {
  const [a,b,c,d]=guide.front;
  const [left,right]=guide.wheels.map(({bounds:[l,t,r]})=>[(l+r)/2,t]);
  const gap=(right[0]-left[0])*.13;
  const bottom:[Vec2,Vec2]=[[left[0]-gap,left[1]],[right[0]+gap,right[1]]];
  const lateral=Math.abs(bottom[0][0]-d[0])+Math.abs(bottom[1][0]-c[0]);
  if(lateral<(c[0]-d[0])*.08||lateral>(c[0]-d[0])*.75)return;
  // These are coarse seeds for an optical search. Wheel pixels do not enter the PnP.
  return [
    [bottom[0][0]+a[0]-d[0],a[1]], [bottom[1][0]+b[0]-c[0],b[1]],
    bottom[1],bottom[0],
  ] as Vec2[];
}

/** A guided view still needs a pixel-backed front, two distinct support lanes and visible placement evidence. */
export async function readGuidedCasterView(bytes:Buffer,guide:MountedCasterGuide,body:Body):Promise<
  {view:VisibleCasterView}|{reason:'frame'|'wheels'|'occluded-placement'|'grid-placement'}> {
  if(guide.supportSurface==='grid'&&guide.wheels.some(wheel=>wheel.attachment!=='clear'))
    return {reason:'grid-placement'};
  const calibrated=await calibratePhotoCasterView(bytes,guide.front,body);
  if(!calibrated)return {reason:'frame'};
  const {image}=calibrated;
  if(guide.wheels.some(wheel=>wheel.rubber!=='clear'||wheel.floor!=='clear'&&wheel.attachment!=='clear'))
    return {reason:'occluded-placement'};
  function sideAgrees(view:Camera) {
    if(guide.visibleSide!=='left'&&guide.visibleSide!=='right')return true;
    const edge=guide.visibleSide==='left'?0:1;
    const back=view.project([edge===0?0:body.width,body.lift+body.height,body.depth]);
    return !!back&&(back[0]-view.frame[edge][0])*(edge===0?-1:1)>=2;
  }
  const paired=(rows:CasterScan[]|undefined)=>rows?.filter(row=>row.left!==undefined&&row.right!==undefined).length??0;
  const read=(view:Camera|undefined):VisibleCasterView|undefined=>{
    if(!view||!sideAgrees(view))return;
    const left=observeCasterWheel(image,view,body,0,guide.wheels[0].bounds);
    const right=observeCasterWheel(image,view,body,1,guide.wheels[1].bounds);
    if(left&&right&&paired(left)>=4&&paired(right)>=4)return {camera:view,wheels:[left,right]};
  };
  const observed=read(calibrated.view);
  if(observed)return {view:observed};
  const alternate=frontGuideFromSupportLanes(guide);
  const corrected=alternate&&await calibrateCasterRaster(image,alternate,body);
  const reread=read(corrected?.view);
  return reread?{view:reread}:{reason:calibrated.view||corrected?.view?'wheels':'frame'};
}
