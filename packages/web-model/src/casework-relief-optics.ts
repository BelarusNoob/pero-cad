import sharp from 'sharp';
import type { ProfiledFront } from './casework-front-relief.js';

type Rect = [number,number,number,number];
type Image = { pixels:Buffer; width:number; height:number };
const median=(values:number[])=>values.sort((a,b)=>a-b)[Math.floor(values.length/2)];
type Point=[number,number];
type RepeatedFront=Pick<ProfiledFront,'count'|'arrangement'>;

/** Register the top and underside of a frontal row before counting its nested edges. */
export async function registerReliefPlane(original:Buffer, pixels:readonly Point[], source:{width:number;height:number}):Promise<Point[]|undefined> {
  const {data,info}=await sharp(original,{limitInputPixels:40_000_000}).rotate().resize({width:1100,height:950,fit:'inside',withoutEnlargement:true})
    .greyscale().raw().toBuffer({resolveWithObject:true});
  const points=pixels.map(([x,y]):Point=>[x*info.width/source.width,y*info.height/source.height]);
  const [a,b,c,d]=points, left=(a[0]+d[0])/2,right=(b[0]+c[0])/2, width=right-left, center=(left+right)/2;
  const top=(a[1]+b[1])/2,bottom=(c[1]+d[1])/2, span=bottom-top;
  if(width<55||span<25)return;
  const at=(x:number,y:number)=>data[y*info.width+x];
  const search=(guess:number, incline:number)=>{
    let best:{at:number;slope:number;score:number}|undefined;
    const stride=Math.max(2,Math.floor(width/65));
    for(let pivot=Math.round(guess-span*.34);pivot<=guess+span*.34;pivot++)
      for(let angle=incline-.34;angle<=incline+.34;angle+=.011){
        const values:number[]=[];
        for(let x=Math.ceil(left+width*.065);x<right-width*.065;x+=stride){
          const y=Math.round(pivot+angle*(x-center));
          if(y<4||y>=info.height-4)continue;
          values.push((at(x,y+2)+at(x,y+3)-at(x,y-2)-at(x,y-3))/2);
        }
        if(values.length<15)continue;
        const change=median(values), agreement=values.filter(value=>Math.sign(change)*value>=9).length/values.length;
        if(Math.abs(change)<25||agreement<.78)continue;
        const score=Math.abs(change)*agreement/(1+Math.abs(pivot-guess)/span*.32);
        if(!best||score>best.score)best={at:pivot,slope:angle,score};
      }
    return best;
  };
  const roof=search(top,(b[1]-a[1])/width), floor=search(bottom,(c[1]-d[1])/width);
  if(!roof||!floor||floor.at-roof.at<span*.48||floor.at-roof.at>span*1.40||Math.abs(roof.slope-floor.slope)>.22)return;
  const aligned=points.map(([x],index):Point=>{
    const edge=index<2?roof:floor;
    return [x*source.width/info.width,(edge.at+edge.slope*(x-center))*source.height/info.height];
  });
  if(aligned[3][1]-aligned[0][1]<span*.27||aligned[2][1]-aligned[1][1]<span*.27)return;
  return aligned;
}

function bands(image:Image,cell:Rect,axis:0|1,low:number,high:number,crossLow:number,crossHigh:number) {
  const start=cell[axis], span=cell[axis+2]-start, cross=axis===0?1:0;
  const spanAcross=cell[cross+2]-cell[cross], from=cell[cross]+spanAcross*crossLow, to=cell[cross]+spanAcross*crossHigh;
  const step=Math.max(1,Math.floor(spanAcross/130)), D=Math.max(1,Math.min(3,Math.round(span*.011)));
  const read=(x:number,y:number)=>axis===0?image.pixels[y*image.width+x]:image.pixels[x*image.width+y];
  const peaks:{offset:number;strength:number}[]=[];
  for(let at=Math.ceil(start+span*low);at<=Math.floor(start+span*high);at++) {
    if(at-D<start||at+D>=start+span)continue;
    const values:number[]=[];
    for(let crossAt=Math.ceil(from);crossAt<to;crossAt+=step)values.push(read(at+D,crossAt)-read(at-D,crossAt));
    if(!values.length)continue;
    const center=median(values);
    if(Math.abs(center)<(axis===1?11:8)||values.filter(value=>Math.sign(center)*value>=5).length<values.length*.76)continue;
    peaks.push({offset:at-start,strength:Math.abs(center)});
  }
  const accepted:typeof peaks=[];
  const minGap=axis===1?span*.063:Math.min(span*.047,spanAcross*.067);
  for(const peak of peaks.sort((a,b)=>b.strength-a.strength))
    if(accepted.every(mark=>Math.abs(mark.offset-peak.offset)>=minGap))accepted.push(peak);
  return accepted.sort((a,b)=>a.offset-b.offset);
}

async function reliefImage(rectified:Buffer):Promise<Image> {
  const {data,info}=await sharp(rectified,{limitInputPixels:4_000_000}).resize({width:900,height:900,fit:'inside'}).greyscale()
    .raw().toBuffer({resolveWithObject:true});
  return {pixels:data,width:info.width,height:info.height};
}

function readReliefLanes(image:Image,profile:RepeatedFront) {
  if(profile.count<2||profile.count>6)return;
  const horizontal=profile.arrangement==='x', size=horizontal?image.width:image.height;
  const length=size/profile.count;
  const found:{rings:number;inset:number;pitch:number}[]=[];
  for(let i=0;i<profile.count;i++){
    const from=Math.round(i*length),to=Math.round((i+1)*length);
    const cell:Rect=horizontal?[from,0,to,image.height]:[0,from,image.width,to];
    const h=cell[3]-cell[1], w=cell[2]-cell[0];
    if(Math.min(w,h)<85)return;
    const upper=bands(image,cell,1,.075,.485,.16,.84), lower=bands(image,cell,1,.545,.92,.16,.84);
    const count=Math.min(upper.length,lower.length);
    if(count<2||count>6||Math.abs(upper.length-lower.length)>1)return;
    const strongest=(marks:typeof upper)=>marks.sort((a,b)=>b.strength-a.strength).slice(0,count).sort((a,b)=>a.offset-b.offset);
    const tops=strongest(upper), bottoms=strongest(lower).reverse();
    const centers=tops.map((mark,index)=>(mark.offset+bottoms[index].offset)/2);
    if(Math.max(...centers)-Math.min(...centers)>h*.09||bottoms.at(-1)!.offset-tops.at(-1)!.offset<h*.10)return;
    const sides=[bands(image,cell,0,.033,.32,.28,.73),bands(image,cell,0,.68,.967,.28,.73)];
    if(sides.every(side=>side.length<Math.max(2,count-1)))return;
    const shorter=Math.min(w,h);
    const inset=(tops[0].offset+h-bottoms[0].offset)/(2*shorter);
    const pitch=(tops.at(-1)!.offset-tops[0].offset+bottoms[0].offset-bottoms.at(-1)!.offset)/(2*(count-1)*shorter);
    found.push({rings:count,inset,pitch});
  }
  return found.every(row=>row.rings===found[0].rings)?found:undefined;
}

/** Confirm coherent horizontal marks on opposite sides of every equivalent rectangular leaf. */
export async function measuredReliefRings(rectified:Buffer, profile:ProfiledFront):Promise<number|undefined> {
  if(profile.count<2||profile.count>6)return;
  return readReliefLanes(await reliefImage(rectified),profile)?.[0].rings;
}

function independentSeams(image:Image,profile:RepeatedFront) {
  const axis=profile.arrangement==='x'?0:1;
  const span=axis===0?image.width:image.height, cross=axis===0?image.height:image.width;
  const leaf=span/profile.count, radius=Math.max(3,Math.min(9,Math.round(leaf*.018)));
  const pixels=(at:number,y:number)=>axis===0?image.pixels[y*image.width+at]:image.pixels[at*image.width+y];
  // A decorative vertical belt also makes a narrow dark line. It must not
  // count as a joint unless the line reaches the two margins of the face.
  const sectors=[[.025,.125],[.36,.64],[.875,.975]];
  const seams:number[]=[];
  for(let i=1;i<profile.count;i++){
    const target=leaf*i, search=leaf*.19;
    let top:{position:number;score:number}|undefined;
    for(let at=Math.round(target-search);at<=target+search;at++)for(const skew of [-.045,-.0225,0,.0225,.045]){
      const contrasts:number[]=[];
      for(const [lo,hi] of sectors){
        const values=Array.from({length:15},(_,sample)=>{
          const fraction=lo+(hi-lo)*(sample+.5)/15;
          const x=Math.round(at+(fraction-.5)*cross*skew),y=Math.round(fraction*(cross-1));
          const middle=pixels(x,y),left=pixels(x-radius,y),right=pixels(x+radius,y);
          return Math.min(left,right)-middle;
        });
        if(values.filter(value=>value>=5).length<9)break;
        contrasts.push(median(values));
      }
      if(contrasts.length!==sectors.length)continue;
      const score=median(contrasts)/(1+Math.abs(at-target)/leaf);
      if(!top||score>top.score)top={position:at/span,score};
    }
    if(!top)return;
    seams.push(top.position);
  }
  return seams;
}

/** Both the join between leaves and the nested contours must be independently visible. */
export async function measuredRepeatedRelief(rectified:Buffer,profile:RepeatedFront) {
  if(profile.count<2||profile.count>6)return;
  const image=await reliefImage(rectified), lanes=readReliefLanes(image,profile);
  if(!lanes)return;
  const seams=independentSeams(image,profile);
  if(!seams)return;
  const insets=lanes.map(lane=>lane.inset), pitches=lanes.map(lane=>lane.pitch);
  const agree=(values:number[])=>Math.max(...values)-Math.min(...values)<=.038&&values.every(value=>value>.035&&value<.32);
  return {rings:lanes[0].rings,seams,...(agree(insets)&&{insetRatio:median(insets)}),
    ...(agree(pitches)&&{stepRatio:median(pitches)})};
}
