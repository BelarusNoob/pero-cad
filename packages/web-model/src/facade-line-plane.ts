import {createRequire} from 'node:module';
import sharp from 'sharp';
import type * as OpenCV from '@techstark/opencv-js';

const require=createRequire(import.meta.url);
let ready: Promise<{cv:typeof OpenCV}>|undefined;
export function openCv() {
  if(!ready)ready=new Promise<{cv:typeof OpenCV}>((resolve,reject)=>{
    const cv=require('@techstark/opencv-js') as typeof OpenCV & {onRuntimeInitialized:()=>void;onAbort?:(reason:unknown)=>void};
    if(typeof cv.Mat==='function'){resolve({cv});return;}
    const timer=setTimeout(()=>reject(Error('OpenCV initialization timed out.')),5000);
    cv.onAbort=()=>{clearTimeout(timer);reject(Error('OpenCV could not initialize.'));};
    cv.onRuntimeInitialized=()=>{clearTimeout(timer);resolve({cv});};
  }).catch(error=>{ready=undefined;throw error;});
  return ready;
}
type Point=[number,number];
type Line={l:number;r:number;y:number;slope:number;len:number};
const median=(v:number[])=>[...v].sort((a,b)=>a-b)[Math.floor(v.length/2)];
const clamp=(n:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,n));

/** A snap to a source-resolution pyramid keeps small annotation jitter from changing the Hough accumulator. */
export function facadeSearchWindow(box:readonly number[]) {
  const w=box[2]-box[0],h=box[3]-box[1];
  let tile=125;
  while(tile>1 && tile*1.5>Math.min(w,h))tile/=2;
  const span=(n:number)=>Math.min(1000,Math.ceil(n*1.0625/tile)*tile);
  const mid=(a:number,b:number)=>Math.round((a+b)/(2*tile))*tile;
  const width=span(w),height=span(h),l=clamp(mid(box[0],box[2])-width/2,0,1000-width),
    t=clamp(mid(box[1],box[3])-height/2,0,1000-height);
  return [l,t,l+width,t+height];
}

/** OpenCV's projective transform retains the measured four-corner correspondence of the source photograph. */
export async function rectifyMeasuredFace(image:Buffer,normalized:Point[]) {
  if(normalized.length!==4 || normalized.some(p=>p.some(n=>!Number.isFinite(n))))return;
  const {cv}=await openCv();
  const {data,info}=await sharp(image,{limitInputPixels:40_000_000}).rotate().resize({width:1600,height:1600,fit:'inside',withoutEnlargement:true})
    .removeAlpha().toColourspace('srgb').raw().toBuffer({resolveWithObject:true});
  const quad=normalized.map(([x,y])=>[x*(info.width-1)/1000,y*(info.height-1)/1000]);
  const edge=(i:number,j:number)=>Math.hypot(quad[i][0]-quad[j][0],quad[i][1]-quad[j][1]);
  const w=(edge(0,1)+edge(2,3))*.5,h=(edge(0,3)+edge(1,2))*.5;
  if(w<20||h<12)return;
  const factor=Math.min(3,1000/Math.max(w,h)), W=Math.round(w*factor),H=Math.round(h*factor);
  const source=cv.matFromArray(info.height,info.width,cv.CV_8UC3,data),out=new cv.Mat();
  const from=cv.matFromArray(4,1,cv.CV_32FC2,quad.flat()),to=cv.matFromArray(4,1,cv.CV_32FC2,[0,0,W-1,0,W-1,H-1,0,H-1]);
  const transform=cv.getPerspectiveTransform(from,to);
  try {
    cv.warpPerspective(source,out,transform,new cv.Size(W,H),cv.INTER_LINEAR,cv.BORDER_REPLICATE);
    return await sharp(Buffer.from(out.data),{raw:{width:W,height:H,channels:3}}).png().toBuffer();
  } finally{transform.delete();to.delete();from.delete();out.delete();source.delete();}
}

/** Find the physical front plane inside the wider silhouette of an obliquely photographed carcase. */
export async function facadeLinePlanes(image:Buffer, sourceBox:readonly number[], sourceSize:{width:number;height:number},
  guide?:Point[]):Promise<Point[][]> {
  const initialized=await openCv().catch(()=>undefined);
  if(!initialized)return [];
  const {cv}=initialized;
  const raw=await sharp(image,{limitInputPixels:40_000_000}).rotate().resize({width:1000,height:1000,fit:'inside',withoutEnlargement:true})
    .greyscale().raw().toBuffer({resolveWithObject:true});
  const {width,height}=raw.info;
  const box=sourceBox.map((n,i)=>n*(i%2?height:width)/1000),w=box[2]-box[0],h=box[3]-box[1];
  if(w<65||h<30)return [];
  const x0=clamp(Math.floor(box[0]-w*.06),0,width-1), y0=clamp(Math.floor(box[1]-h*.08),0,height-1);
  const x1=clamp(Math.ceil(box[2]+w*.06),x0+1,width), y1=clamp(Math.ceil(box[3]+h*.08),y0+1,height);
  const src=cv.matFromArray(height,width,cv.CV_8UC1,raw.data),roi=src.roi(new cv.Rect(x0,y0,x1-x0,y1-y0));
  const equal=new cv.Mat(), edges=new cv.Mat(), segments=new cv.Mat();
  const enhancement=new cv.CLAHE(2.0,new cv.Size(8,8));
  const midX=(box[0]+box[2])/2, lines:Line[]=[];
  try{
    enhancement.apply(roi,equal);cv.Canny(equal,edges,25,72,3,false);
    cv.HoughLinesP(edges,segments,1,Math.PI/360,Math.max(12,Math.round(w*.048)),Math.max(14,w*.075),Math.max(2,w*.016));
    for(let i=0;i<segments.data32S.length;i+=4){
      const [x,y,X,Y]=[segments.data32S[i]+x0,segments.data32S[i+1]+y0,segments.data32S[i+2]+x0,segments.data32S[i+3]+y0];
      const len=Math.abs(X-x), slope=(Y-y)/(X-x);
      if(len>=w*.19&&Math.abs(slope)<.73)lines.push({l:Math.min(x,X),r:Math.max(x,X),y:y+(midX-x)*slope,slope,len});
    }
  }finally{enhancement.delete();segments.delete();edges.delete();equal.delete();roi.delete();src.delete();}
  const strong=lines.filter(z=>z.len>w*.32);
  if(strong.length<3)return [];
  const slope=median(strong.map(z=>z.slope));
  const lane=lines.filter(z=>Math.abs(z.slope-slope)<.105 && z.y>box[1]+h*.12 && z.y<box[3]-.02*h);
  const left=lane.filter(z=>z.l<box[0]+w*.4).map(z=>z.l),right=lane.filter(z=>z.r>box[0]+w*.8).map(z=>z.r);
  if(left.length<2||right.length<1)return [];
  function cluster(nums:number[],which:'left'|'right'){
    const radius=Math.max(3,w*.072), sorted=[...nums].sort((a,b)=>a-b);
    const bands=sorted.map(x=>sorted.filter(p=>p>=x && p<=x+radius)).sort((a,b)=>b.length-a.length);
    const best=bands[0];
    const outward=which==='left'?best[0]:best.at(-1)!;
    return [outward,median(best)];
  }
  const xs=cluster(left,'left'), xe=cluster(right,'right');
  const lefts=[xs[0],xs[0]-w*.018,xs[1]-w*.03], rights=[xe[0],xe[0],xe[1]+w*.008];
  const sy=height/sourceSize.height,sx=width/sourceSize.width;
  const topGuess=guide?((guide[0][1]+guide[1][1])/2)*sy:box[1]+h*.22;
  const bottomGuess=guide?((guide[2][1]+guide[3][1])/2)*sy:box[3]-h*.12;
  const ys=lane.filter(z=>z.len>w*.42).map(z=>z.y).sort((a,b)=>a-b);
  if(ys.length<2)return [];
  const top=ys[Math.floor(ys.length*.17)], bottom=ys[Math.floor((ys.length-1)*.93)];
  return lefts.flatMap((l,i)=>{
    const r=rights[i];if(r-l<w*.45)return [];
    const yT=clamp(top,topGuess-h*.26,topGuess+h*.26), yB=clamp(bottom,bottomGuess-h*.26,bottomGuess+h*.26);
    if(yB-yT<h*.22)return [];
    const project=(x:number,y:number):Point=>[x/sx,(y+slope*(x-midX))/sy];
    return [[project(l,yT),project(r,yT),project(r,yB),project(l,yB)]];
  });
}
