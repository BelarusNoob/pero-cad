import sharp from 'sharp';
import { readCaseworkTopologyFeedback } from './casework-feedback.js';
import { discardDisplacedProjectingPulls } from './casework-pull-localization.js';
import { drawerTopSketchNote, readConstructionInstructions } from './construction-evidence.js';
import { hasSpecifiedHookCount } from './fast-appearance-hooks.js';
import { pairedDoorProjection } from './fast-door-pair-witness.js';
import type { FastPerception } from './fast-perception.js';
import type { SourceNote } from './reference-context.js';
import { verifiedReferenceCounts } from './reference-intent.js';
import { specifiedStorageInventory } from './storage-inventory.js';

type Block = FastPerception['blocks'][number];
type Face = Block['faces'][number];
type Accessory = FastPerception['accessories'][number];
export type TopologyBox = Face['bbox'];
export type TopologyRaster = { data:Buffer; width:number; height:number };
export const provisionalFixedBandBasis='По фото видны полосы между двумя открытыми отделениями. Для эскиза приняты неподвижными.';
type Box = TopologyBox;
const w = (box:Box) => box[2]-box[0];
const h = (box:Box) => box[3]-box[1];
const area = (box:Box) => w(box)*h(box);
const overlapX = (a:Box,b:Box) => Math.max(0,Math.min(a[2],b[2])-Math.max(a[0],b[0]));
const center = (box:Box) => [(box[0]+box[2])/2,(box[1]+box[3])/2] as const;
const union = (boxes:Box[]):Box => [Math.min(...boxes.map(b=>b[0])),Math.min(...boxes.map(b=>b[1])),Math.max(...boxes.map(b=>b[2])),Math.max(...boxes.map(b=>b[3]))];
const px = (box:Box,p:TopologyRaster) => box.map((v,i)=>Math.round(v*(i%2?p.height:p.width)/1000)) as Box;
const normalized = (box:Box,p:TopologyRaster) => box.map((v,i)=>Math.min(1000,Math.max(0,Math.round(v*1000/(i%2?p.height:p.width))))) as Box;
const light = (p:TopologyRaster,x:number,y:number) => {
  const at=(y*p.width+x)*3;
  return (p.data[at]+p.data[at+1]+p.data[at+2])/3;
};

export async function caseworkTopologyRaster(image: Buffer): Promise<TopologyRaster> {
  const raster=await sharp(image,{limitInputPixels:40_000_000}).rotate().resize({width:1500,height:1300,fit:'inside',withoutEnlargement:true})
    .removeAlpha().toColourspace('srgb').raw().toBuffer({resolveWithObject:true});
  return { data:raster.data,width:raster.info.width,height:raster.info.height };
}

function horizontalSeams(p:TopologyRaster, box:Box, lo:number, hi:number) {
  const out:{y:number;strength:number}[]=[];
  const from=Math.max(0,Math.round(box[0]+w(box)*.12)),to=Math.min(p.width,Math.round(box[2]-w(box)*.12));
  if(to-from<16)return out;
  for(let y=Math.max(4,Math.ceil(lo));y<=Math.min(p.height-5,Math.floor(hi));y++){
    let occupied=0, n=0, sum=0;
    for(let x=from;x<to;x+=Math.max(2,Math.floor((to-from)/65))){
      const a=(light(p,x,y-3)+light(p,x,y-2))/2,b=(light(p,x,y+2)+light(p,x,y+3))/2;
      const step=Math.max(Math.abs(a-b),(Math.min(a,b)-light(p,x,y))*1.35);
      if(step>=12)occupied++;
      sum+=Math.min(85,step);n++;
    }
    if(occupied/n>=.64&&sum/n>=13)out.push({y,strength:sum/n*occupied/n});
  }
  const maxima:typeof out=[];
  for(const mark of out.sort((a,b)=>b.strength-a.strength))if(maxima.every(other=>Math.abs(mark.y-other.y)>Math.max(5,p.height*.005)))maxima.push(mark);
  return maxima.sort((a,b)=>a.y-b.y);
}

/** A known upper leaf has its own lower edge where the photograph enters the darker open bay. */
export function refineDoorAboveOpening(block:Block,p:TopologyRaster,authored:string) {
  if(block.dimensions?.topTierMm!==undefined || specifiedUpperTreatment(authored) ||
    /(?:антресол|верхн\p{L}*\s+(?:секци|створк|дверц|фасад))\p{L}*[^.;!?\n]{0,35}\d+(?:[.,]\d+)?\s*(?:мм|см|mm|cm)(?!\p{L})/iu.test(authored))return;
  const body=px(block.bbox,p),limit=Math.max(4,Math.min(18,h(body)*.018));
  const median=(values:number[])=>values.sort((a,b)=>a-b)[Math.floor(values.length/2)];
  for(const door of block.faces.filter(face=>face.kind==='door'&&(face.count??1)===1)){
    const upper=px(door.bbox,p);
    if(Math.abs(upper[1]-body[1])>h(body)*.075 || h(upper)<h(body)*.085 || h(upper)>h(body)*.48)continue;
    const neighbors=block.faces.filter(face=>face.kind==='open'&&(face.count??1)===1).map(face=>({face,box:px(face.bbox,p)}))
      .filter(({box})=>Math.abs(box[1]-upper[3])<=limit && h(box)>=h(body)*.12 && overlapX(box,upper)>=.85*Math.max(w(box),w(upper)));
    if(neighbors.length!==1)continue;
    const [{face,box}]=neighbors, left=Math.max(upper[0],box[0]),right=Math.min(upper[2],box[2]);
    const start=left+(right-left)*.13, section=(right-left)*.74/3, expected=(upper[3]+box[1])/2;
    if(section<8)continue;
    const from=Math.max(7,Math.ceil(expected-limit)),to=Math.min(p.height-8,Math.floor(expected+limit));
    if(from>=to)continue;
    const marks=[0,1,2].map(i=>{
      const columns=Array.from({length:13},(_,j)=>Math.round(start+(i+(j+.5)/13)*section));
      const profile=Array.from({length:to-from+15},(_,j)=>median(columns.map(x=>light(p,x,from-7+j))));
      const levels=(at:number, offsets:number[])=>offsets.reduce((sum,d)=>sum+profile[at-from+7+d],0)/offsets.length;
      const candidates=Array.from({length:to-from+1},(_,j)=>{
        const y=from+j, before=levels(y,[-6,-5,-4]),after=levels(y,[5,6,7]),step=before-after;
        const first=levels(y,[0]),second=levels(y,[1]),drop=first-second,half=(before+after)/2;
        return step>=25&&drop>=15&&drop>=step*.32&&first>=half&&second<=half?
          {y:y+.5+(first-half)/drop,drop}:undefined;
      }).flatMap(candidate=>candidate?[candidate]:[]).sort((a,b)=>b.drop-a.drop);
      const [first]=candidates;
      return first&&!candidates.slice(1).some(other=>Math.abs(other.y-first.y)>2&&other.drop>=first.drop*.82)?first.y:undefined;
    });
    if(marks.some(y=>y===undefined))continue;
    const levels=marks as number[];
    if(Math.max(...levels)-Math.min(...levels)>1.25)continue;
    const edge=Math.round(levels.reduce((sum,y)=>sum+y,0)/levels.length*1000/p.height);
    door.bbox=[door.bbox[0],door.bbox[1],door.bbox[2],edge];
    face.bbox=[face.bbox[0],edge,face.bbox[2],face.bbox[3]];
  }
}

type OpeningAxis=0|1;
const spanAlong=(box:Box,axis:OpeningAxis)=>box[axis+2]-box[axis];

/** A board shows opposite contrast on either side of a narrow strip in the opening. */
function openingDividers(p:TopologyRaster, box:Box, axis:OpeningAxis, count:number) {
  const along=spanAlong(box,axis), across=spanAlong(box,(1-axis) as OpeningAxis);
  if(along<27||across<23)return [];
  const half=Math.min(11,Math.round(along*.065),Math.floor(along/Math.max(count*3,5)));
  const radii=[1,2,3,4,6,8,11].filter(r=>r<=half);
  const frame=axis===0?p.width:p.height, side=axis===0?p.height:p.width;
  const from=Math.max(0,Math.ceil(box[1-axis]+across*.13)),to=Math.min(side,Math.floor(box[3-axis]-across*.13));
  const minCell=Math.max(7,Math.min(along*.17,along/Math.max(count*2.7,4)));
  const lightAt=(pos:number,cross:number)=>axis===0?light(p,pos,cross):light(p,cross,pos);
  const marks:{at:number;strength:number}[]=[];
  for(let at=Math.max(half+3,Math.ceil(box[axis]+minCell));at<=Math.min(frame-half-4,box[axis+2]-minCell);at++){
    let best=0;
    for(const r of radii){
      let above=0,below=0,strong=0,n=0;
      for(let x=from;x<to;x+=Math.max(2,Math.floor((to-from)/64))){
        const center=(lightAt(at,x)+lightAt(at-1,x))/2;
        const a=center-(lightAt(at-r-1,x)+lightAt(at-r-2,x))/2;
        const b=center-(lightAt(at+r+1,x)+lightAt(at+r+2,x))/2;
        if(a>15&&b>15){above++;strong+=Math.min(70,a,b);}
        if(a< -15&&b< -15){below++;strong+=Math.min(70,-a,-b);}
        n++;
      }
      if(n&&Math.max(above,below)/n>=.75)best=Math.max(best,strong/n/(1+r*.03));
    }
    if(best>=24)marks.push({at,strength:best});
  }
  const distinct:typeof marks=[];
  const separation=Math.max(6,Math.min(along*.075,along/(Math.max(2,count)*2.9)));
  for(const mark of marks.sort((a,b)=>b.strength-a.strength))if(distinct.every(other=>Math.abs(other.at-mark.at)>separation))distinct.push(mark);
  return distinct.sort((a,b)=>a.at-b.at);
}

const faceCells = (group:Face,axis:OpeningAxis,coordinates:number[]) => {
  const cuts=[group.bbox[axis],...coordinates,group.bbox[axis+2]];
  return cuts.slice(1).map((ending,i):Face=>{
    const bbox=[...group.bbox] as Box;
    bbox[axis]=cuts[i];bbox[axis+2]=ending;
    return {...group,bbox,count:undefined,repeat:undefined,openingCell:true};
  });
};

function describesOpenRun(group:Box, cell:Box, axis:OpeningAxis) {
  const cross=(1-axis) as OpeningAxis, lane=spanAlong(group,cross), margin=Math.max(3,spanAlong(group,axis)*.055);
  return Math.abs(group[cross]-cell[cross])<=lane*.18 && Math.abs(group[cross+2]-cell[cross+2])<=lane*.18 &&
    cell[axis]>=group[axis]-margin&&cell[axis+2]<=group[axis+2]+margin&&spanAlong(cell,axis)<spanAlong(group,axis)*.91;
}

function completeOpenCells(group:Face, faces:Face[], axis:OpeningAxis) {
  const cells=faces.filter(f=>f!==group&&f.kind==='open'&&(f.count??1)===1&&describesOpenRun(group.bbox,f.bbox,axis))
    .sort((a,b)=>a.bbox[axis]-b.bbox[axis]);
  if(cells.length<2)return [];
  const extent=spanAlong(group.bbox,axis), tolerance=Math.max(4,extent*.075);
  return Math.abs(cells[0].bbox[axis]-group.bbox[axis])<=tolerance&&
    Math.abs(cells.at(-1)!.bbox[axis+2]-group.bbox[axis+2])<=tolerance&&
    cells.every((face,i)=>!i||Math.abs(face.bbox[axis]-cells[i-1].bbox[axis+2])<=tolerance)?cells:[];
}

function markAdjacentOpenCells(faces:Face[],p:TopologyRaster) {
  const cells=faces.filter(face=>face.kind==='open'&&(face.count??1)===1);
  for(const [i,face] of cells.entries())for(const next of cells.slice(i+1)){
    if(face.openingCell&&next.openingCell)continue;
    for(const axis of [0,1] as const){
      const packed=union([face.bbox,next.bbox]);
      if(!describesOpenRun(packed,face.bbox,axis)||!describesOpenRun(packed,next.bbox,axis))continue;
      const [a,b]=[face.bbox,next.bbox].sort((left,right)=>left[axis]-right[axis]);
      const mid=(a[axis+2]+b[axis])/2, scale=axis===0?p.width:p.height;
      const tolerance=Math.max(4,Math.min(spanAlong(a,axis),spanAlong(b,axis))*.145);
      if(Math.abs(b[axis]-a[axis+2])>tolerance)continue;
      if(openingDividers(p,px(packed,p),axis,2).some(mark=>Math.abs(mark.at*1000/scale-mid)<=tolerance)){
        face.openingCell=true;next.openingCell=true;
        break;
      }
    }
  }
}

/** Resolve grouped openings in their own frame before constructing shelves or lining. */
export function normalizePhotoOpenings(block:Block,p:TopologyRaster) {
  const original=block.faces, remove=new Set<Face>(), replacements=new Map<Face,Face[]>();
  const cellMarks=(box:Box,count:number,axis:OpeningAxis)=>openingDividers(p,px(box,p),axis,count);
  for(const group of original){
    if(group.kind!=='open'||remove.has(group))continue;
    const axes=[0,1] as const;
    const detailed=axes.map(axis=>completeOpenCells(group,original,axis)).filter(cells=>cells.length>0);
    if(detailed.length===1){
      remove.add(group);
      detailed[0].forEach(face=>{face.openingCell=true;});
      continue;
    }
    const count=group.count??1;
    if(count<2||count>24)continue;
    const decoded=axes.map(axis=>({axis,marks:cellMarks(group.bbox,count,axis)})).filter(option=>option.marks.length>0);
    const sign=group.repeat==='x'?0:group.repeat==='y'?1:undefined;
    const elected=decoded.length===1?decoded[0]:decoded.find(option=>option.axis===sign);
    if(!elected||elected.marks.length>=24)continue;
    const {axis,marks}=elected, size=axis===0?p.width:p.height;
    const cuts=[...new Set(marks.map(item=>Math.round(item.at*1000/size)))].filter(at=>at>group.bbox[axis]&&at<group.bbox[axis+2]);
    if(!cuts.length)continue;
    const cells=faceCells(group,axis,cuts);
    replacements.set(group,cells);
    for(const duplicate of original){
      if(duplicate===group||duplicate.kind!=='open'||(duplicate.count??1)!==1||!describesOpenRun(group.bbox,duplicate.bbox,axis))continue;
      if(cells.some(cell=>Math.abs(cell.bbox[axis]-duplicate.bbox[axis])<=spanAlong(cell.bbox,axis)*.22&&
          Math.abs(cell.bbox[axis+2]-duplicate.bbox[axis+2])<=spanAlong(cell.bbox,axis)*.22))remove.add(duplicate);
    }
  }
  const assembled=original.flatMap(face=>remove.has(face)?[]:replacements.get(face)??[face]);
  block.faces=assembled.filter((face,i)=>face.kind!=='open'||!assembled.slice(0,i).some(earlier=>earlier.kind==='open'&&
    earlier.count===face.count&&earlier.repeat===face.repeat&&earlier.bbox.every((value,axis)=>value===face.bbox[axis])));
  markAdjacentOpenCells(block.faces,p);
}

const orderedFaces=(a:Face,b:Face)=>a.bbox[1]-b.bbox[1]||a.bbox[0]-b.bbox[0]||a.bbox[3]-b.bbox[3]||a.bbox[2]-b.bbox[2]||a.kind.localeCompare(b.kind);

function facadeSlotAxis(brief:string) {
  const clauses=brief.split(/[.;!?\n]/u).filter(part=>/двер|створк|фасад|drawer|door/iu.test(part));
  const y=clauses.some(part=>/(?:одн\p{L}*\s+над\s+друг\p{L}*|вертикальн\p{L}*\s+ряд|в\s+одн\p{L}*\s+колонн\p{L}*)/iu.test(part));
  const x=clauses.some(part=>/(?:бок\s+о\s+бок|в\s+одн\p{L}*\s+горизонтальн\p{L}*\s+ряд|\bside\s+by\s+side\b)/iu.test(part));
  return x!==y?(x?'x':'y'):undefined;
}

function gridCrossesLeaves(p:TopologyRaster,region:Box,cuts:number[][]) {
  return ([0,1] as const).every(axis=>{
    const cross=(1-axis) as OpeningAxis, boundaries=[region[cross],...cuts[cross],region[cross+2]];
    return boundaries.slice(1).every((end,i)=>{
      const section=[...region] as Box;
      section[cross]=boundaries[i];section[cross+2]=end;
      const marks=openingDividers(p,section,axis,cuts[axis].length+1);
      return cuts[axis].every(cut=>marks.some(mark=>Math.abs(mark.at-cut)<=3));
    });
  });
}

function facadeCuts(face:Face,p:TopologyRaster,requiredAxis?:'x'|'y',signedCount?:number): Box[] | undefined {
  const count=face.count??1;
  if(count<2||count>24)return;
  const region=px(face.bbox,p);
  const observed=([0,1] as const).map(axis=>openingDividers(p,region,axis,count).map(mark=>mark.at));
  const stops=observed.map((marks,axis)=>marks.map(at=>Math.round(at*1000/(axis===0?p.width:p.height))));
  const [vertical,horizontal]=stops, complete=stops.map(axis=>axis.length===count-1);
  const slots=(vertical.length+1)*(horizontal.length+1);
  const grid=!requiredAxis&&vertical.length>0&&horizontal.length>0;
  const mayRecoverMore=grid&&(face.kind==='door'||face.kind==='mirror')&&signedCount===undefined&&slots>count&&slots<=24&&
    gridCrossesLeaves(p,region,observed);
  let xs:number[]=[],ys:number[]=[];
  const only=requiredAxis??face.repeat;
  if(grid&&(slots===count||mayRecoverMore)){xs=vertical;ys=horizontal;}
  else if(complete[0]&&requiredAxis!=='y'&&(!complete[1]||only==='x'))xs=vertical;
  else if(complete[1]&&requiredAxis!=='x'&&(!complete[0]||only==='y'))ys=horizontal;
  else return;
  const [l,t,r,b]=face.bbox, x=[l,...xs,r], y=[t,...ys,b];
  const boxes:Box[]=y.slice(1).flatMap((bottom,j)=>x.slice(1).map((right,i):Box=>[x[i],y[j],right,bottom]));
  if(boxes.some(candidate=>w(candidate)<=1||h(candidate)<=1))return;
  return boxes;
}

const overlapArea=(a:Box,b:Box)=>overlapX(a,b)*Math.max(0,Math.min(a[3],b[3])-Math.max(a[1],b[1]));
const coverage=(a:Box,b:Box)=>overlapArea(a,b)/Math.max(area(a),area(b));

function localizedPulls(group:Face,boxes:Box[]) {
  const pull=group.pull;
  if(!pull)return boxes.map(()=>undefined);
  if(!pull.bbox)return pull.evidence==='brief'?undefined:boxes.map(()=>undefined);
  const source=pull.bbox;
  const candidates=boxes.map((box,i)=>{
    const clipped:Box=[Math.max(box[0],source[0]),Math.max(box[1],source[1]),Math.min(box[2],source[2]),Math.min(box[3],source[3])];
    return {clipped,i,ratio:w(clipped)>0&&h(clipped)>0?area(clipped)/area(source):0};
  });
  const whole=candidates.find(candidate=>candidate.ratio>=.80);
  if(whole)return boxes.map((_,i)=>i===whole.i?{...pull,bbox:whole.clipped}:undefined);
  if(pull.evidence==='brief')return;
  // A shared outline can be passed to the optical milling check as a hint. It is not evidence of two actual pulls.
  if(pull.kind==='recessed'&&pull.milling!=='face-groove'&&candidates.filter(c=>c.ratio>=.17).length===2)
    return candidates.map(c=>c.ratio>=.17?{...pull,bbox:c.clipped,milling:'uncertain' as const,openEdge:undefined}:undefined);
  return boxes.map(()=>undefined);
}

function alignFacadeSeams(faces:Face[],p:TopologyRaster,axis?:'x'|'y') {
  const single=faces.filter(face=>face.kind!=='open'&&(face.count??1)===1).sort(orderedFaces);
  const updates=new Map<Face,Map<number,number[]>>();
  const propose=(face:Face,edge:number,value:number)=>{
    const edges=updates.get(face)??new Map<number,number[]>();
    const positions=edges.get(edge)??[];
    positions.push(value);edges.set(edge,positions);updates.set(face,edges);
  };
  for(const [i,first] of single.entries())for(const second of single.slice(i+1)){
    if(first.kind!==second.kind)continue;
    for(const selected of [0,1] as const){
      if(axis&&(first.kind==='door'||first.kind==='mirror')&&(selected===0?'x':'y')!==axis)continue;
      const frame=union([first.bbox,second.bbox]);
      if(!describesOpenRun(frame,first.bbox,selected)||!describesOpenRun(frame,second.bbox,selected))continue;
      const [a,b]=[first,second].sort((left,right)=>left.bbox[selected]-right.bbox[selected]);
      const nearby=Math.max(4,Math.min(spanAlong(a.bbox,selected),spanAlong(b.bbox,selected))*.13);
      if(Math.abs(b.bbox[selected]-a.bbox[selected+2])>nearby)continue;
      const mid=(a.bbox[selected+2]+b.bbox[selected])/2, size=selected===0?p.width:p.height;
      const optical=openingDividers(p,px(frame,p),selected,2).map(mark=>Math.round(mark.at*1000/size)).filter(v=>Math.abs(v-mid)<=nearby);
      if(optical.length!==1)continue;
      propose(a,selected+2,optical[0]);propose(b,selected,optical[0]);
    }
  }
  for(const [face,edges] of updates){
    const bbox=[...face.bbox] as Box;
    for(const [edge,positions] of edges)if(Math.max(...positions)-Math.min(...positions)<=2)
      bbox[edge]=Math.round(positions.reduce((a,b)=>a+b,0)/positions.length);
    const pull=face.pull?.evidence==='brief'?face.pull.bbox:undefined;
    if(w(bbox)>1&&h(bbox)>1&&(!pull||pull.every((n,i)=>i<2?n>=bbox[i]-2:n<=bbox[i]+2)))face.bbox=bbox;
  }
}

function discardPartialDoorViews(block:Block,p:TopologyRaster,signedCount?:number) {
  const original=block.faces, absorbed=new Set<Face>();
  const total=original.reduce((sum,face)=>sum+(['door','mirror'].includes(face.kind)?face.count??1:0),0);
  // A detail crop may label the same tall leaf again from its handle to its bottom.
  // Keep an actual shorter door if a horizontal joint exists at its distinct end.
  for (const fragment of original.filter(f=>['door','mirror'].includes(f.kind) && (f.count??1)===1 && f.pull?.evidence!=='brief')) {
    if(signedCount!==undefined&&total-absorbed.size<=signedCount)break;
    const parents=original.filter(full=>full!==fragment && full.kind===fragment.kind && (full.count??1)===1 &&
      h(fragment.bbox)<h(full.bbox)*.85 && overlapX(fragment.bbox,full.bbox)>=.91*Math.max(w(full.bbox),w(fragment.bbox)) &&
      overlapArea(fragment.bbox,full.bbox)>=.95*area(fragment.bbox));
    if(parents.length!==1)continue;
    const [parent]=parents, sameTop=Math.abs(fragment.bbox[1]-parent.bbox[1])<.035*h(parent.bbox),
      sameBottom=Math.abs(fragment.bbox[3]-parent.bbox[3])<.035*h(parent.bbox);
    if(sameTop===sameBottom)continue;
    const crop=px(fragment.bbox,p), edge=crop[sameTop?3:1], radius=Math.max(3,h(px(parent.bbox,p))*.012);
    if(horizontalSeams(p,crop,edge-radius,edge+radius).some(mark=>mark.strength>=26))continue;
    if(!parent.pull && fragment.pull?.bbox)parent.pull=fragment.pull;
    absorbed.add(fragment);
  }
  if(absorbed.size)block.faces=original.filter(face=>!absorbed.has(face));
}

/** Use the same independent leaves for role and handle checks irrespective of the model's grouping. */
export function normalizePhotoFacadeLeaves(block:Block,p:TopologyRaster,brief:string,signedCount=verifiedReferenceCounts(brief).doors) {
  discardPartialDoorViews(block,p,signedCount);
  const original=[...block.faces].sort(orderedFaces), absorbed=new Set<Face>(), slots:Face[]=[];
  const axis=facadeSlotAxis(brief);
  for(const group of original.filter(f=>f.kind!=='open'&&(f.count??1)>1).sort((a,b)=>area(b.bbox)-area(a.bbox)||(b.count??1)-(a.count??1)||orderedFaces(a,b))){
    if(absorbed.has(group))continue;
    const nested=slots.filter(leaf=>leaf.kind===group.kind&&overlapArea(leaf.bbox,group.bbox)>=area(leaf.bbox)*.87);
    if(nested.length>1&&group.pull?.evidence!=='brief'&&nested.reduce((n,leaf)=>n+overlapArea(leaf.bbox,group.bbox),0)>=area(group.bbox)*.92){
      const found=localizedPulls(group,nested.map(f=>f.bbox));
      nested.forEach((leaf,i)=>{leaf.pull??=found?.[i];});
      absorbed.add(group);
      continue;
    }
    const boxes=facadeCuts(group,p,group.kind==='door'||group.kind==='mirror'?axis:undefined,signedCount);
    if(!boxes)continue;
    const pulls=localizedPulls(group,boxes);
    if(!pulls)continue;
    const children=original.filter(candidate=>!absorbed.has(candidate)&&candidate!==group&&candidate.kind===group.kind&&(candidate.count??1)===1);
    const matches=boxes.map(bbox=>children.filter(candidate=>coverage(candidate.bbox,bbox)>=.73));
    if(matches.some(similar=>similar.filter(candidate=>candidate.pull?.evidence==='brief').length>1))continue;
    for(const [i,bbox] of boxes.entries()){
      const similar=matches[i];
      const signed=similar.filter(candidate=>candidate.pull?.evidence==='brief');
      const existing=signed.length===1?signed[0]:similar.sort((a,b)=>coverage(b.bbox,bbox)-coverage(a.bbox,bbox)||orderedFaces(a,b))[0];
      if(existing)for(const item of similar)absorbed.add(item);
      slots.push({...group,...existing,bbox,count:undefined,repeat:undefined,finish:existing?.finish??group.finish,pull:existing?.pull??pulls[i]});
    }
    absorbed.add(group);
    // A second envelope for the very same group is not another closing.
    for(const envelope of original)if(envelope.kind===group.kind&&coverage(envelope.bbox,group.bbox)>=.94&&
      envelope.pull?.evidence!=='brief')absorbed.add(envelope);
  }
  block.faces=[...original.filter(face=>!absorbed.has(face)),...slots].sort(orderedFaces);
  alignFacadeSeams(block.faces,p,axis);
}

function sideReveals(p:TopologyRaster, box:Box, x0:number, tolerance:number) {
  const reach=Math.max(4,Math.round(w(box)*tolerance)), top=Math.round(box[1]+h(box)*.12), bottom=Math.round(box[3]-h(box)*.10);
  const edges:number[]=[];
  for(let x=Math.max(4,x0-reach);x<=Math.min(p.width-5,x0+reach);x++){
    let sum=0, covered=0, n=0;
    for(let y=Math.max(0,top);y<=Math.min(p.height-1,bottom);y+=3){
      const a=(light(p,x-3,y)+light(p,x-2,y))/2,b=(light(p,x+2,y)+light(p,x+3,y))/2;
      const score=Math.max(Math.abs(a-b),(Math.min(a,b)-light(p,x,y))*1.25);
      sum+=Math.min(80,score);n++;if(score>=16)covered++;
    }
    if(n&&covered/n>=.71&&sum/n>=23)edges.push(x);
  }
  return edges;
}

function upperRoof(p:TopologyRaster, box:Box) {
  if(h(box)<40||w(box)<32)return false;
  const edge=Math.max(6,h(box)*.075);
  return horizontalSeams(p,box,box[1]-edge,box[1]+edge).some(row=>row.strength>=26);
}

function clearUpperLeaf(p:TopologyRaster, box:Box, hasClosedFace:boolean) {
  const tolerance=hasClosedFace ? .16 : .08;
  return upperRoof(p,box)&&sideReveals(p,box,box[0],tolerance).length>0&&sideReveals(p,box,box[2],tolerance).length>0;
}

function stationaryClosure(text: string) {
  const fixed = /неподвижн\p{L}*|стационарн\p{L}*|намертво|фальш[- ]?панел\p{L}*|без\s+открыван\p{L}*|не\s+(?:(?:будет|должн\p{L}*)\s+)?открыва\p{L}*|\bfixed\s+(?:panel|screen)\b/iu;
  const fixture = /фиксированн\p{L}*\s+(?:(?:верхн|декоративн|нижн)\p{L}*\s+){0,2}(?:панел|планк|экран|наклад|полотн)|(?:панел|наклад|экран|полотн)\p{L}*\s+(?:зафиксирован|закрепл[её]н)/iu;
  return (fixed.test(text)||fixture.test(text)) &&
    !/(?:не|вместо|убери)\s+(?:неподвижн|стационарн|фальш[- ]?панел)/iu.test(text);
}

function authoredStationaryFace(face: Face, block: Block, declarations: readonly string[]) {
  if (stationaryClosure(face.basis ?? '')) return true;
  const [x] = center(face.bbox), [left,top,right,bottom] = block.bbox;
  return declarations.some(line => {
    const leftSide = /(?:слева|лев\p{L}*\s+(?:фасад|полотн|панел|секци|отсек))/iu.test(line);
    const rightSide = /(?:справа|прав\p{L}*\s+(?:фасад|полотн|панел|секци|отсек))/iu.test(line);
    if (leftSide !== rightSide && (leftSide ? x > (left+right)/2 : x < (left+right)/2)) return false;
    if (/верхн|вверху|сверху|антресол/iu.test(line)) return face.bbox[1] < top + h(block.bbox)*.16;
    if (/нижн|внизу|снизу|обувниц/iu.test(line)) return face.bbox[1] > bottom - h(block.bbox)*.38;
    return true;
  });
}

/** Opacity is a finish. Opposite projecting grips and a persistent joint are evidence for separate closures. */
function observedOperablePairs(block: Block, p: TopologyRaster, authored: string) {
  const declarations = authored.split(/[.;!?\n]/u).filter(line=>{
    if(/\b(?:no|without)\s+(?:operable\s+)?doors\b|(?:^|[,—]\s*)без\s+(?:распашн\p{L}*\s+)?(?:двер|створ)|(?:двер|створ)\p{L}*\s+не\s+нужн/iu.test(line.trim()))
      return true;
    if(!/(?:панел|фасад|полотн|наклад|экран|фальш|\bpanel\b|\bscreen\b)/iu.test(line)||!stationaryClosure(line))return false;
    return !readCaseworkTopologyFeedback(line).fronts.some(change=>change.from==='drawer'&&change.to==='fixed');
  });
  const eligible = block.faces.filter(face=>['fixed','door'].includes(face.kind) && (face.count??1)===1 &&
    h(face.bbox)>h(block.bbox)*.39 && !authoredStationaryFace(face,block,declarations)).sort((a,b)=>a.bbox[0]-b.bbox[0]);
  const proven: {faces:[Face, Face]; pulls:[Box, Box]}[] = [];
  for (const [index, left] of eligible.entries()) for (const right of eligible.slice(index+1)) {
    if (left.kind==='door' && right.kind==='door' || left.bbox[0]>=right.bbox[0]) continue;
    const observed=pairedDoorProjection(left.bbox,right.bbox,p);
    if (observed?.joint) proven.push({faces:[left,right],pulls:observed.pulls});
  }
  return proven.filter(pair=>pair.faces.every(face=>proven.filter(candidate=>candidate.faces.includes(face)).length===1));
}

export type FixedDoorPair = [{bbox:Box;pull:Box},{bbox:Box;pull:Box}];
/** An old published fixed face requires explicit approval even when the source photo still resolves its pull. */
export function readFixedDoorPair(block: Block, p: TopologyRaster, authored: string): FixedDoorPair | undefined {
  const pairs=observedOperablePairs(block,p,authored).filter(pair=>pair.faces.every(face=>face.kind==='fixed'));
  if(pairs.length!==1)return;
  const {faces,pulls}=pairs[0];
  return [{bbox:faces[0].bbox,pull:pulls[0]},{bbox:faces[1].bbox,pull:pulls[1]}];
}

function restoreOperableLeaves(layout: FastPerception, p: TopologyRaster, authored: string, expectedDoors?: number) {
  if (!layout.sources.some(source=>source.image===layout.visualImage && source.role==='appearance')) return;
  const count = layout.blocks.flatMap(block=>block.faces).reduce((n,f)=>n+(['door','mirror'].includes(f.kind)?(f.count??1):0),0);
  if (expectedDoors !== undefined && count >= expectedDoors) return;
  const faces=layout.blocks.flatMap(block=>observedOperablePairs(block,p,authored)
    .flatMap(pair=>pair.faces.filter(face=>face.kind==='fixed')));
  if (expectedDoors !== undefined && count+faces.length > expectedDoors) return;
  for (const face of faces) {
    face.kind='door';
    face.basis='Отдельное полотно с собственным накладным захватом по видимому стыку. Петли приняты для эскиза.';
  }
}

/** The edges of an upper slot continue the same bay boundaries as its measured lower leaf. */
function upperSlotFits(p:TopologyRaster, body:Box, upper:Box, lower:Box) {
  if(!upperRoof(p,upper))return false;
  return ([0,2] as const).every(side=>{
    const margin=Math.max(2,w(upper)*.025), imageEdge=side===0?0:p.width;
    if([body,upper,lower].every(box=>Math.abs(box[side]-imageEdge)<=margin))return true;
    const top=sideReveals(p,upper,upper[side],.07), bottom=sideReveals(p,lower,lower[side],.07);
    return top.some(at=>bottom.some(other=>Math.abs(at-other)<=3));
  });
}

export function specifiedUpperTreatment(text:string) {
  return text.split(/[.!?;\n]/u).some(line=>{
    const upper=/верхн|вверху|сверху|антресол/iu.test(line);
    const closedTrim=/(?:панел|планк|наклад|фальш|экран)/iu.test(line)&&stationaryClosure(line);
    const milledSeam=/(?:имитаци|имитир|фрезерован)\p{L}*\s+(?:горизонтальн\p{L}*\s+)?(?:шов|шв|стык)|(?:шов|стык)\s+(?:это\s+|выполн\p{L}*\s+)?(?:паз|фрезеровк)/iu.test(line);
    const continuous=/(?:сплошн|цельн)\p{L}*\s+(?:фасад|двер|створк)\p{L}*[^,]{0,28}(?:во\s+всю|в\s+полн\p{L}*)\s+высот/iu.test(line);
    return continuous||upper&&(closedTrim||milledSeam)||
      /не\s+(?:делай|ставь|добавляй)\s+(?:верхн\p{L}*\s+)?(?:двер|створк|антресол)|без\s+верхн\p{L}*\s+(?:двер|створк|антресол)|верхн\p{L}*[^,.]{0,18}открыт\p{L}*\s+(?:секци|ниш|полк)/iu.test(line);
  });
}

function completeUpperRow(block:Block,p:TopologyRaster) {
  const body=px(block.bbox,p), height=h(body);
  const top=block.faces.filter(face=> ['door','open','fixed'].includes(face.kind)).map(face=>({face,box:px(face.bbox,p)}))
    .filter(({box})=>Math.abs(box[1]-body[1])<height*.085&&h(box)>.115*height&&h(box)<.38*height);
  const niche=block.faces.filter(face=>face.kind==='open').map(face=>({face,box:px(face.bbox,p)}))
    .filter(({box})=>box[1]-body[1]>.115*height&&box[1]-body[1]<.38*height&&h(box)>.23*height);
  const seed=[...top.map(row=>({...row,edge:row.box[3]})),...niche.map(row=>({...row,edge:row.box[1]}))].flatMap(({face,box,edge})=>
    horizontalSeams(p,box,edge-height*.025,edge+height*.023).map(mark=>({face,box,edge,...mark})))
    .sort((a,b)=>b.strength-a.strength)[0];
  if(!seed||seed.strength<28)return;
  const y=Math.round(seed.y*1000/p.height), near=(value:number)=>Math.abs(value-y)<height*1000/p.height*.041;
  const matched=block.faces.filter(face=>face.kind==='door'&&(face.count??1)===1&&face.bbox[3]-y>h(block.bbox)*.42&&
    (near(face.bbox[1])||Math.abs(face.bbox[1]-block.bbox[1])<h(block.bbox)*.065)&&
    horizontalSeams(p,px(face.bbox,p),seed.y-height*.008,seed.y+height*.008).some(mark=>mark.strength>26));
  if(!matched.length)return;
  // An approximate vision box can stop inside an otherwise uninterrupted upper leaf.
  // Check both its proposed boundary and the common physical seam before adding another face.
  for(const row of top) {
    const upper=row.face;
    if(near(upper.bbox[3]) || upper.kind==='open' || Math.abs(row.box[3]-seed.y)>height*.14 ||
        stationaryClosure(upper.basis??'')) continue;
    const owners=matched.filter(lower=>overlapX(lower.bbox,upper.bbox)>.85*Math.max(w(lower.bbox),w(upper.bbox)));
    if(owners.length!==1) continue;
    const corrected:Box=[upper.bbox[0],upper.bbox[1],upper.bbox[2],y];
    const atOriginal=horizontalSeams(p,row.box,row.box[3]-height*.008,row.box[3]+height*.008);
    if(atOriginal.some(mark=>mark.strength>=26) || !upperSlotFits(p,body,px(corrected,p),px(owners[0].bbox,p))) continue;
    upper.bbox=corrected;
    row.box=px(corrected,p);
  }
  const finish=matched.find(face=>!!face.finish)?.finish;
  for(const face of matched){
    const [left,top,right,bottom]=face.bbox;
    const covered=block.faces.some(other=>other!==face&&other.bbox[1]<y-8&&near(other.bbox[3])&&overlapX(other.bbox,face.bbox)>w(face.bbox)*.8);
    face.bbox=[left,y,right,bottom];
    if(!covered)block.faces.push({kind:'door',bbox:[left,near(top)?block.bbox[1]:top,right,y],finish:face.finish,
      basis:'Отдельная верхняя створка по сплошному горизонтальному шву.'});
  }
  for(const row of top.sort((a,b)=>w(a.box)-w(b.box))){
    const face=row.face;
    if(face.kind!=='fixed'&&face.kind!=='open'||!near(face.bbox[3])||
      stationaryClosure(face.basis??''))continue;
    const columns=matched.filter(lower=>overlapX(lower.bbox,face.bbox)>=Math.min(w(lower.bbox),w(face.bbox))*.55);
    if(columns.length){
      if(face.kind!=='fixed')continue;
      const band=union(columns.map(lower=>lower.bbox));
      if(overlapX(band,face.bbox)<Math.max(w(band),w(face.bbox))*.84||
        columns.some(lower=>overlapX(lower.bbox,face.bbox)<w(lower.bbox)*.82))continue;
      const slots=columns.map(lower=>({lower,bbox:[lower.bbox[0],face.bbox[1],lower.bbox[2],y] as Box}));
      if(!slots.every(({lower,bbox})=>upperSlotFits(p,body,px(bbox,p),px(lower.bbox,p))))continue;
      const pulls=localizedPulls(face,slots.map(slot=>slot.bbox));
      if(!pulls)continue;
      const replacements=slots.flatMap(({lower,bbox},index):Face[]=>{
        const alreadyMarked=block.faces.some(other=>other!==face&&other.kind==='door'&&(other.count??1)===1&&near(other.bbox[3])&&
          other.bbox[1]<y-8&&coverage(other.bbox,bbox)>=.81);
        return alreadyMarked?[]:[{...face,kind:'door',bbox,count:undefined,repeat:undefined,pull:pulls[index],finish:face.finish??lower.finish,
          basis:'Отдельная верхняя створка по общему стыку и продолжающимся границам пролёта.'}];
      });
      block.faces=block.faces.filter(other=>other!==face).concat(replacements);
      continue;
    }
    if(!matched.every(lower=>overlapX(lower.bbox,face.bbox)<w(face.bbox)*.12)||!clearUpperLeaf(p,row.box,face.kind==='fixed'))continue;
    const openLabel=face.kind==='open';
    face.kind='door';face.finish=openLabel?(finish??face.finish):(face.finish??finish);
    face.bbox=[face.bbox[0],face.bbox[1],face.bbox[2],y];
    face.basis='Отдельный верхний фасад по замкнутому периметру и общей отметке створок.';
  }
  for(const {face:n} of niche){
    if(!near(n.bbox[1])||!matched.every(face=>overlapX(face.bbox,n.bbox)<w(n.bbox)*.12))continue;
    const cover=block.faces.find(face=>face!==n&&face.bbox[1]<y-8&&near(face.bbox[3])&&overlapX(face.bbox,n.bbox)>w(n.bbox)*.7);
    if(cover){
      if(cover.kind==='door'&&cover.bbox[3]===y)n.bbox=[n.bbox[0],y,n.bbox[2],n.bbox[3]];
      continue;
    }
    n.bbox=[n.bbox[0],y,n.bbox[2],n.bbox[3]];
    block.faces.push({kind:'door',bbox:[n.bbox[0],block.bbox[1],n.bbox[2],y],finish,
      basis:'Отдельная створка над открытой зоной по горизонтальному шву верхнего ряда.'});
  }
}

function excludesTonalDoorProfiles(brief: string) {
  if(readConstructionInstructions(brief).pulls.some(pull=>pull.target!=='drawers'))return true;
  return brief.toLowerCase().replaceAll('ё','е').split(/[.;!?\n]+/u).some(clause=>{
    if(/ящик|\bdrawers?\b/u.test(clause)&&!/двер|створк|\bdoors?\b/u.test(clause))return false;
    const absent=/(?:без|никаких|не\s+(?:нужн|дела|став|добавл|устанавлива|использу|предусматрива)\p{L}*|убер\p{L}*|исключ\p{L}*)\s+(?:никак\p{L}*\s+|люб\p{L}*\s+)?(?:(?:накладн|наружн|выступающ)\p{L}*\s+)?руч(?:ек|к\p{L}*)|руч(?:ек|к\p{L}*)\s+(?:не\s+(?:будет|нужн|став|добавля|устанавлива|предусмотр)\p{L}*|нет)|\b(?:no|without)\s+(?:external\s+)?handles?\b/u;
    const inside=/(?:врезн|встроенн|утоплен|интегрирован|фрезерован)\p{L}*\s+(?:ручк|захват)|(?:ручк|захват)\p{L}*\s+(?:только\s+)?(?:врезн|встроенн|утоплен|интегрирован|фрезерован)\p{L}*|\brecessed\s+(?:handle|pull)/u;
    const push=/(?:от\s+|при\s+)нажати|откр\p{L}*\s+нажати|push[- ]to[- ]open/u;
    return absent.test(clause)||inside.test(clause)&&!/\bwithout\s+recessed|(?:без|не\s+(?:нужн|дела))\p{L}*\s+(?:врезн|встроенн|утоплен|интегрирован|фрезерован)/u.test(clause)||push.test(clause);
  });
}

function hasKnownDoorPull(face: Face) {
  const pull=face.pull;
  return pull?.evidence==='brief'||pull?.kind==='recessed'&& (pull.milling==='face-groove'||pull.milling==='edge-open');
}

const tonalProfile = (bbox:Box):NonNullable<Face['pull']> => ({kind:'bar',form:'projecting',sameFinish:true,bbox,evidence:'visual',
  basis:'Две узкие планки в тон у общего шва. Сечение и вылет приняты для эскиза.'});

function continuousDoorField(p:TopologyRaster,box:Box,cut:number) {
  const view=px(box,p),probe=Math.round(cut*p.height/1000),band=Math.max(4,Math.ceil(h(view)*.021));
  if(probe-band-4<view[1]||probe+band+4>=view[3]||horizontalSeams(p,view,probe-band,probe+band).length)return false;
  // The field agrees on both sides of the alleged boundary, clear of the stile and the pull.
  const stable=[.22,.32,.42,.52,.62,.72,.78].filter(fraction=>{
    const x=Math.round(view[0]+w(view)*fraction);
    const color=(side:number,channel:number)=>[band,band+2,band+4].reduce((sum,dy)=>
      sum+p.data[((probe+side*dy)*p.width+x)*3+channel],0)/3;
    return [0,1,2].every(channel=>Math.abs(color(1,channel)-color(-1,channel))<=12);
  });
  return stable.length>=6;
}

/** A pull can start halfway down a continuous leaf. Its top is only an edge near the shared stile. */
export function readContinuousDoorPair(block:Block,p:TopologyRaster,authored:string) {
  if(facadeSlotAxis(authored)==='y'||excludesTonalDoorProfiles(authored))return;
  const eligible=block.faces.filter(face=>face.kind==='door'&&!hasKnownDoorPull(face)&&!stationaryClosure(face.basis??'')&&
    (!face.pull||face.pull.sameFinish||face.pull.kind==='push'||face.pull.kind==='recessed'&&face.pull.milling==='uncertain'));
  const unrelated=(bbox:Box,owners:readonly Face[])=>block.faces.some(face=>!owners.includes(face)&&
    overlapX(face.bbox,bbox)>.22*w(bbox) &&
    Math.min(face.bbox[3],bbox[3])-Math.max(face.bbox[1],bbox[1])>.04*h(bbox));
  const doors=eligible.filter(face=>(face.count??1)===1);
  const leaves:{before:Face[];bbox:Box;cut?:number}[]=[];
  for(const upper of doors)for(const lower of doors){
    if(upper.bbox[1]>=lower.bbox[1]||upper.bbox[3]>=lower.bbox[3])continue;
    const bbox=union([upper.bbox,lower.bbox]);
    const width=Math.min(w(upper.bbox),w(lower.bbox)),height=h(bbox);
    const gap=lower.bbox[1]-upper.bbox[3];
    if(Math.abs(gap)>height*.027 || Math.abs(upper.bbox[0]-lower.bbox[0])>width*.055 ||
      Math.abs(upper.bbox[2]-lower.bbox[2])>width*.055 ||
      h(upper.bbox)<height*.22||h(lower.bbox)<height*.22 ||
      upper.finish&&lower.finish&&upper.finish!==lower.finish)continue;
    const before=[upper,lower];
    if(unrelated(bbox,before))continue;
    const cut=(upper.bbox[3]+lower.bbox[1])/2;
    if(continuousDoorField(p,bbox,cut))leaves.push({before,bbox,cut});
  }
  for(const face of eligible.filter(face=>face.count===2&&face.repeat==='y')){
    const {bbox}=face,view=px(bbox,p),margin=Math.max(6,h(view)*.065);
    if(unrelated(bbox,[face])||horizontalSeams(p,view,view[1]+margin,view[3]-margin).length)continue;
    leaves.push({before:[face],bbox});
  }
  const pairs=leaves.flatMap(left=>leaves.flatMap(right=>{
    const span=Math.min(h(left.bbox),h(right.bbox));
    if(left.bbox[0]>=right.bbox[0] || left.cut!==undefined&&right.cut!==undefined&&Math.abs(left.cut-right.cut)>.03*span ||
      Math.abs(left.bbox[1]-right.bbox[1])>.027*span)return [];
    const witness=pairedDoorProjection(left.bbox,right.bbox,p);
    if(!witness?.joint || [left,right].some((leaf,i)=>leaf.cut===undefined?
      !continuousDoorField(p,leaf.bbox,witness.pulls[i][1]):Math.abs(leaf.cut-witness.pulls[i][1])>.038*h(leaf.bbox)))return [];
    return [{before:[...left.before,...right.before],after:[left,right].map((leaf,i):Face=>({
      ...leaf.before[0],bbox:leaf.bbox,count:undefined,repeat:undefined,finish:leaf.before[0].finish??leaf.before[1]?.finish,
      pull:tonalProfile(witness.pulls[i]),basis:'Цельная створка: вертикальный стык и накладной профиль различимы, поле непрерывно над и под ручкой.'
    }))}];
  }));
  return pairs.length===1?pairs[0]:undefined;
}

/** A raised tone-on-tone profile needs a separate bright surface and its shadow on each leaf. */
export function photographDoorProfiles(block:Block,p:TopologyRaster,brief:string,selected?:ReadonlySet<Face>): Box[] {
  if(excludesTonalDoorProfiles(brief))return [];
  const doors=block.faces.filter(f=>f.kind==='door'&&(f.count??1)===1).sort((a,b)=>a.bbox[0]-b.bbox[0]);
  const boxes:Box[]=[];
  for(const left of doors) for(const right of doors){
    if(left.bbox[0]>=right.bbox[0]||selected&&!selected.has(left)&&!selected.has(right)||
      hasKnownDoorPull(left)||hasKnownDoorPull(right))continue;
    const measured=pairedDoorProjection(left.bbox,right.bbox,p);
    if(!measured)continue;
    for(const [index,face] of [left,right].entries()){
      if(selected&&!selected.has(face))continue;
      face.pull=tonalProfile(measured.pulls[index]);
      boxes.push(face.bbox);
    }
  }
  return boxes;
}

export function locateRoundFixture(box:Box,p:TopologyRaster,pattern?:'ring'): Box | undefined {
  const b=px(box,p),[cx,cy]=center(b), size=Math.max(w(b),h(b));
  if(size<4||size>Math.min(p.width,p.height)*.12)return;
  let best:{x:number;y:number;r:number;score:number}|undefined;
  const reach=Math.max(3,Math.round(size*.52));
  for(let y=Math.round(cy-reach);y<=cy+reach;y+=2)for(let x=Math.round(cx-reach);x<=cx+reach;x+=2)
    for(let r=Math.max(3,Math.round(size*.21));r<=Math.max(5,size*.78);r++){
      if(x-r-3<0||y-r-3<0||x+r+3>=p.width||y+r+3>=p.height)continue;
      let bright=0,score=0;
      for(let k=0;k<16;k++){
        const angle=k*Math.PI/8,cos=Math.cos(angle),sin=Math.sin(angle);
        const at=(radius:number)=>light(p,Math.round(x+cos*radius),Math.round(y+sin*radius));
        const rim=Math.max(at(r-.7),at(r),at(r+.7)), outer=at(r+3);
        const inner=pattern==='ring'?Math.max(at(r*.46),at(r*.61)):at(r*.61);
        const surroundings=pattern==='ring'?Math.max(inner,outer):(inner+outer)/2;
        if(rim>191 && rim-surroundings>27){bright++;score+=Math.min(100,rim-surroundings);}
      }
      if(bright<13)continue;
      score/=1+(Math.abs(x-cx)+Math.abs(y-cy))*.012;
      if(!best||score>best.score)best={x,y,r,score};
    }
  return best&&normalized([best.x-best.r-1,best.y-best.r-1,best.x+best.r+1,best.y+best.r+1],p);
}

function findRoundWallFixtures(box:Box,p:TopologyRaster): Box[] {
  const opening=px(box,p), breadth=w(opening), height=h(opening);
  // A slightly displaced opening edge can cut through a real rim. Search beyond it while requiring a centre inside.
  const left=Math.max(2,Math.floor(opening[0]-breadth*.08)),right=Math.min(p.width-2,Math.ceil(opening[2]+breadth*.08));
  const top=Math.max(2,Math.ceil(opening[1]+height*.07)),bottom=Math.min(p.height-2,Math.floor(opening[3]-height*.14));
  const stride=right-left, rows=bottom-top;
  if(stride<35||rows<55||stride*rows>1_000_000)return [];
  const visited=new Uint8Array(stride*rows), candidates:Box[]=[];
  const lit=(x:number,y:number)=>light(p,left+x,top+y)>202;
  for(let i=0;i<visited.length;i++){
    if(visited[i])continue;
    const x=i%stride,y=Math.floor(i/stride);
    if(!lit(x,y))continue;
    const queue=[i];visited[i]=1;
    let a=x,b=y,c=x,d=y;
    for(let head=0;head<queue.length;head++){
      const next=queue[head], nx=next%stride, ny=Math.floor(next/stride);
      a=Math.min(a,nx);b=Math.min(b,ny);c=Math.max(c,nx);d=Math.max(d,ny);
      for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){
        const xx=nx+dx,yy=ny+dy,idx=yy*stride+xx;
        if(xx<0||xx>=stride||yy<0||yy>=rows||visited[idx]||!lit(xx,yy))continue;
        visited[idx]=1;queue.push(idx);
      }
    }
    const rw=c-a+1,rh=d-b+1, fill=queue.length/(rw*rh);
    if(Math.min(rw,rh)<7||Math.max(rw,rh)>Math.min(breadth*.28,height*.18)||rw/rh<.66||rw/rh>1.5||fill<.12||fill>.82)continue;
    const known=locateRoundFixture(normalized([left+a,top+b,left+c+1,top+d+1],p),p);
    if(known&&center(known)[0]>box[0]&&center(known)[0]<box[2]&&
      !candidates.some(o=>overlapX(o,known)>w(known)*.65&&Math.abs(center(o)[1]-center(known)[1])<h(known)*.7))candidates.push(known);
  }
  return candidates.sort((a,b)=>a[1]-b[1]||a[0]-b[0]);
}

function insideMarker(box:Box, point:readonly[number,number]) {
  const [x,y]=point;
  return x>=box[0]-5&&x<=box[2]+5&&y>=box[1]-5&&y<=box[3]+5;
}

function explainsHookCount(hook:Accessory, circles:Box[]) {
  const matches=circles.filter(box=>insideMarker(hook.bbox,center(box)));
  if(!matches.length||matches.length!==(hook.count??1))return false;
  const observed=union(matches), marked=hook.bbox;
  // Match both dimensions of the entire group, not every small annotation on the same wall.
  const vertical=Math.min(observed[3],marked[3])-Math.max(observed[1],marked[1]);
  return overlapX(observed,marked)>=Math.max(w(observed),w(marked))*.56&&
    vertical>=Math.max(h(observed),h(marked))*.56;
}

function sameRoundFootprint(marker:Box,fixture:Box) {
  const [x,y]=center(marker),[cx,cy]=center(fixture);
  const vertical=Math.min(marker[3],fixture[3])-Math.max(marker[1],fixture[1]);
  return Math.abs(x-cx)<=w(fixture)*.24 && Math.abs(y-cy)<=h(fixture)*.24 &&
    overlapX(marker,fixture)>=.7*Math.max(w(marker),w(fixture)) && vertical>=.7*Math.max(h(marker),h(fixture));
}

export function fitFixedBand(faces:Face[],p:TopologyRaster, registrationPx=0): boolean {
  if(faces.length<2||faces.length>10||faces.some(f=>(f.count??1)>1))return false;
  const ordered=[...faces].sort((a,b)=>a.bbox[1]-b.bbox[1]);
  const bounds=px(union(ordered.map(f=>f.bbox)),p), span=h(bounds),n=faces.length;
  if(span<36)return false;
  const rise=Math.max(span*.165,registrationPx), fall=Math.max(span*.12,registrationPx);
  const marks=horizontalSeams(p,bounds,bounds[1]-rise,bounds[3]+fall);
  let best:{y:number[];score:number}|undefined;
  for(const start of marks.filter(m=>Math.abs(m.y-bounds[1])<=Math.max(span*.15,registrationPx)))for(const end of marks){
    const step=(end.y-start.y)/n;
    if(step<span/n*.49||step>span/n*1.26)continue;
    if(registrationPx&&Math.abs(end.y-bounds[3])>registrationPx)continue;
    const interior=Array.from({length:n-1},(_,i)=>{
      const expected=start.y+step*(i+1);
      return marks.filter(mark=>Math.abs(mark.y-expected)<Math.max(3,step*.18)).sort((a,b)=>
        b.strength/(1+Math.abs(b.y-expected)) - a.strength/(1+Math.abs(a.y-expected)))[0];
    });
    if(interior.some(mark=>!mark))continue;
    const chosen=[start,...interior,end], y=chosen.map(m=>m.y);
    const regularity=y.slice(1).reduce((s,m,i)=>s+Math.abs((m-y[i])-step)/step,0);
    const score=chosen.reduce((s,m)=>s+Math.min(85,m.strength),0)/(1+regularity*1.2+Math.abs(start.y-bounds[1])/span*.5);
    if(!best||score>best.score)best={y,score};
  }
  if(!best)return false;
  // A narrow shadow gap can produce two equally strong gradients. Its centre
  // is the joint between the panels, irrespective of which gradient came first.
  const y=best.y, centreLines=openingDividers(p,[bounds[0],y[0],bounds[2],y.at(-1)!],1,n);
  if(centreLines.length===n-1){
    for(const [i,joint] of centreLines.entries()){
      const reach=Math.max(3,Math.min(8,(y[i+2]-y[i])*.075));
      if(Math.abs(y[i+1]-joint.at)>reach)continue;
      const local=marks.filter(mark=>Math.abs(mark.y-joint.at)<=reach);
      const peak=Math.max(0,...local.map(mark=>mark.strength));
      if(local.some(mark=>mark.y<joint.at&&mark.strength>=peak*.85) &&
        local.some(mark=>mark.y>joint.at&&mark.strength>=peak*.85))y[i+1]=joint.at;
    }
  }
  ordered.forEach((f,i)=>{f.bbox=[f.bbox[0],Math.round(best!.y[i]*1000/p.height),f.bbox[2],Math.round(best!.y[i+1]*1000/p.height)];});
  return true;
}

function fitDecorativePanels(faces:Face[],p:TopologyRaster, body:Box): Face[] | undefined {
  const frame=union(faces.map(item=>item.bbox));
  const marks=openingDividers(p,px(frame,p),1,faces.length);
  if(marks.length>=faces.length&&marks.length<10&&faces.every(item=>overlapX(frame,item.bbox)>.87*w(frame))){
    const boundaries=[frame[1],...marks.map(mark=>Math.round(mark.at*1000/p.height)),frame[3]];
    const intervals=boundaries.slice(1).map((end,i)=>end-boundaries[i]);
    if(Math.max(...intervals)>0&&Math.min(...intervals)>=Math.max(...intervals)*.56){
      const observed=boundaries.slice(1).map((bottom,i):Face=>{
        const bbox:Box=[frame[0],boundaries[i],frame[2],bottom];
        const prior=[...faces].sort((a,b)=>overlapArea(b.bbox,bbox)-overlapArea(a.bbox,bbox)||orderedFaces(a,b))[0];
        return {...prior,bbox};
      });
      if(fitFixedBand(observed,p))return observed;
    }
  }
  if(fitFixedBand(faces,p))return faces;
  // A slightly misregistered full-body frame can move all boundaries of a short bank together.
  const allowance=Math.min(h(px(frame,p))*.54,h(px(body,p))*.057);
  return fitFixedBand(faces,p,allowance)?faces:undefined;
}

const sameLane=(one:Box,other:Box)=>overlapX(one,other)>=Math.max(w(one),w(other))*.72;

/** A related bank is a continuous vertical run, even when its leaves were given different roles. */
function panelBanks(faces:Face[]) {
  const banks:{original:Face[];leaves:Face[]}[]=[];
  for(const face of [...faces].sort(orderedFaces)){
    const count=face.count??1;
    if(count>1&&(face.repeat!=='y'||count>10))continue;
    const [l,t,r,b]=face.bbox;
    const bank=banks.find(({leaves})=>{
      const prev=leaves.at(-1)!.bbox;
      return sameLane(prev,face.bbox)&&Math.abs(t-prev[3])<=Math.max(3,Math.min(h(prev),(b-t)/count)*.34);
    });
    const leaves=count===1?[face]:Array.from({length:count},(_,i):Face=>{
      const at=(index:number)=>Math.round(t+(b-t)*index/count);
      return {...face,bbox:[l,at(i),r,at(i+1)],count:undefined,repeat:undefined};
    });
    if(bank){bank.original.push(face);bank.leaves.push(...leaves);}
    else banks.push({original:[face],leaves});
  }
  return banks;
}

function openingsAroundBank(block:Block,faces:Face[]) {
  if(faces.length<2)return;
  const band=union(faces.map(face=>face.bbox));
  const typicalHeight=faces.map(face=>h(face.bbox)).sort((a,b)=>a-b)[Math.floor(faces.length/2)];
  // Independent annotations may cross a neighbouring panel edge. Use the local panel height for this tolerance.
  const allowed=Math.max(5,typicalHeight*.76);
  const open=block.faces.filter(face=>face.kind==='open'&&sameLane(face.bbox,band)&&h(face.bbox)>typicalHeight*.70);
  const above=open.filter(face=>Math.abs(face.bbox[3]-band[1])<=allowed&&face.bbox[1]<band[1]-typicalHeight*.55);
  const below=open.filter(face=>Math.abs(face.bbox[1]-band[3])<=allowed&&face.bbox[3]>band[3]+typicalHeight*.55);
  if(above.length===1&&below.length===1)return {above:above[0],below:below[0]};
}

/** Test the observed outside edges and every interior joint; a dark lip at the
 * end of a bank is not enough to imply another full panel. */
function measuredClosedRun(faces:Face[], quantity:number, p:TopologyRaster) {
  const frame=union(faces.map(face=>face.bbox)), raw=px(frame,p);
  if(quantity<2||h(raw)/quantity<9)return;
  const line=(i:number)=>Math.round(frame[1]+h(frame)*i/quantity);
  const candidate=Array.from({length:quantity},(_,i):Face=>{
    const bbox:Box=[frame[0],line(i),frame[2],line(i+1)];
    const prior=[...faces].sort((a,b)=>overlapArea(b.bbox,bbox)-overlapArea(a.bbox,bbox))[0];
    return {...prior,bbox,count:undefined,repeat:undefined};
  });
  if(!fitFixedBand(candidate,p,Math.max(3,h(raw)*.22)))return;
  const measured=candidate.map(face=>px(face.bbox,p));
  const edges=[measured[0][1],...measured.map(box=>box[3])], interval=(edges.at(-1)!-edges[0])/quantity;
  if(edges.at(-1)!-edges[0]<h(raw)*.68)return;
  // Each physical groove has two contrast edges. Count its sustained centre once.
  const joints=openingDividers(p,[raw[0],edges[0],raw[2],edges.at(-1)!],1,quantity);
  if(joints.length!==quantity-1 || joints.some((joint,i)=>Math.abs(joint.at-edges[i+1])>Math.max(3,interval*.18)))return;
  joints.forEach(({at},i)=>{
    const y=Math.round(at*1000/p.height);
    candidate[i].bbox[3]=y;
    candidate[i+1].bbox[1]=y;
  });
  return candidate;
}

type BankOpenings = NonNullable<ReturnType<typeof openingsAroundBank>>;

/** A truncated bank can end on an interior seam. Extend only over the first
 * open cell, with a complete run of visible joints and a separate shelf below. */
function readExtendedBank(block:Block, leaves:Face[], sides:BankOpenings, p:TopologyRaster, requestedCount?:number) {
  if(requestedCount!==undefined&&requestedCount<=leaves.length)return;
  const band=union(leaves.map(face=>face.bbox)), cells=lowerOpenCells(block,band);
  if(cells.length<1||cells.length>2||cells[0]!==sides.below)return;
  const lower=union(cells.map(face=>face.bbox)), raw=px(band,p), opening=px(lower,p), first=px(sides.below.bbox,p);
  const step=h(raw)/leaves.length;
  const maximum=Math.min(raw[3]+step*1.23,first[3]-Math.max(10,step*.22),opening[3]-Math.max(35,w(raw)*.38));
  const matches:Face[][]=[];
  for(const end of horizontalSeams(p,raw,raw[3]+Math.max(4,step*.15),maximum)){
    const bbox=normalized([raw[0],raw[3],raw[2],end.y],p);
    if(block.faces.some(face=>face.kind!=='open'&&overlapArea(face.bbox,bbox)>w(bbox)*3))continue;
    if(readShoeShelfLip(p,[opening[0],end.y,opening[2],opening[3]])===undefined)continue;
    const region:Box=[raw[0],raw[1],raw[2],end.y];
    const joints=openingDividers(p,region,1,Math.max(2,Math.round(h(region)/step)));
    const n=joints.length+1;
    if(n<=leaves.length||n>10||requestedCount!==undefined&&n!==requestedCount)continue;
    const probe=leaves.map((face,i):Face=>i===leaves.length-1?
      {...face,bbox:[face.bbox[0],face.bbox[1],face.bbox[2],bbox[3]]}:face);
    const measured=measuredClosedRun(probe,n,p);
    if(!measured||Math.abs(measured.at(-1)!.bbox[3]-bbox[3])*p.height/1000>Math.max(3,step*.13))continue;
    const top=measured[0].bbox[1], bottom=measured.at(-1)!.bbox[3];
    if((bottom-band[3])*p.height/1000<Math.max(4,step*.15)||top<=sides.above.bbox[1]+2||
      bottom>=sides.below.bbox[3]-8)continue;
    if(!matches.some(prior=>prior.length===n&&prior.every((face,i)=>Math.abs(face.bbox[3]-measured[i].bbox[3])<=3)))
      matches.push(measured);
  }
  return matches.length===1?matches[0]:undefined;
}

function alignBankOpenings(sides:BankOpenings, faces:Face[]) {
  sides.above.bbox=[sides.above.bbox[0],sides.above.bbox[1],sides.above.bbox[2],faces[0].bbox[1]];
  sides.below.bbox=[sides.below.bbox[0],faces.at(-1)!.bbox[3],sides.below.bbox[2],sides.below.bbox[3]];
}

/** Vision may give the count of a complete row on its first individually marked member. */
function reconcileEnumeratedFronts(block:Block,p:TopologyRaster,signedDrawers:number|undefined) {
  for(const kind of ['drawer','fixed'] as const){
    const individual=new Map<Face,Face>();
    for(const face of block.faces.filter(f=>f.kind===kind&&f.repeat!=='x')){
      const leaf={...face,count:undefined,repeat:undefined};
      individual.set(leaf,face);
    }
    for(const {original} of panelBanks([...individual.keys()])){
      const faces=original.map(leaf=>individual.get(leaf)!),n=faces.length;
      if(n<2 || !faces.some(face=>face.count===n) ||
        !faces.every(face=>(face.count??1)===1||face.count===n))continue;
      const heights=faces.map(face=>h(face.bbox));
      if(Math.min(...heights)<Math.max(...heights)*.62)continue;
      const all=block.faces.filter(face=>face.kind===kind).reduce((sum,face)=>sum+(face.count??1),0);
      if(kind==='drawer'&&signedDrawers===all)continue;
      const measured=measuredClosedRun(faces,n,p);
      if(!measured||faces.some((face,i)=>overlapArea(face.bbox,measured[i].bbox)<area(face.bbox)*.35))continue;
      // Preserve an actual smaller stacked run inside any one marked region.
      if(faces.some(face=>(face.count??1)>1&&measuredClosedRun([face],n,p)))continue;
      faces.forEach((face,i)=>{face.bbox=measured[i].bbox;delete face.count;delete face.repeat;});
    }
  }
}

/** A scoped change in panel count requires a unique bank and a full set of physical edges. */
export function registerRequestedFixedBank(block:Block,faces:Face[],requestedCount:number,p:TopologyRaster,brief='') {
  if(fixedBandSize.test(brief))return;
  const found=panelBanks(faces.filter(face=>face.kind==='fixed')).flatMap(({original,leaves})=>{
    const sides=openingsAroundBank(block,leaves);
    if(leaves.length===requestedCount || original.some(hasVisibleDrawerMotion) || !sides)return [];
    const inFrame=measuredClosedRun(leaves,requestedCount,p);
    const registered=inFrame??readExtendedBank(block,leaves,sides,p,requestedCount);
    return registered?[{before:original,after:registered.map((face):Face=>({...face,kind:'fixed',pull:undefined})),
      openings:inFrame?undefined:sides}]:[];
  });
  return found.length===1?found[0]:undefined;
}

/** A count sometimes labels the first visible cell instead of the whole bank.
 * The two independently visible open bays and the intermediate joints define its extent. */
export function registerGroupedFrontBand(block:Block,group:Face,p:TopologyRaster) {
  const n=group.count??1;
  if(n<2 || !['drawer','fixed'].includes(group.kind) || hasVisibleDrawerMotion(group))return;
  const box=group.bbox, tolerance=Math.max(4,h(block.bbox)*.045);
  const open=block.faces.filter(face=>face.kind==='open'&&sameLane(face.bbox,box));
  const tops=open.filter(face=>face.bbox[1]<box[1]-tolerance&&Math.abs(face.bbox[3]-box[1])<=tolerance);
  const bottom=open.filter(face=>face.bbox[1]>box[1]+h(box)*.44).sort((a,b)=>a.bbox[1]-b.bbox[1])[0];
  if(tops.length!==1||!bottom)return;
  const above=tops[0], frame:Box=[box[0],above.bbox[3],box[2],bottom.bbox[1]];
  if(h(frame)<h(box)*.60 || h(frame)>h(box)*(n+1) || h(frame)>w(frame)*1.5 ||
      block.faces.some(face=>face!==group&&face!==above&&face!==bottom&&face.kind!=='open'&&
        sameLane(face.bbox,frame)&&overlapArea(face.bbox,frame)>area(frame)*.08))return;
  const datum=px(frame,p);
  if(openingDividers(p,datum,0,n).length===n-1)return;
  const registered=measuredClosedRun([{...group,bbox:frame}],n,p);
  if(!registered)return;
  const end=registered.at(-1)!.bbox[3];
  if(end>box[3]+Math.max(4,h(box)*.18)){
    const continuation=open.filter(face=>face.bbox[1]>=bottom.bbox[1]).sort((a,b)=>a.bbox[1]-b.bbox[1]);
    let last=bottom.bbox;
    for(const face of continuation.slice(1)){
      if(Math.abs(face.bbox[1]-last[3])>Math.max(4,Math.min(h(last),h(face.bbox))*.24))break;
      last=face.bbox;
    }
    // A partial count cannot swallow the next open bay. Its separate deck must remain visible.
    if(readShoeShelfLip(p,px([frame[0],end,frame[2],last[3]],p))===undefined)return;
  }
  const after=registered.map((face):Face=>({...face,kind:'fixed',pull:undefined}));
  return {above,below:bottom,before:[group],after};
}

export function hasUniqueFixedBank(block: Block, fixed: Face[], quantity: number) {
  return panelBanks(fixed).filter(bank=>bank.leaves.length===quantity&&openingsAroundBank(block,bank.leaves)).length===1;
}

function hasVisibleDrawerMotion(face:Face) {
  const pull=face.pull;
  return pull?.evidence==='brief'||!!pull?.bbox&&(pull.form==='projecting'||pull.kind==='bar'||pull.kind==='knob')||
    (pull?.evidence==='visual'&&pull.basis!==drawerTopSketchNote&&!!pull.bbox&&
      (pull.milling==='edge-open'||pull.milling==='face-groove'))||
    /вид(?:н|ен)\p{L}*\s+(?:коробк|направляющ)|выдвинут\p{L}*\s+ящик/iu.test(face.basis??'');
}

function readGroupedBand(group:Face,p:TopologyRaster,top:number,bottom:number,registrationPx=0) {
  const count=group.count??1,[left,,right]=group.bbox;
  const at=(i:number)=>Math.round(top+(bottom-top)*i/count);
  const leaves=Array.from({length:count},(_,i):Face=>({...group,count:undefined,repeat:undefined,bbox:[left,at(i),right,at(i+1)]}));
  return fitFixedBand(leaves,p,registrationPx)?union(leaves.map(face=>face.bbox)):undefined;
}

function readShoeShelfLip(p:TopologyRaster, box:Box) {
  const span=h(box);
  if(span<35)return;
  const [datum,next]=openingDividers(p,box,1,2).filter(mark=>mark.at>=box[1]+span*.19&&mark.at<=box[3]-span*.19)
    .sort((a,b)=>b.strength-a.strength);
  // Broad shadows and the cabinet-floor edge are insufficient evidence for a deck inside the bay.
  return datum&&(!next||datum.strength>=next.strength*1.4)?datum.at:undefined;
}

/** Read a bank between two independent openings. Its label can run through the next bay or end after its first seam. */
function registerOverlappingBank(block:Block,p:TopologyRaster) {
  for(const group of block.faces){
    const count=group.count??1;
    if(group.kind!=='drawer'||count<2||count>10||hasVisibleDrawerMotion(group))continue;
    const bracket=registerGroupedFrontBand(block,group,p);
    if(bracket){
      group.bbox=union(bracket.after.map(face=>face.bbox));group.repeat='y';
      bracket.above.bbox[3]=group.bbox[1];bracket.below.bbox[1]=group.bbox[3];
      continue;
    }
    if(group.repeat==='x')continue;
    const lane=block.faces.filter(f=>f.kind==='open'&&sameLane(f.bbox,group.bbox));
    const band=group.bbox,tolerance=Math.max(4,h(block.bbox)*.04);
    const above=lane.filter(f=>Math.abs(f.bbox[3]-band[1])<tolerance && f.bbox[1]<band[1]-tolerance);
    const beneath=lane.filter(f=>f.bbox[1]>band[1]+h(band)*.20 && f.bbox[1]<band[3]-h(band)*.18 && (
      f.bbox[3]>=band[3]-tolerance || lane.some(n=>n!==f && Math.abs(f.bbox[3]-n.bbox[1])<tolerance)));
    if(above.length!==1)continue;
    const top=above[0].bbox[3],bottom=beneath.length?Math.min(...beneath.map(f=>f.bbox[1])):undefined;
    let measured=bottom!==undefined&&bottom>top&&bottom-top<=h(band)*.84?readGroupedBand(group,p,top,bottom):undefined;
    if(!measured){
      const additional=lane.filter(f=>f.bbox[1]>band[3]+Math.max(4,h(band)*.12)&&f.bbox[1]-band[3]<=h(band)*1.45)
        .sort((a,b)=>a.bbox[1]-b.bbox[1]);
      const [lower,next]=additional;
      if(!lower||next&&next.bbox[1]-lower.bbox[1]<tolerance)continue;
      const opening=lower.bbox,bound=opening[1],gap:Box=[band[0],band[3],band[2],bound];
      if(h(opening)<h(band)*1.2||block.faces.some(f=>f!==group&&f.kind!=='open'&&sameLane(f.bbox,gap)&&overlapArea(f.bbox,gap)>w(gap)*3))continue;
      const reach=Math.max(3,Math.round((bound-top)*p.height/1000*.20));
      const registered=readGroupedBand(group,p,top,bound,reach);
      if(!registered||registered[3]<=band[3]+h(band)*.20)continue;
      const shelfBox=px([opening[0],registered[3],opening[2],opening[3]],p);
      if(readShoeShelfLip(p,shelfBox)===undefined)continue;
      measured=registered;
    }
    group.bbox=measured;group.repeat='y';
  }
}

const fixedBandSize=/(?:глух|неподвиж)\p{L}*\s+(?:панел|фасад|полос)\p{L}*[^.!?;\n]{0,55}\d\s*(?:мм|см|mm|cm)/iu;
const signedFixedCount=/(?<![\p{L}\d])(?:\d+|од(?:на|ин|ну)|дв[ае]|три|четыре|пять|шесть|семь|восемь|девять|десять)\s+(?:глух|неподвиж|фиксирован)\p{L}*\s+(?:панел|фасад|полос)|(?:глух|неподвиж|фиксирован)\p{L}*\s+(?:панел|фасад|полос)\p{L}*\s*[:=—–]\s*\d+/iu;

function fitObservedFixedBands(block:Block,p:TopologyRaster,brief:string) {
  if(fixedBandSize.test(brief))return;
  const bands:Face[][]=[];
  for(const face of block.faces.filter(item=>item.kind==='fixed'&&(item.count??1)===1).sort(orderedFaces)){
    const stock=bands.find(band=>{
      const before=band.at(-1)!.bbox, after=face.bbox, scale=Math.min(w(before),w(after));
      return Math.abs(before[0]-after[0])<=scale*.12&&Math.abs(before[2]-after[2])<=scale*.12&&
        Math.abs(after[1]-before[3])<=Math.min(h(before),h(after))*.24;
    });
    if(stock)stock.push(face);else bands.push([face]);
  }
  for(const band of bands)fitFixedBand(band,p);
}

function lowerOpenCells(block:Block, band:Box) {
  const below=block.faces.filter(f=>f.kind==='open'&&sameLane(f.bbox,band)&&center(f.bbox)[1]>band[3])
    .sort((a,b)=>a.bbox[1]-b.bbox[1]);
  const first=below[0];
  if(!first||Math.abs(first.bbox[1]-band[3])>Math.max(6,Math.min(h(first.bbox)*.23,h(band)*.48)))return [];
  const connected=[first];
  for(const face of below.slice(1)){
    const earlier=connected.at(-1)!;
    if(Math.abs(face.bbox[1]-earlier.bbox[3])>Math.max(4,Math.min(h(face.bbox),h(earlier.bbox))*.21))break;
    connected.push(face);
  }
  return connected;
}

/** Recover the omitted end of a compressed, stationary bank when the following shelf is independently visible. */
export function fitConnectedFixedBank(block:Block,faces:Face[],p:TopologyRaster,brief='') {
  if(fixedBandSize.test(brief)||faces.some(face=>face.kind!=='fixed'||(face.count??1)!==1||hasVisibleDrawerMotion(face)))return false;
  const ordered=[...faces].sort(orderedFaces), sides=openingsAroundBank(block,ordered);
  if(!sides||fitFixedBand(structuredClone(ordered),p))return false;
  const band=union(ordered.map(face=>face.bbox)), near=lowerOpenCells(block,band);
  if(near.length<1||near.length>2||near[0]!==sides.below)return false;
  const lane=union(near.map(face=>face.bbox)), raster=px(band,p), floor=lane[3]*p.height/1000;
  const minimum=raster[3]+Math.max(5,h(raster)*.18);
  const maximum=Math.min(floor-Math.max(38,w(raster)*.38),raster[1]+w(raster)*1.04);
  const tolerance=Math.max(3,Math.round(w(raster)*.041));
  const ends=horizontalSeams(p,raster,minimum,maximum);
  const found:Face[][]=[];
  for(const end of ends){
    const bottom=Math.round(end.y*1000/p.height);
    if(bottom>=near[0].bbox[3]-8)continue;
    const bounding:Box=[band[0],band[3],band[2],bottom];
    if(block.faces.some(face=>!ordered.includes(face)&&face.kind!=='open'&&
      overlapArea(face.bbox,bounding)>w(bounding)*3))continue;
    const line=(i:number)=>Math.round(band[1]+(bottom-band[1])*i/ordered.length);
    const proposed=ordered.map((face,i):Face=>({...face,bbox:[face.bbox[0],line(i),face.bbox[2],line(i+1)]}));
    if(!fitFixedBand(proposed,p,tolerance)||proposed.at(-1)!.bbox[3]<=band[3]+h(band)*.18)continue;
    const measuredBottom=proposed.at(-1)!.bbox[3];
    if(readShoeShelfLip(p,px([lane[0],measuredBottom,lane[2],lane[3]],p))===undefined)continue;
    const same=found.some(other=>other.every((face,i)=>Math.abs(face.bbox[3]-proposed[i].bbox[3])<=3));
    if(!same)found.push(proposed);
  }
  if(found.length!==1)return false;
  const measured=found[0];
  for(const [i,face] of ordered.entries())face.bbox=measured[i].bbox;
  sides.above.bbox[3]=measured[0].bbox[1];
  sides.below.bbox[1]=measured.at(-1)!.bbox[3];
  return true;
}

export function refineShoeBandBoundaries(layout:FastPerception,p:TopologyRaster,brief:string) {
  if(fixedBandSize.test(brief))return;
  for(const block of layout.blocks)for(const {original,leaves} of panelBanks(block.faces.filter(face=>face.kind==='fixed'))){
    if(original.length!==leaves.length||leaves.length<2||original.some(hasVisibleDrawerMotion))continue;
    const band=union(original.map(face=>face.bbox)), open=lowerOpenCells(block,band);
    if(!open.length)continue;
    const lower=union(open.map(face=>face.bbox));
    if(!layout.accessories.some(part=>part.parentId===block.id&&part.kind==='shelf'&&part.use==='shoe'&&
      sameLane(part.bbox,lower)&&center(part.bbox)[1]>band[3]&&center(part.bbox)[1]<lower[3]))continue;
    const sides=openingsAroundBank(block,leaves);
    const expanded=sides&&!signedFixedCount.test(brief)?readExtendedBank(block,leaves,sides,p):undefined;
    if(expanded&&sides){
      alignBankOpenings(sides,expanded);
      const first=block.faces.find(face=>original.includes(face));
      block.faces=block.faces.flatMap(face=>face===first?expanded:original.includes(face)?[]:[face]);
    }else fitConnectedFixedBank(block,original,p);
  }
}

function placeShoeShelf(layout:FastPerception,block:Block,open:Face[],band:Box,lane:Box,y:number,old:Accessory[],keepMarkerDetails:boolean) {
  if(open.length===1){open.push({...open[0]});block.faces.push(open[1]);}
  open[0].bbox=[lane[0],band[3],lane[2],y];open[1].bbox=[lane[0],y,lane[2],lane[3]];
  for(const cell of open){delete cell.count;delete cell.repeat;cell.openingCell=true;}
  const nearest=old.sort((a,b)=>Math.abs(center(a.bbox)[1]-y)-Math.abs(center(b.bbox)[1]-y))[0];
  const base=`${block.id.slice(0,20)}-shoe`, reserved=new Set([...layout.blocks.map(item=>item.id),...layout.accessories.map(item=>item.id)]);
  let id=nearest?.id??base;
  if(!nearest)for(let suffix=2;reserved.has(id);suffix++)id=base+'-'+suffix;
  const prior=keepMarkerDetails?nearest:{finish:nearest?.finish};
  const shelf:Accessory={ ...prior,id,kind:'shelf',parentId:block.id,count:undefined,bbox:[lane[0],y-1,lane[2],y+2],projection:'flush',use:'shoe',
    basis:'Единая полка между двумя открытыми ячейками по видимому переднему краю.' };
  layout.accessories=layout.accessories.filter(a=>!old.includes(a));
  layout.accessories.push(shelf);
  block.pockets=block.pockets?.filter(candidate=>candidate.evidence==='brief'||area(candidate.opening)===0||
    candidate.opening[1]<band[3]-12||center(candidate.opening)[1]>lane[3]||overlapX(candidate.opening,lane)<w(lane)*.7);
  return shelf;
}

/** In an existing edit the saved openings identify the bay even if their old boundary is misregistered. */
export function fitScopedShoeBay(layout:FastPerception,block:Block,fixed:Face[],p:TopologyRaster): Accessory | undefined {
  if(!fixed.length)return;
  const band=union(fixed.map(face=>face.bbox));
  const open=block.faces.filter(face=>face.kind==='open'&&overlapX(face.bbox,band)>Math.min(w(face.bbox),w(band))*.78&&
    center(face.bbox)[1]>band[3]).sort((a,b)=>a.bbox[1]-b.bbox[1]);
  if(!open.length||open.length>2||open.some(face=>(face.count??1)>2||(face.count??1)>1&&face.repeat==='x')||
    open.length===2&&open[0].bbox[3]-open[1].bbox[1]>Math.min(h(open[0].bbox),h(open[1].bbox))*.20)return;
  const lane=union(open.map(face=>face.bbox)), box=px([lane[0],band[3],lane[2],lane[3]],p), span=h(box);
  if(span<35)return;
  const [datum]=horizontalSeams(p,box,box[1]+span*.29,box[1]+span*.68).sort((a,b)=>
    b.strength/(1+Math.abs(b.y-box[1]-span*.5)/span*3) - a.strength/(1+Math.abs(a.y-box[1]-span*.5)/span*3));
  if(!datum)return;
  const old=layout.accessories.filter(a=>a.parentId===block.id&&a.kind==='shelf'&&center(a.bbox)[1]>=band[3]-3&&
    center(a.bbox)[1]<=lane[3]+3&&overlapX(a.bbox,lane)>w(lane)*.65);
  return placeShoeShelf(layout,block,open,band,lane,Math.round(datum.y*1000/p.height),old,false);
}

/** Read one intermediate deck in a lower open bay. The shell bottom is a separate support. */
function fitShoeBay(layout:FastPerception, block:Block, fixed:Face[],p:TopologyRaster): Accessory | undefined {
  if(!fixed.length)return;
  const band=union(fixed.map(f=>f.bbox)),open=lowerOpenCells(block,band);
  if(!open.length||open.length>2||open.some(face=>(face.count??1)>2||(face.count??1)>1&&face.repeat==='x'))return;
  const lane=union(open.map(f=>f.bbox)), box=px([lane[0],band[3],lane[2],lane[3]],p);
  const datum=readShoeShelfLip(p,box);
  if(datum===undefined)return;
  const y=Math.round(datum*1000/p.height);
  const markerAllowance=Math.max(3,Math.min(h(band)*.30,h(lane)*.19));
  const floorAllowance=Math.min(h(block.bbox)*.065,h(lane)*.40);
  const atShellBottom=Math.abs(lane[3]-block.bbox[3])<=Math.max(4,h(block.bbox)*.025)&&
    block.mounting?.support!=='wall'&&block.mounting?.support!=='legs';
  const old=layout.accessories.filter(a=>{
    if(a.parentId!==block.id||a.kind!=='shelf'||!sameLane(a.bbox,lane))return false;
    const height=center(a.bbox)[1];
    const misregistered=a.use==='shoe'||a.projection!=='projecting'&&!a.pocketId&&!a.depthQuote&&h(a.bbox)<=markerAllowance;
    if(height>=band[3]-(misregistered?markerAllowance:3)&&height<=lane[3]+3)return true;
    // Once the shell bottom is resolved, thin flush markers just beyond it can be stale reads of that same edge.
    return atShellBottom&&misregistered&&(a.use==='shoe'||a.projection==='flush')&&height>lane[3]+3&&
      height<=lane[3]+floorAllowance&&overlapX(a.bbox,lane)>=Math.max(w(a.bbox),w(lane))*.87&&
      !a.widthMm&&!a.thicknessMm&&!a.depthMm;
  });
  return placeShoeShelf(layout,block,open,band,lane,y,old,true);
}

function showsShelfLip(p:TopologyRaster, opening:Box, at:number) {
  const reach=Math.max(8,Math.min(14,Math.round(h(opening)*.07)));
  if(at-reach<=opening[1]||at+reach>=opening[3])return false;
  let visible=0;
  for(let i=0;i<24;i++){
    const x=Math.round(opening[0]+w(opening)*(.16+.68*i/23));
    const lip=Math.max(light(p,x,at-2),light(p,x,at),light(p,x,at+2));
    const recess=Math.max(light(p,x,at-reach),light(p,x,at+reach));
    if(lip-recess>=22)visible++;
  }
  return visible>=18;
}

/** A light or intermediate deck can prove a host opening that was listed only as a recess hint. */
function recoverAccessoryOpenings(layout:FastPerception,block:Block,p:TopologyRaster,allowShoe:boolean) {
  const accessories=layout.accessories.filter(item=>item.parentId===block.id);
  for(const pocket of block.pockets??[]){
    if(pocket.shape!=='uncertain'||pocket.evidence==='brief'||pocket.wallFront||pocket.setbackMm!==undefined)continue;
    const rough=pocket.opening, mid=center(rough)[1], limit=Math.max(4,Math.min(h(rough)*.24,w(rough)*.18));
    const nearby=block.faces.filter(face=>face.kind!=='open'&&sameLane(face.bbox,rough));
    const above=nearby.filter(face=>face.bbox[3]<mid).sort((a,b)=>b.bbox[3]-a.bbox[3])[0];
    const below=nearby.filter(face=>face.bbox[1]>mid).sort((a,b)=>a.bbox[1]-b.bbox[1])[0];
    if(!above&&!below)continue;
    const top=above?.bbox[3]??block.bbox[1], bottom=below?.bbox[1]??block.bbox[3];
    if(Math.abs(top-rough[1])>limit||Math.abs(bottom-rough[3])>limit)continue;
    // The hint identifies the gap. Its sides come from the registered corpus and adjacent fronts.
    const spans=[block.bbox,...[above,below].flatMap(face=>face?[face.bbox]:[])];
    const lane:Box=[Math.max(...spans.map(box=>box[0])),top,Math.min(...spans.map(box=>box[2])),bottom];
    const sideAllowance=Math.max(4,w(lane)*.12);
    if(Math.max(Math.abs(lane[0]-rough[0]),Math.abs(lane[2]-rough[2]))>sideAllowance)continue;
    const opening=px(lane,p);
    if(w(opening)<35||h(opening)<42||block.faces.some(face=>overlapArea(face.bbox,lane)>w(lane)*3))continue;
    const owned=accessories.filter(item=>(!item.pocketId||item.pocketId===pocket.id)&&
      overlapArea(item.bbox,lane)>=area(item.bbox)*.80);
    const lit=owned.some(item=>{
      if(item.kind!=='light'||item.fixture!=='round-flush')return false;
      const ring=locateRoundFixture(item.bbox,p);
      return !!ring&&overlapArea(ring,lane)>=area(ring)*.90;
    });
    const shelf=allowShoe&&owned.find(item=>item.kind==='shelf'&&item.use==='shoe'&&sameLane(item.bbox,lane)&&
      item.projection!=='projecting'&&!item.widthMm&&!item.depthMm&&!item.thicknessMm&&!item.depthQuote);
    const lip=shelf&&readShoeShelfLip(p,opening);
    const fitted=shelf&&typeof lip==='number'&&showsShelfLip(p,opening,lip)&&
      Math.abs(center(shelf.bbox)[1]*p.height/1000-lip)<=h(opening)*.23;
    if(!lit&&!fitted)continue;
    const tolerance=Math.max(4,Math.min(h(opening)*.11,w(opening)*.09));
    if(![opening[1],opening[3]].every(edge=>horizontalSeams(p,opening,edge-tolerance,edge+tolerance).length))continue;
    block.faces.push({kind:'open',bbox:lane});
  }
}

/** When a lower opening was omitted, its closed bank, cabinet base and visible deck can locate it. */
function recoverUnmarkedShoeBay(layout:FastPerception,block:Block,p:TopologyRaster) {
  if(block.mounting?.support==='wall'||block.mounting?.support==='legs')return;
  const candidates=panelBanks(block.faces.filter(face=>face.kind==='drawer'||face.kind==='fixed')).flatMap(({leaves})=>{
    const band=union(leaves.map(face=>face.bbox));
    if(lowerOpenCells(block,band).length)return [];
    const lane:Box=[Math.max(band[0],block.bbox[0]),band[3],Math.min(band[2],block.bbox[2]),block.bbox[3]];
    const opening=px(lane,p);
    if(w(opening)<35||h(opening)<42||block.faces.some(face=>overlapArea(face.bbox,lane)>w(lane)*3))return [];
    const open:Face={kind:'open',bbox:lane};
    if(openingsAroundBank({...block,faces:[...block.faces,open]},leaves)?.below!==open)return [];
    const marks=layout.accessories.filter(item=>item.parentId===block.id&&item.kind==='shelf'&&sameLane(item.bbox,lane)&&
      center(item.bbox)[1]>lane[1]&&center(item.bbox)[1]<lane[3]);
    if(!marks.some(item=>item.use==='shoe')||marks.some(item=>item.widthMm||item.depthMm||item.thicknessMm||
      item.depthQuote||item.pocketId||item.projection==='projecting'))return [];
    const lip=readShoeShelfLip(p,opening);
    if(lip===undefined||!showsShelfLip(p,opening,lip))return [];
    const y=Math.round(lip*1000/p.height);
    if(!marks.some(item=>item.use==='shoe'&&Math.abs(center(item.bbox)[1]-y)<=h(lane)*.28))return [];
    const tolerance=Math.max(4,Math.min(h(opening)*.10,h(px(band,p))*.20));
    if(![opening[1],opening[3]].every(edge=>horizontalSeams(p,opening,edge-tolerance,edge+tolerance).length))return [];
    return [{open,band,lane,y,marks}];
  });
  if(candidates.length!==1)return;
  const [{open,band,lane,y,marks}]=candidates;
  block.faces.push(open);
  placeShoeShelf(layout,block,[open],band,lane,y,marks,true);
}

export function completePhotographicCasework(layout:FastPerception,p:TopologyRaster,brief:string,notes:readonly SourceNote[]) {
  const required=verifiedReferenceCounts(brief), schedule=specifiedStorageInventory(brief,notes);
  const cards=notes.filter(note=>note.role==='specification'&&note.transcribed&&!note.needsOriginal);
  const written=cards.flatMap(note=>note.requirements).join('\n');
  const expectedDoors=required.doors??(cards.length===1?verifiedReferenceCounts(written+'\n'+cards[0].layout.join('\n')).doors:undefined)??layout.confirmedCounts?.doors;
  const movingDrawers=[brief,...cards.flatMap(note=>[...note.requirements,...note.layout])].flatMap(line=>line.split(/[;.!?\n]+/u))
    .some(line=>/ящик|направляющ|\b(?:drawer|runner)\b/iu.test(line)&&!/без\s+(?:ящик|направляющ)|не\s+(?:нужн|установ|став|дела)\p{L}*\s+(?:ящик|направляющ)/iu.test(line));
  const fill=written+'\n'+brief;
  const fixedSizeSpecified=fixedBandSize.test(fill), fixedCountSpecified=signedFixedCount.test(fill);
  const shoeForbidden=/(?:без|не\s+(?:став|добав|дела|нуж)\p{L}*)\s+(?:обувн\p{L}*\s+полк|полк\p{L}*\s+для\s+обув)|\b(?:no|without)\s+(?:a\s+)?shoe\s+shelf\b/iu.test(brief);
  const severalShoeShelves=/(?<![\p{L}\d])(?:[2-9]\d*|1\d+|две|три|четыре|пять|шесть|семь|восемь|девять|десять)\s+(?:обувн\p{L}*\s+пол(?:к|ок)|пол(?:ок|к\p{L}*)\s+для\s+обув)/iu.test(fill);
  const documented=!shoeForbidden&&[brief,...cards.map(card=>card.requirements.join('\n'))].some(text=>
    /открыт\p{L}*\s+(?:ниш|отделени|отсек|секци|ячейк)|\bopen\s+(?:niche|compartment|bay)\b/iu.test(text)&&
    /обувниц|обувн\p{L}*\s+(?:полк|отсек)|полк\p{L}*\s+(?:для\s+)?обув|\bshoe\s+(?:shelf|bay)\b/iu.test(text));
  const hookInstructions=written+'\n'+brief;
  const authoredHooks=schedule.hooks!==0&&(hasSpecifiedHookCount(brief,notes)||
    hookInstructions.split(/[.;\n!?]/u).some(clause=>/крюч|вешал/iu.test(clause)&&
      !/без|вместо|убр|исключ|не\s+(?:ставь|добавляй|нужн)/iu.test(clause)));
  const authoredMirrors=(schedule.wallMirrors??0)>0 || (written+'\n'+brief).split(/[.;\n!?]/u).some(clause=>
    /(?:настенн|кругл|подсвеченн)\p{L}*\s+зеркал|зеркал\p{L}*\s+(?:в\s+ниш|на\s+стен|вместо\s+светильник|с\s+подсветк)/iu.test(clause)&&
    !/без\s+(?:\p{L}+\s+)?зеркал|не\s+(?:ставь|добавляй|нужн)|убери\s+(?:\p{L}+\s+)?зеркал/iu.test(clause));
  const lightingAllowed=!/без\s+(?:подсветк|светильн)|не\s+(?:делай|ставь|добавляй)\s+(?:подсветк|светильн)/iu.test(brief);
  const oldHookMarkers=layout.accessories.filter(item=>item.kind==='hooks').length;
  const preserveUpper=specifiedUpperTreatment(brief+'\n'+written);
  let fixedDrawerBand=false;
  for(const block of layout.blocks)normalizePhotoFacadeLeaves(block,p,brief,expectedDoors);
  restoreOperableLeaves(layout,p,brief+'\n'+written,expectedDoors);
  if(layout.sources.some(source=>source.image===layout.visualImage&&source.role==='appearance')){
    const doors=layout.blocks.flatMap(block=>block.faces).filter(face=>face.kind==='door'||face.kind==='mirror')
      .reduce((n,face)=>n+(face.count??1),0);
    const joins=layout.blocks.map(block=>({block,pair:readContinuousDoorPair(block,p,fill)}))
      .filter(entry=>entry.pair!==undefined);
    if(expectedDoors===undefined||doors-2*joins.length===expectedDoors){
      for(const {block,pair} of joins)if(pair)block.faces=block.faces.filter(face=>!pair.before.includes(face)).concat(pair.after).sort(orderedFaces);
    }
  }
  for(const block of layout.blocks){
    normalizePhotoOpenings(block,p);
    recoverAccessoryOpenings(layout,block,p,!shoeForbidden&&!severalShoeShelves);
    if(!preserveUpper){
      const original=expectedDoors===undefined?undefined:structuredClone(block.faces);
      completeUpperRow(block,p);
      const doors=block.faces.reduce((n,f)=>n+(['door','mirror'].includes(f.kind)?f.count??1:0),0);
      if(original&&doors!==expectedDoors)block.faces=original;
    }
    fitObservedFixedBands(block,p,brief);
    discardDisplacedProjectingPulls(block.faces);
    photographDoorProfiles(block,p,brief);
    const signed=required.drawers??schedule.drawers??layout.confirmedCounts?.drawers;
    reconcileEnumeratedFronts(block,p,signed);
    if(!shoeForbidden&&!severalShoeShelves)recoverUnmarkedShoeBay(layout,block,p);
    if(documented && !signed)registerOverlappingBank(block,p);
    const shoeMarker=(opening:Box)=>!shoeForbidden&&layout.accessories.some(item=>item.parentId===block.id&&item.kind==='shelf'&&item.use==='shoe'&&
      center(item.bbox)[1]>=opening[1]&&center(item.bbox)[1]<=opening[3]&&sameLane(item.bbox,opening));
    if(!signed&&!movingDrawers)for(const {original,leaves} of panelBanks(block.faces.filter(f=>f.kind==='drawer'||f.kind==='fixed'))){
      if(!original.some(face=>face.kind==='drawer')||original.some(hasVisibleDrawerMotion))continue;
      const sides=openingsAroundBank(block,leaves);
      if(!sides||!documented&&!shoeMarker(sides.below.bbox))continue;
      let measured:Face[]|undefined;
      if(!fixedSizeSpecified){
        const candidate=structuredClone(leaves);
        if(!fixedCountSpecified)measured=readExtendedBank(block,leaves,sides,p)??fitDecorativePanels(candidate,p,block.bbox);
        else if(fitFixedBand(candidate,p))measured=candidate;
      }
      const fitted=measured&&measured[0].bbox[1]>sides.above.bbox[1]+2&&measured.at(-1)!.bbox[3]<sides.below.bbox[3]-2?measured:undefined;
      // Motion is a design assumption when the specification describes the open bays and the view shows connected bands.
      // Refining every seam is an optional geometric improvement, independent of that decision.
      if(!fitted&&!documented)continue;
      const fixed=(fitted??leaves).map((face):Face=>({...face,kind:'fixed',pull:undefined,
        basis:face.kind==='fixed'&&face.basis?face.basis:provisionalFixedBandBasis}));
      if(fitted||sides.above.bbox[3]>fixed[0].bbox[1])
        sides.above.bbox=[sides.above.bbox[0],sides.above.bbox[1],sides.above.bbox[2],fixed[0].bbox[1]];
      const bottom=fixed.at(-1)!.bbox[3];
      if(fitted||sides.below.bbox[1]<bottom)sides.below.bbox=[sides.below.bbox[0],bottom,sides.below.bbox[2],sides.below.bbox[3]];
      block.faces=block.faces.filter(face=>!original.includes(face)).concat(fixed);
      fixedDrawerBand=true;
    }
    if(!shoeForbidden&&!severalShoeShelves)for(const {original,leaves} of panelBanks(block.faces.filter(face=>face.kind==='fixed'))){
      const band=union(original.map(face=>face.bbox)), lower=lowerOpenCells(block,band);
      if(lower.length&&(shoeMarker(union(lower.map(face=>face.bbox)))||documented&&openingsAroundBank(block,leaves)))
        fitShoeBay(layout,block,original,p);
    }
    if(lightingAllowed&&!authoredHooks) for(const item of layout.accessories){
      if(item.parentId!==block.id||item.kind!=='hooks'||(item.count??1)!==1)continue;
      const circle=locateRoundFixture(item.bbox,p);
      if(!circle)continue;
      Object.assign(item,{kind:'light',fixture:'round-flush',projection:'flush',bbox:circle,finish:undefined,
        ...(locateRoundFixture(circle,p,'ring')&&{ lightPattern:'ring' }),
        basis:'Круглый световой контур под заподлицо установленной линзой виден на задней плоскости.'});
    }
    if(lightingAllowed) {
      const open=block.faces.filter(face=>face.kind==='open'&&h(face.bbox)>h(block.bbox)*.23&&w(face.bbox)>w(block.bbox)*.14);
      for(const face of open){
        const rounds=findRoundWallFixtures(face.bbox,p);
        if(!rounds.length)continue;
        if(!authoredHooks)layout.accessories=layout.accessories.filter(item=>
          item.parentId!==block.id||item.kind!=='hooks'||!explainsHookCount(item,rounds));
        for(const bbox of rounds){
          const overlaps=(item:Accessory)=>item.parentId===block.id&&insideMarker(item.bbox,center(bbox));
          if(authoredHooks&&layout.accessories.some(item=>overlaps(item)&&item.kind==='hooks'))continue;
          const [known,...copies]=layout.accessories.filter(item=>item.kind==='light'&&item.fixture==='round-flush'&&overlaps(item));
          const ring = locateRoundFixture(bbox,p,'ring');
          const mirrors=layout.accessories.filter(item=>item.parentId===block.id&&item.kind==='mirror'&&sameRoundFootprint(item.bbox,bbox));
          if(mirrors.length){
            // A verified luminous rim and a visual mirror label can describe the same small feature on the same backing.
            // Preserve a specified mirror, its dependent parts, and ambiguous overlap between different features.
            if(!ring||!sameRoundFootprint(bbox,ring)||authoredMirrors||mirrors.some(item=>
              (item.count??1)!==1||item.widthMm!==undefined||item.heightMm!==undefined||item.depthMm!==undefined||
              item.thicknessMm!==undefined||item.depthQuote||layout.accessories.some(child=>child.parentId===item.id)||
              rounds.filter(other=>sameRoundFootprint(item.bbox,other)).length!==1))continue;
            layout.accessories=layout.accessories.filter(item=>!mirrors.includes(item));
          }
          if(known){
            known.bbox=bbox;known.projection='flush';known.count=1;
            if(ring)known.lightPattern='ring';
            layout.accessories=layout.accessories.filter(item=>!copies.includes(item)&&!(overlaps(item)&&item.kind==='light'&&item.fixture!=='round-flush'));
            continue;
          }
          const idBase=block.id.slice(0,18)+'-round', reserved=new Set(layout.accessories.map(item=>item.id));
          let id=idBase;for(let n=2;reserved.has(id);n++)id=idBase+'-'+n;
          layout.accessories=layout.accessories.filter(item=>!(overlaps(item)&&item.kind==='light'&&item.fixture!=='round-flush'));
          layout.accessories.push({id,kind:'light',fixture:'round-flush',projection:'flush',bbox,parentId:block.id,count:1,
            ...(ring&&{lightPattern:'ring'}),
            basis:'Отдельный светящийся круг с равномерным ободком найден на задней плоскости открытого отсека.'});
        }
      }
    }
  }
  // Registering the openings can reveal the complete leaves behind detail crops.
  for(const block of layout.blocks)discardPartialDoorViews(block,p,expectedDoors);
  const remainingHooks=layout.accessories.filter(item=>item.kind==='hooks');
  if(fixedDrawerBand)layout.confirmedCounts={...layout.confirmedCounts,drawers:layout.blocks.flatMap(block=>block.faces)
    .reduce((n,face)=>n+(face.kind==='drawer'?face.count??1:0),0)};
  if(!authoredHooks&&remainingHooks.length<oldHookMarkers)
    layout.confirmedCounts={...layout.confirmedCounts,hooks:remainingHooks.reduce((n,item)=>n+(item.count??1),0)};
}
