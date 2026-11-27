import sharp from 'sharp';
import type { PhotoDimensionPerception, PhotoQuad } from './photo-dimension-perception.js';

type Box=[number,number,number,number];
type Axis=0|1;
type Raster={data:Buffer;width:number;height:number};
type Point=[number,number];
const middle=(list:number[])=>list.sort((a,b)=>a-b)[Math.floor(list.length/2)];
const axisOf=(side:number):Axis=>side%2===0?0:1;
const span=(box:Box,axis:Axis)=>box[axis+2]-box[axis];
const width=(frame:Box)=>span(frame,0),height=(frame:Box)=>span(frame,1);

function reader(p:Raster,axis:Axis){
  return (at:number,along:number)=>{
    const x=Math.round(axis===0?at:along),y=Math.round(axis===1?at:along);
    const i=(y*p.width+x)*3;
    return .213*p.data[i]+.715*p.data[i+1]+.072*p.data[i+2];
  };
}

/** A cabinet perimeter crosses the face and terminates joints running towards it.
 * This rejects a neighbouring floor seam and a groove continuing across the candidate. */
function perimeter(p:Raster,frame:Box,side:number,separateJoints=false):number|undefined{
  const axis=axisOf(side), cross:Axis=axis===0?1:0, direction=side<2?1:-1;
  const dimension=axis===0?p.width:p.height, across=cross===0?p.width:p.height;
  const at=frame[side], length=span(frame,axis), coverage=span(frame,cross), light=reader(p,axis);
  if(at<4||at>dimension-4||coverage<75||length<85)return;
  const start=Math.max(6,frame[cross]+coverage*.025),end=Math.min(across-7,frame[cross+2]-coverage*.025);
  if(end-start<65)return;
  const measurements:{at:number;strength:number}[]=[];
  for(let pos=Math.max(5,Math.floor(at-length*.105));pos<=Math.min(dimension-6,Math.ceil(at+length*.105));pos++){
    const sections:number[]=[];
    for(let i=0;i<12;i++){
      const segment:number[]=[];
      for(let j=1;j<=5;j++){
        const across=start+(end-start)*(i+j/6)/12;
        const before=(light(pos-2,across)+light(pos-4,across))/2,after=(light(pos+2,across)+light(pos+4,across))/2;
        segment.push(Math.max(Math.abs(after-before),(before+after)/2-light(pos,across)));
      }
      sections.push(middle(segment));
    }
    sections.sort((a,b)=>a-b);
    if(sections[2]<4||sections.filter(v=>v>=5).length<9)continue;
    const strength=sections[2]+sections[6]+.35*sections.reduce((n,v)=>n+Math.min(v,64),0)/sections.length;
    if(strength>=18)measurements.push({at:pos,strength});
  }
  // A construction edge must also be supported by a perpendicular joint on
  // the inside which does not extend into the photographed background.
  const support=(pos:number)=>{
    const edge=(row:number,col:number)=>Math.max(Math.abs(light(row,col-3)-light(row,col+3)),
      .5*(light(row,col-3)+light(row,col+3))-light(row,col));
    const near=Math.max(6,Math.min(20,length*.018));
    // When checking an inconsistent quadrilateral, require joints to end
    // close to the candidate rim. Distant inside samples would also match a
    // moulding immediately beyond the real side. The roof can have a thin rim.
    const offsets=separateJoints?(axis===0?[2,4,7]:[4,8,12]):[1,1.5,2,2.5].map(f=>Math.round(near*f));
    if(offsets.some(d=>pos-direction*d<1||pos-direction*d>=dimension||pos+direction*d<1||pos+direction*d>=dimension))return false;
    const beyond=separateJoints?[9,14,20].filter(d=>pos-direction*d>=1&&pos-direction*d<dimension):[];
    if(separateJoints&&beyond.length<2)return false;
    let first:number|undefined;
    for(let col=Math.ceil(start);col<=end;col+=Math.max(1,Math.floor(coverage/360))){
      const interior=middle(offsets.map(d=>edge(pos+direction*d,col)));
      if(interior<12)continue;
      const outside=middle(offsets.map(d=>edge(pos-direction*d,col)));
      // A trim can hide the line at the nearest exterior samples. Verify
      // that it also disappears on the visible surface beyond the trim.
      const exterior=beyond.length?Math.max(outside,middle(beyond.map(d=>edge(pos-direction*d,col)))):outside;
      if(interior-exterior<=8||exterior>=interior*.58)continue;
      if(!separateJoints||first!==undefined&&col-first>=coverage*.14)return true;
      first??=col;
    }
    return false;
  };
  measurements.sort((a,b)=>b.strength-a.strength||Math.abs(a.at-at)-Math.abs(b.at-at));
  const best=measurements.find(m=>support(m.at));
  if(!best)return;
  const rim=Math.max(4,length*.012);
  if(separateJoints&&measurements.some(m=>m.strength>=best.strength*.78&&Math.abs(m.at-best.at)>rim&&support(m.at)))return;
  const neighbors=measurements.filter(m=>m.strength>=best.strength*.52&&Math.abs(m.at-best.at)<=rim&&support(m.at));
  return (direction>0?Math.min:Math.max)(...neighbors.map(v=>v.at));
}

function confirmedFrontalFrame(p:Raster,frame:Box,sideCropped:boolean,floor:boolean) {
  if(!floor||width(frame)<90||height(frame)<140)return;
  const leftClipped=sideCropped&&frame[0]<4,rightClipped=sideCropped&&frame[2]>p.width-4;
  if(leftClipped&&rightClipped)return;
  const bounds:Box=[...frame];
  for(const side of [0,1,2,3]){
    if(side===0&&leftClipped||side===2&&rightClipped)continue;
    const observed=perimeter(p,frame,side,true);
    if(observed===undefined)return;
    bounds[side]=observed;
  }
  if(width(bounds)<width(frame)*.8||height(bounds)<height(frame)*.8)return;
  return {bounds,cropped:sideCropped};
}

/** Recover only the visible width when both ends of a tall face continue to a cropped flank. */
function cropBoundary(p:Raster,frame:Box,side:0|2) {
  const left=side===0, edge=left?0:p.width-1, inward=left?1:-1;
  const inset=Math.abs(frame[side]-edge);
  if(inset<4||inset>Math.min(45,width(frame)*.075))return;
  const light=reader(p,1);
  const reach=Math.min(23,Math.max(5,height(frame)*.021));
  const margin=[1,2,4,6].filter(off=>off<inset).map(off=>edge+off*inward);
  const face=[5,9,14,20].map(off=>frame[side]+off*inward);
  let sameSurface=0;
  for(let i=0;i<16;i++){
    const y=frame[1]+height(frame)*(.13+.68*i/15);
    if(Math.abs(middle(margin.map(x=>light(y,x)))-middle(face.map(x=>light(y,x))))<=20)sameSurface++;
  }
  if(sameSurface<12)return;
  const runsThrough=(hint:number)=>{
    for(let y=Math.max(4,Math.ceil(hint-reach));y<=Math.min(p.height-5,hint+reach);y++){
      const contrast=(columns:number[])=>middle(columns.map(x=>{
        const a=(light(y-3,x)+light(y-2,x))/2,b=(light(y+2,x)+light(y+3,x))/2;
        return Math.max(Math.abs(a-b),(a+b)/2-light(y,x));
      }));
      if(contrast(margin)>=9&&contrast(face)>=13)return true;
    }
    return false;
  };
  return runsThrough(frame[1])&&runsThrough(frame[3])?edge:undefined;
}

function calibrated(p:Raster,frame:Box,faces:{bbox:Box}[],floor:boolean) {
  if(faces.length<2||width(frame)<90||height(frame)<140)return;
  const next:Box=[...frame];
  for(const side of [0,1,2,3]){
    if(side===3&&!floor)continue;
    next[side]=perimeter(p,frame,side)??frame[side];
  }
  let cropped=false;
  for(const side of [0,2] as const)if(next[side]===frame[side]){
    const boundary=cropBoundary(p,next,side);
    if(boundary!==undefined){next[side]=boundary;cropped=true;}
  }
  if(width(next)<width(frame)*.8||height(next)<height(frame)*.8)return;
  return {bounds:next,cropped};
}

function fitted(box:Box,frame:Box,measured:Box,faces:readonly Box[]):Box{
  const result:Box=[...box];
  for(const side of [0,1,2,3]){
    if(frame[side]===measured[side])continue;
    const axis=axisOf(side),cross:Axis=axis===0?1:0,dir=side<2?1:-1;
    const size=span(frame,axis),reach=size*.105;
    if(Math.abs(box[side]-frame[side])>reach&&Math.abs(box[side]-measured[side])>reach)continue;
    // Only a terminal leaf shares the envelope. A shelf line one bay up, for
    // example, keeps its own image coordinate even when the floor is remeasured.
    if(faces.some(other=>other!==box&&dir*(box[side]-other[side])>reach*.2&&
      Math.min(other[cross+2],box[cross+2])-Math.max(other[cross],box[cross])>.55*span(box,cross)))continue;
    const nominalGap=Math.max(0,Math.min(size*.012,dir*(box[side]-frame[side])));
    const actualGap=dir*(box[side]-measured[side]);
    if(actualGap>=0 && actualGap<size*.015)continue;
    result[side]=Math.round(measured[side]+dir*nominalGap);
  }
  return width(result)>0&&height(result)>0?result:box;
}

function quadBox(quad:PhotoQuad):Box {
  const x=quad.map(p=>p[0]),y=quad.map(p=>p[1]);
  return [Math.min(...x),Math.min(...y),Math.max(...x),Math.max(...y)];
}

/** Correct a near-frontal, signed-height photograph in its own pixel frame.
 * A side at the image margin remains cropped. Hidden cabinet width is never extrapolated here. */
export async function calibrateCabinetPhoto(observation:PhotoDimensionPerception,bytes:Buffer,size:{width:number;height:number},allowFloor=true){
  if(observation.kind!=='cabinet'||!observation.cabinet||observation.cabinet.faces.length<2||observation.overview.pose!=='front')return observation;
  const view=observation.overview,quad=view.quad,original=quadBox(quad);
  const transverseSkew=Math.max(Math.abs(quad[0][1]-quad[1][1]),Math.abs(quad[3][1]-quad[2][1]));
  if(view.framing==='partial'||transverseSkew>width(original)*.14||
    Math.abs(quad[0][0]-quad[3][0])>height(original)*.04||Math.abs(quad[1][0]-quad[2][0])>height(original)*.04)return observation;
  const disagreeingCorners=transverseSkew>width(original)*.045;
  const image=await sharp(bytes,{limitInputPixels:40_000_000}).rotate().resize({width:1200,height:1200,fit:'inside',withoutEnlargement:true})
    .flatten({background:'white'}).removeAlpha().toColourspace('srgb').raw().toBuffer({resolveWithObject:true});
  const p={data:image.data,width:image.info.width,height:image.info.height};
  const scale:Point=[p.width/size.width,p.height/size.height];
  const frame=original.map((v,i)=>v*scale[axisOf(i)]) as Box;
  const support=observation.cabinet.mounting?.support;
  const floor=allowFloor&&(!support||support==='unknown'||support==='floor');
  const candidate=disagreeingCorners ? confirmedFrontalFrame(p,frame,view.framing==='side-cropped',floor) :
    calibrated(p,frame,observation.cabinet.faces,floor);
  if(!candidate)return observation;
  const measured=candidate.bounds.map((v,i)=>Math.round(v/scale[axisOf(i)])) as Box;
  if(!disagreeingCorners&&original.every((n,i)=>Math.abs(n-measured[i])<=1))return observation;
  const next=structuredClone(observation);
  if(candidate.cropped&&view.framing==='full')next.overview.framing='side-cropped';
  const boxes=next.cabinet!.faces.map(f=>f.bbox);
  const fits=next.cabinet!.faces.map(face=>({face,original:face.bbox,updated:fitted(face.bbox,original,measured,boxes)}));
  for(const {face,updated} of fits)face.bbox=updated;
  for(const pocket of next.cabinet!.pockets??[]){
    if(pocket.evidence==='brief')continue;
    const hot=fits.find(v=>v.face.kind==='open'&&v.original.every((x,i)=>Math.abs(x-pocket.opening[i])<span(v.original,axisOf(i))*.09));
    if(!hot)continue;
    for(const box of [pocket.opening,pocket.back,pocket.wallFront]){
      if(!box)continue;
      const moved=box.map((v,i)=>Math.abs(v-hot.original[i])<span(hot.original,axisOf(i))*.09?
        Math.max(0,v+hot.updated[i]-hot.original[i]):v) as Box;
      if(width(moved)>0&&height(moved)>0)for(const i of [0,1,2,3])box[i]=moved[i];
    }
  }
  for(const [i,pt] of next.overview.quad.entries()){
    const x=i===0||i===3?0:2,y=i<2?1:3;
    if(disagreeingCorners||measured[x]!==original[x])pt[0]=measured[x];
    if(disagreeingCorners||measured[y]!==original[y])pt[1]=measured[y];
  }
  for(const edge of next.productEdges??[]){
    if(edge.image!==view.image||edge.projection!=='front-parallel'||edge.axis==='depth')continue;
    const axis:Axis=edge.axis==='width'?0:1;
    const [low,high]=edge.from[axis]<edge.to[axis]?[edge.from,edge.to]:[edge.to,edge.from];
    if(Math.abs(low[axis]-original[axis])<span(original,axis)*.06&&Math.abs(high[axis]-original[axis+2])<span(original,axis)*.06){
      low[axis]=measured[axis];high[axis]=measured[axis+2];
    }
  }
  return next;
}
