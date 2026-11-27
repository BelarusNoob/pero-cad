import { profiledRunnerCount } from './casework-profile-construction.js';
import { readCaseworkMountDatum } from './casework-mount-datum.js';
import { describedCaseworkSurface } from './casework-photo-surfaces.js';
import { readConstructionInstructions } from './construction-evidence.js';
import { explicitEnvelope } from './dimensions.js';
import type { FastImageSize, FastPerception } from './fast-perception.js';
import { verifiedReferenceCounts } from './reference-intent.js';
import { rectifyPhotoQuad } from './photo-dimension-scale.js';

type Block = FastPerception['blocks'][number];
type Box = Block['bbox'];
const families = [
  /(?<!\p{L})(?:тумб|консол|console|sideboard)\p{L}*/iu,
  /(?<!\p{L})(?:шкаф|пенал|гардероб|wardrobe|cabinet)\p{L}*/iu,
  /(?<!\p{L})(?:комод|dresser)\p{L}*/iu,
];
const pluralProducts = /(?<!\p{L})(?:два|две|оба|обе|все|несколько|комплект)\s+(?:подвесн\p{L}*\s+)?(?:издели|предмет|корпус|тумб|консол|шкаф|пенал|комод)/iu;
const sideReply = /^\s*(?:(?:возьми|выбери|нужен|нужна)\s+)?((?:лев|прав)(?:ый|ая|ое|ую|ого|ой)|слева|справа)(?:\s+(?:издели|корпус|тумб|консол|шкаф|пенал|комод)\p{L}*)?[.!\s]*$/iu;
const horizontalCentre = (box:Box) => (box[0]+box[2])/2;

const boxArea = ([left,top,right,bottom]:Box) => (right-left)*(bottom-top);
const intersection = (a:Box,b:Box) => Math.max(0,Math.min(a[2],b[2])-Math.max(a[0],b[0])) *
  Math.max(0,Math.min(a[3],b[3])-Math.max(a[1],b[1]));

type FacePoint = [number, number];
const specifiedFixedFront=/(?:неподвижн|фиксирован|декоративн)\p{L}*\s+(?:накладк|фальшпанел|полос|фасад|панел)|фальш[- ]?панел|\bfixed\s+(?:fascia|panels?|fronts?)/iu;

function planeCoverage(box:Box, quad:readonly FacePoint[]) {
  let polygon = [...quad];
  for(const [axis, edge, sign] of [[0,box[0],1],[0,box[2],-1],[1,box[1],1],[1,box[3],-1]]) {
    polygon = polygon.flatMap((point,i)=>{
      const next=polygon[(i+1)%polygon.length], offset=sign*(point[axis]-edge), following=sign*(next[axis]-edge);
      if((offset>=0)===(following>=0))return offset>=0?[point]:[];
      const ratio=offset/(offset-following);
      const crossing:FacePoint=[point[0]+(next[0]-point[0])*ratio,point[1]+(next[1]-point[1])*ratio];
      return offset>=0?[point,crossing]:[crossing];
    });
  }
  const area=polygon.reduce((total,[x,y],i)=>{
    const [u,v]=polygon[(i+1)%polygon.length];
    return total+x*v-y*u;
  },0);
  return Math.abs(area)/(2*boxArea(box));
}

/** A perspective view also exposes the top and sides of the shell. Confirm their
 * orientation against the registered front before interpreting a fixed area as fascia. */
export function frontalProfileFields(block:Block, size:FastImageSize|undefined, authored:string):Block {
  const detail=block.profiledFront;
  if(!size || !detail?.facadeQuad || detail.ringEvidence!=='rectified-image' || detail.targetFaces)return block;
  const family=detail.features.kind==='drawers'?'drawer':'door';
  const moving=block.faces.filter(f=>f.kind===family || family==='door'&&f.kind==='mirror');
  const quad=detail.facadeQuad.map(([x,y]):FacePoint=>[x*1000/size.width,y*1000/size.height]);
  if(!moving.every(face=>planeCoverage(face.bbox,quad)>=.45))return block;
  const count=detail.features.count;
  const stated=verifiedReferenceCounts(authored);
  const required=family==='drawer'?(stated.drawers??profiledRunnerCount(authored)):stated.doors;
  if(required!==undefined&&required!==count)return block;
  let fields=block.faces;
  if(moving.reduce((n,face)=>n+(face.count??1),0)!==count) {
    if(moving.length!==count || count<2 || !moving.every(face=>(face.count??1)===1||face.count===count))return block;
    const project=rectifyPhotoQuad(detail.facadeQuad);
    const axis=detail.features.arrangement==='x'?0:1, cells=new Set<number>();
    for(const face of moving){
      // The machining and grips independently locate the members. When the
      // count is also specified, distinct front regions can locate handleless leaves.
      const marker=face.pull?.bbox??(required===count?face.bbox:undefined);
      if(!marker||!project||moving.some(other=>other!==face&&intersection(face.bbox,other.bbox)>.23*Math.min(boxArea(face.bbox),boxArea(other.bbox))))return block;
      const point=project([(marker[0]+marker[2])*size.width/2000,(marker[1]+marker[3])*size.height/2000]);
      if(!point||point.some(v=>v<0||v>=1))return block;
      cells.add(Math.floor(point[axis]*count));
    }
    if(cells.size!==count)return block;
    fields=block.faces.map(face=>moving.includes(face)&&(face.count??1)>1?{...face,count:undefined,repeat:undefined}:face);
  }
  if(specifiedFixedFront.test(authored))return fields===block.faces?block:{...block,faces:fields};
  const faces=fields.filter(face=>{
    if(face.kind!=='fixed'||face.pull||face.surface==='front')return true;
    const described=describedCaseworkSurface(face.basis??'');
    if(described==='front')return true;
    const shell=face.surface??described;
    if(!shell || planeCoverage(face.bbox,quad)>.90)return true;
    const [l,t,r,b]=face.bbox;
    const corners:FacePoint[]=[[l,t],[r,t],[r,b],[l,b]];
    const sides=shell==='top'?[0]:shell==='bottom'?[2]:[1,3];
    const margin=Math.max(2,.04*Math.min(r-l,b-t));
    return !sides.some(i=>{
      const [x,y]=quad[i],[endX,endY]=quad[(i+1)%4], dx=endX-x,dy=endY-y;
      return corners.some(([u,v])=>dx*(v-y)-dy*(u-x)<-margin*Math.hypot(dx,dy));
    });
  });
  return faces.length===block.faces.length&&fields===block.faces?block:{...block,faces};
}

/** Reconcile a coarse fixed label only when it occupies a row of independently confirmed moving fronts. */
export function completesProfiledDrawerRow(block:Block, size:FastImageSize|undefined, authored:string) {
  const detail=block.profiledFront;
  if(!size || detail?.features.kind!=='drawers' || detail.ringEvidence!=='rectified-image' ||
    !detail.facadeQuad || detail.targetFaces || detail.features.count<2)return false;
  const signed=verifiedReferenceCounts(authored).drawers??profiledRunnerCount(authored);
  if(signed!==detail.features.count || specifiedFixedFront.test(authored))return false;
  const moving=block.faces.filter(face=>face.kind==='drawer'), fixed=block.faces.filter(face=>face.kind==='fixed');
  if(!moving.length||!fixed.length||moving.length+fixed.length!==block.faces.length || block.faces.length>detail.features.count ||
    fixed.some(face=>face.finish && moving.some(drawer=>drawer.finish && drawer.finish!==face.finish)))return false;
  const quad=detail.facadeQuad.map(([x,y]):FacePoint=>[x*1000/size.width,y*1000/size.height]);
  const [l,t,r,b]=block.bbox;
  if(quad.some(([x,y])=>x<l-(r-l)*.10||x>r+(r-l)*.10||y<t-(b-t)*.12||y>b+(b-t)*.12))return false;
  const span=(axis:number)=>Math.max(...quad.map(point=>point[axis]))-Math.min(...quad.map(point=>point[axis]));
  if(span(0)<(r-l)*.66||span(1)<(b-t)*.58)return false;
  const axis=detail.features.arrangement==='x'?0:1;
  const rows=[...block.faces].sort((a,b)=>a.bbox[axis]-b.bbox[axis]);
  const segment=(face:Block['faces'][number])=>face.bbox[axis+2]-face.bbox[axis];
  return rows.every((face,i)=>{
    if(planeCoverage(face.bbox,quad)<.53)return false;
    if(i===0)return true;
    const previous=rows[i-1], gap=face.bbox[axis]-previous.bbox[axis+2];
    return gap<=span(axis)*.14 && gap>=-.18*Math.min(segment(face),segment(previous));
  });
}

/** A close-up of matching fronts cannot remove a separate door, fixed panel or opening. */
export function hasOtherFrontFields(block:Block, family:'door'|'drawer') {
  const moving=block.faces.filter(face=>face.kind===family);
  return block.faces.some(face=>{
    if(face.kind===family)return false;
    if(face.kind!=='fixed')return true;
    const area=boxArea(face.bbox);
    return moving.length>0 && area>boxArea(block.bbox)*.08 && moving.every(other=>intersection(face.bbox,other.bbox)<area*.2);
  });
}

function observedFacades(block:Block) {
  return block.faces.filter(face=>{
    if(face.kind!=='door'&&face.kind!=='drawer')return false;
    const [l,t,r,b]=face.bbox,[L,T,R,B]=block.bbox;
    return Math.max(0,Math.min(r,R)-Math.max(l,L))*Math.max(0,Math.min(b,B)-Math.max(t,T))>=(r-l)*(b-t)*.76;
  });
}

function detached(left:Block,right:Block) {
  const a=left.bbox,b=right.bbox;
  return a[2]<=b[0]||b[2]<=a[0]||a[3]<=b[1]||b[3]<=a[1];
}

function positionedPair(candidates:readonly Block[]) {
  const [left,right]=[...candidates].sort((a,b)=>horizontalCentre(a.bbox)-horizontalCentre(b.bbox));
  return candidates.length===2&&left.bbox[2]<=right.bbox[0]+Math.min(left.bbox[2]-left.bbox[0],right.bbox[2]-right.bbox[0])*.10?
    [left,right] as const:undefined;
}

export function profiledCaseworkTargetQuestion(layout:FastPerception) {
  return positionedPair(layout.blocks.filter(block=>observedFacades(block).length))?
    'У какого корпуса повторить фрезеровку — левого или правого?':
    'Укажите корпус, на котором нужно повторить фрезеровку.';
}

/** Keep the original view and only the independently identified target's attachment tree. */
export function selectProfiledCaseworkTarget(layout:FastPerception,brief:string,authored:string,reply:string):FastPerception|undefined {
  if(layout.blocks.length===1)return layout;
  if(pluralProducts.test(brief))return;
  const family=families.filter(pattern=>pattern.test(brief));
  const counts=verifiedReferenceCounts(authored);
  const drawers=counts.drawers??profiledRunnerCount(authored),doors=counts.doors;
  const mount=readConstructionInstructions(authored).mounting?.support;
  const height=readCaseworkMountDatum(authored);
  const scored=layout.blocks.flatMap(block=>{
    const faces=observedFacades(block);
    if(!faces.length)return [];
    const quantity=(kind:'drawer'|'door')=>faces.reduce((n,face)=>n+(face.kind===kind?face.count??1:0),0);
    const matches=Number(drawers!==undefined&&drawers===quantity('drawer'))+Number(doors!==undefined&&doors===quantity('door'));
    const installation=mount&&block.mounting?.support===mount?1:0;
    const level=height?.axis==='bottom'&&block.mounting?.floorElevationMm===height.heightMm?1:0;
    return [{block,evidence:[matches,installation,level,Number(family.length===1&&family[0].test(block.name??''))]}];
  });
  const pair=positionedPair(scored.map(item=>item.block));
  const side=sideReply.exec(reply)?.[1].toLowerCase();
  const compare=(a:number[],b:number[])=>a.findIndex((value,i)=>value!==b[i]);
  scored.sort((a,b)=>{
    const index=compare(a.evidence,b.evidence);
    return index<0?0:b.evidence[index]-a.evidence[index];
  });
  const [best,next]=scored;
  const identified=best&&(next?compare(best.evidence,next.evidence)>=0:
    best.evidence.some(Boolean)||(family.length===1||Object.keys(explicitEnvelope(brief)).length>0)&&
      layout.blocks.every(block=>block===best.block||detached(block,best.block)));
  const selected=pair&&side?pair[side.startsWith('лев')||side==='слева'?0:1]:identified?best.block:undefined;
  if(!selected)return;
  const parents=new Map(layout.accessories.map(part=>[part.id,part.parentId]));
  const accessories=layout.accessories.filter(part=>{
    let id=part.parentId;
    while(parents.has(id))id=parents.get(id)!;
    return id===selected.id;
  });
  return {...layout,blocks:[selected],accessories};
}
