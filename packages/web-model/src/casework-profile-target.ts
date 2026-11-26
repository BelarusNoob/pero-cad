import { profiledRunnerCount } from './casework-profile-construction.js';
import { readCaseworkMountDatum } from './casework-mount-datum.js';
import { readConstructionInstructions } from './construction-evidence.js';
import { explicitEnvelope } from './dimensions.js';
import type { FastPerception } from './fast-perception.js';
import { verifiedReferenceCounts } from './reference-intent.js';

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
