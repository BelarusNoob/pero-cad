import sharp from 'sharp';
import { drawerTopSketchNote, readConstructionInstructions } from './construction-evidence.js';
import { hasSpecifiedHookCount } from './fast-appearance-hooks.js';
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

function verticalDividers(p:TopologyRaster, box:Box, y:number) {
  const scores:{x:number;strength:number}[]=[];
  for(let x=Math.max(4,Math.round(box[0]+w(box)*.17));x<=Math.min(p.width-5,box[2]-w(box)*.17);x++){
    const supports=[ [box[1]+h(box)*.045,y-h(box)*.045], [y+h(box)*.07,Math.min(box[3],y+h(box)*.38)] ];
    const regions=supports.map(([from,to])=>{
      let selected=0,n=0,sum=0;
      for(let at=Math.max(0,Math.round(from));at<=Math.min(p.height-1,to);at+=3){
        const a=(light(p,x-3,at)+light(p,x-2,at))/2,b=(light(p,x+2,at)+light(p,x+3,at))/2;
        const v=Math.max(Math.abs(a-b),(Math.min(a,b)-light(p,x,at))*1.3);
        sum+=Math.min(80,v);n++;if(v>=18)selected++;
      }
      return n&&selected/n>=.69?sum/n:0;
    });
    if(Math.min(...regions)>19)scores.push({x,strength:Math.min(...regions)});
  }
  const accepted:typeof scores=[];
  for(const mark of scores.sort((a,b)=>b.strength-a.strength))if(accepted.every(other=>Math.abs(mark.x-other.x)>Math.max(9,w(box)*.028)))accepted.push(mark);
  return accepted.sort((a,b)=>a.x-b.x);
}

function sideReveal(p:TopologyRaster, box:Box, x0:number) {
  const reach=Math.max(4,Math.round(w(box)*.08)), top=Math.round(box[1]+h(box)*.12), bottom=Math.round(box[3]-h(box)*.10);
  for(let x=Math.max(4,x0-reach);x<=Math.min(p.width-5,x0+reach);x++){
    let sum=0, covered=0, n=0;
    for(let y=Math.max(0,top);y<=Math.min(p.height-1,bottom);y+=3){
      const a=(light(p,x-3,y)+light(p,x-2,y))/2,b=(light(p,x+2,y)+light(p,x+3,y))/2;
      const score=Math.max(Math.abs(a-b),(Math.min(a,b)-light(p,x,y))*1.25);
      sum+=Math.min(80,score);n++;if(score>=16)covered++;
    }
    if(n&&covered/n>=.71&&sum/n>=23)return true;
  }
  return false;
}

function clearUpperLeaf(p:TopologyRaster, box:Box) {
  if(h(box)<40||w(box)<32)return false;
  const edge=Math.max(6,h(box)*.075);
  return horizontalSeams(p,box,box[1]-edge,box[1]+edge).some(row=>row.strength>=26)&&
    sideReveal(p,box,box[0])&&sideReveal(p,box,box[2]);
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
  for(const face of [...block.faces]){
    if(face.kind!=='door'||(face.count??1)<4)continue;
    const box=px(face.bbox,p);
    if(box[1]>seed.y-height*.10||box[3]<seed.y+height*.25||
      !horizontalSeams(p,box,seed.y-height*.010,seed.y+height*.010).some(mark=>mark.strength>26))continue;
    const dividers=verticalDividers(p,box,seed.y);
    if(dividers.length===0||(dividers.length+1)*2!==face.count)continue;
    const x=[face.bbox[0],...dividers.map(mark=>Math.round(mark.x*1000/p.width)),face.bbox[2]];
    const doors=x.slice(1).flatMap((right,i):Face[]=>[
      {kind:'door',bbox:[x[i],face.bbox[1],right,y],finish:face.finish,basis:'Отдельный верхний фасад по пересечению вертикального и горизонтального шва.'},
      {kind:'door',bbox:[x[i],y,right,face.bbox[3]],finish:face.finish,basis:'Длинный нижний фасад по продолжению вертикального шва.'},
    ]);
    block.faces=block.faces.flatMap(other=>other===face?doors:[other]);
  }
  const matched=block.faces.filter(face=>face.kind==='door'&&(face.count??1)===1&&face.bbox[3]-y>h(block.bbox)*.42&&
    (near(face.bbox[1])||Math.abs(face.bbox[1]-block.bbox[1])<h(block.bbox)*.065)&&
    horizontalSeams(p,px(face.bbox,p),seed.y-height*.008,seed.y+height*.008).some(mark=>mark.strength>26));
  if(!matched.length)return;
  const finish=matched.find(face=>!!face.finish)?.finish;
  for(const face of matched){
    const [left,top,right,bottom]=face.bbox;
    const covered=block.faces.some(other=>other!==face&&other.bbox[1]<y-8&&near(other.bbox[3])&&overlapX(other.bbox,face.bbox)>w(face.bbox)*.8);
    face.bbox=[left,y,right,bottom];
    if(!covered)block.faces.push({kind:'door',bbox:[left,near(top)?block.bbox[1]:top,right,y],finish:face.finish,
      basis:'Отдельная верхняя створка по сплошному горизонтальному шву.'});
  }
  if(seed.face.kind==='open' && near(seed.face.bbox[3]) && matched.every(face=>overlapX(face.bbox,seed.face.bbox)<w(seed.face.bbox)*.12)){
    seed.face.kind='door'; seed.face.finish=finish ?? seed.face.finish;
    seed.face.bbox=[seed.face.bbox[0],seed.face.bbox[1],seed.face.bbox[2],y];
    seed.face.basis='Верхняя створка в одном ряду с соседними фасадами; виден нижний шов и закрытая лицевая поверхность.';
  }
  for(const row of top){
    if(row.face.kind!=='fixed'||!near(row.face.bbox[3])||!matched.every(face=>overlapX(face.bbox,row.face.bbox)<w(row.face.bbox)*.12)||
      /(?:неподвиж|намертво|без\s+открыван)/iu.test(row.face.basis??'')||!clearUpperLeaf(p,row.box))continue;
    row.face.kind='door';row.face.finish??=finish;
    row.face.bbox[3]=y;
    row.face.basis='Отдельный верхний фасад по замкнутому периметру и общей отметке створок.';
  }
  for(const {face:n} of niche){
    if(!near(n.bbox[1])||!matched.every(face=>overlapX(face.bbox,n.bbox)<w(n.bbox)*.12)||
      block.faces.some(face=>face!==n&&face.bbox[1]<y-8&&face.bbox[3]<=y+14&&overlapX(face.bbox,n.bbox)>w(n.bbox)*.7))continue;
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

/** A raised tone-on-tone profile needs a separate bright surface and its shadow on each leaf. */
export function photographDoorProfiles(block:Block,p:TopologyRaster,brief:string,selected?:ReadonlySet<Face>): Box[] {
  if(excludesTonalDoorProfiles(brief))return [];
  const doors=block.faces.filter(f=>f.kind==='door'&&(f.count??1)===1).sort((a,b)=>a.bbox[0]-b.bbox[0]);
  const boxes:Box[]=[];
  for(const left of doors) for(const right of doors){
    if(left.bbox[0]>=right.bbox[0]||selected&&!selected.has(left)&&!selected.has(right))continue;
    const a=px(left.bbox,p),b=px(right.bbox,p),wide=Math.min(w(a),w(b));
    const top=Math.max(a[1],b[1]),bottom=Math.min(a[3],b[3]),span=bottom-top;
    if(wide<40||span<Math.max(130,wide*2.1)||Math.abs(a[2]-b[0])>wide*.065||Math.abs(a[3]-b[3])>span*.045 ||
      hasKnownDoorPull(left)||hasKnownDoorPull(right))continue;
    const guess=Math.round((a[2]+b[0])/2), search=Math.max(3,Math.round(wide*.035));
    const registration=Math.max(search+3,Math.round(wide*.058));
    const strip=(x:number,y:number)=>light(p,x,y)-(light(p,x-search-8,y)+light(p,x+search+8,y))/2;
    const refRows=Array.from({length:12},(_,j)=>Math.round(top+span*(.20+j*.013)));
    let seam=guess,low=Infinity;
    for(let x=guess-registration;x<=guess+registration;x++){
      if(x-search-14<0||x+search+14>=p.width)continue;
      const mean=refRows.reduce((n,y)=>n+light(p,x,y),0)/refRows.length;
      if(mean<low){low=mean;seam=x;}
    }
    if(!Number.isFinite(low))continue;
    const reach=Math.max(6,Math.min(18,Math.round(wide*.085)));
    if(seam-reach-10<0||seam+reach+10>=p.width)continue;
    const sides=[Array.from({length:reach-1},(_,j)=>seam-2-j),Array.from({length:reach-1},(_,j)=>seam+2+j)];
    const baselines=sides.map(xs=>xs.map(x=>refRows.reduce((n,y)=>n+strip(x,y),0)/refRows.length));
    const step=Math.max(2,Math.floor(span/112));
    const rows:{y:number;both:boolean;ends:number[]}[]=[];
    for(let y=Math.ceil(top+span*.32);y<=bottom-Math.max(3,span*.015);y+=step){
      const marks=sides.map((xs,k)=>{
        const edge=xs.map((x,j)=>({x,strength:Math.abs(strip(x,y)-baselines[k][j])}));
        const peak=Math.max(...edge.map(mark=>mark.strength));
        return edge.filter(mark=>mark.strength>=Math.max(18,peak*.53));
      });
      rows.push({y,both:marks.every(group=>group.length>0),ends:marks.map((group,k)=>group.length?(k?Math.max(...group.map(v=>v.x)):Math.min(...group.map(v=>v.x))):seam)});
    }
    const smooth=rows.map((row,j)=>rows.slice(Math.max(0,j-2),j+3).filter(r=>r.both).length>=3?row:undefined);
    let start=-1;
    for(let j=smooth.length-1;j>=0;j--){
      if(!smooth[j])continue;
      if(start<0&&bottom-rows[j].y>span*.075)break;
      if(start>=0&&rows[start].y-rows[j].y>span*.045)break;
      start=j;
    }
    if(start<0||bottom-rows[start].y<span*.23||bottom-rows[start].y>span*.67)continue;
    const run=rows.slice(start).filter(row=>row.both);
    const raised = [-1,1].map(sign=>{
      const xs=Array.from({length:reach},(_,i)=>seam+sign*(i+1));
      const backdrop=(y:number)=>Array.from({length:6},(_,i)=>light(p,seam+sign*(reach+5+i),y)).reduce((a,b)=>a+b,0)/6;
      const before=xs.map(x=>refRows.reduce((n,y)=>n+light(p,x,y)-backdrop(y),0)/refRows.length);
      return run.filter(({y})=>{
        const base=backdrop(y), tones=xs.map((x,i)=>({x,tone:light(p,x,y)-base,change:light(p,x,y)-base-before[i]}));
        return tones.some(face=>face.tone>=10&&face.change>=10&&tones.some(shadow=>
          shadow.tone<=-9&&shadow.change<=-10&&Math.abs(face.x-shadow.x)<=Math.max(4,reach*.8)));
      }).length;
    });
    if(run.length<8||raised.some(value=>value<run.length*.57))continue;
    const extent=(k:number)=>run.map(row=>row.ends[k]).sort((x,y)=>x-y)[Math.floor(run.length/2)];
    const contrast=(x:number,y:number)=>(light(p,x+1,y)+light(p,x+2,y)-light(p,x-1,y)-light(p,x-2,y))/2;
    const profileWidths=sides.map((xs,k)=>{
      const candidates=xs.filter(x=>Math.abs(x-seam)>=3).map(x=>{
        const reference=refRows.reduce((n,y)=>n+contrast(x,y),0)/refRows.length;
        const deltas=run.map(row=>Math.abs(contrast(x,row.y)-reference)).sort((a,b)=>a-b);
        return {x,clarity:deltas[Math.floor(deltas.length/2)]};
      }).sort((a,b)=>b.clarity-a.clarity);
      const outer=candidates.find(edge=>edge.clarity>=14);
      return outer?Math.abs(outer.x-seam):Math.abs(extent(k)-seam);
    });
    const profileWidth=Math.max(3,Math.round((profileWidths[0]+profileWidths[1])/2));
    const topY=rows[start].y;
    for(const [face,[x0,x1]] of [[left,[a[2]-profileWidth,a[2]]],[right,[b[0],b[0]+profileWidth]]] as const){
      if(selected&&!selected.has(face))continue;
      const bbox=normalized([x0,topY,x1,bottom-2],p);
      face.pull={kind:'bar',form:'projecting',sameFinish:true,bbox,evidence:'visual',
        basis:'Две узкие планки в тон у общего шва. Сечение и вылет приняты для эскиза.'};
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
  const left=Math.max(2,Math.ceil(opening[0]+breadth*.065)),right=Math.min(p.width-2,Math.floor(opening[2]-breadth*.065));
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
    if(known&&!candidates.some(o=>overlapX(o,known)>w(known)*.65&&Math.abs(center(o)[1]-center(known)[1])<h(known)*.7))candidates.push(known);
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

export function fitFixedBand(faces:Face[],p:TopologyRaster): boolean {
  if(faces.length<2||faces.length>10||faces.some(f=>(f.count??1)>1))return false;
  const ordered=[...faces].sort((a,b)=>a.bbox[1]-b.bbox[1]);
  const bounds=px(union(ordered.map(f=>f.bbox)),p), span=h(bounds),n=faces.length;
  if(span<36)return false;
  const marks=horizontalSeams(p,bounds,bounds[1]-span*.165,bounds[3]+span*.12);
  let best:{y:number[];score:number}|undefined;
  for(const start of marks.filter(m=>Math.abs(m.y-bounds[1])<=span*.15))for(const end of marks){
    const step=(end.y-start.y)/n;
    if(step<span/n*.49||step>span/n*1.26)continue;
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
  ordered.forEach((f,i)=>{f.bbox=[f.bbox[0],Math.round(best!.y[i]*1000/p.height),f.bbox[2],Math.round(best!.y[i+1]*1000/p.height)];});
  return true;
}

/** Read one intermediate deck in a lower open bay, leaving the shell bottom as the second horizontal support. */
export function fitShoeBay(layout:FastPerception, block:Block, fixed:Face[],p:TopologyRaster): Accessory | undefined {
  if(!fixed.length)return;
  const band=union(fixed.map(f=>f.bbox));
  const open=block.faces.filter(f=>f.kind==='open'&&overlapX(f.bbox,band)>Math.min(w(f.bbox),w(band))*.78&&
    center(f.bbox)[1]>band[3]&&f.bbox[3]>band[3]);
  if(open.length!==1&&open.length!==2)return;
  if(open.some(face=>(face.count??1)>2||(face.count??1)>1&&face.repeat==='x')||open.length===2&&
      Math.min(open[0].bbox[3],open[1].bbox[3])-Math.max(open[0].bbox[1],open[1].bbox[1])>Math.min(h(open[0].bbox),h(open[1].bbox))*.20)return;
  const lane=union(open.map(f=>f.bbox)), box=px([lane[0],band[3],lane[2],lane[3]],p), span=h(box);
  if(span<35)return;
  const datum=horizontalSeams(p,box,box[1]+span*.29,box[1]+span*.68).sort((a,b)=>
    b.strength/(1+Math.abs(b.y-box[1]-span*.5)/span*3) - a.strength/(1+Math.abs(a.y-box[1]-span*.5)/span*3))[0];
  if(!datum)return;
  const y=Math.round(datum.y*1000/p.height);
  open.sort((a,b)=>a.bbox[1]-b.bbox[1]);
  if(open.length===1){open.push({...open[0]});block.faces.push(open[1]);}
  open[0].bbox=[lane[0],band[3],lane[2],y];open[1].bbox=[lane[0],y,lane[2],lane[3]];
  for(const cell of open){delete cell.count;delete cell.repeat;cell.openingCell=true;}
  const old=layout.accessories.filter(a=>a.parentId===block.id&&a.kind==='shelf'&&center(a.bbox)[1]>=band[3]-3&&
    center(a.bbox)[1]<=lane[3]+3&&overlapX(a.bbox,lane)>w(lane)*.65);
  const nearest=old.sort((a,b)=>Math.abs(center(a.bbox)[1]-y)-Math.abs(center(b.bbox)[1]-y))[0];
  const id=nearest?.id ?? `${block.id.slice(0,20)}-shoe`;
  const shelf:Accessory={ id,kind:'shelf',parentId:block.id,bbox:[lane[0],y-1,lane[2],y+2],projection:'flush',use:'shoe',
    ...(nearest?.finish&&{finish:nearest.finish}),basis:'Единая полка между двумя открытыми ячейками по видимому переднему краю.' };
  layout.accessories=layout.accessories.filter(a=>!old.includes(a));
  layout.accessories.push(shelf);
  block.pockets=block.pockets?.filter(candidate=>candidate.evidence==='brief'||area(candidate.opening)===0||
    candidate.opening[1]<band[3]-12||center(candidate.opening)[1]>lane[3]||overlapX(candidate.opening,lane)<w(lane)*.7);
  return shelf;
}

export function completePhotographicCasework(layout:FastPerception,p:TopologyRaster,brief:string,notes:readonly SourceNote[]) {
  const required=verifiedReferenceCounts(brief), schedule=specifiedStorageInventory(brief,notes);
  const cards=notes.filter(note=>note.role==='specification'&&note.transcribed&&!note.needsOriginal);
  const written=cards.flatMap(note=>note.requirements).join('\n');
  const movingDrawers=[brief,...cards.flatMap(note=>[...note.requirements,...note.layout])].flatMap(line=>line.split(/[;.!?\n]+/u))
    .some(line=>/ящик|направляющ|\b(?:drawer|runner)\b/iu.test(line)&&!/без\s+(?:ящик|направляющ)|не\s+(?:нужн|установ|став|дела)\p{L}*\s+(?:ящик|направляющ)/iu.test(line));
  const hookInstructions=written+'\n'+brief;
  const authoredHooks=schedule.hooks!==0&&(hasSpecifiedHookCount(brief,notes)||
    hookInstructions.split(/[.;\n!?]/u).some(clause=>/крюч|вешал/iu.test(clause)&&
      !/без|вместо|убр|исключ|не\s+(?:ставь|добавляй|нужн)/iu.test(clause)));
  const lightingAllowed=!/без\s+(?:подсветк|светильн)|не\s+(?:делай|ставь|добавляй)\s+(?:подсветк|светильн)/iu.test(brief);
  const oldHookMarkers=layout.accessories.filter(item=>item.kind==='hooks').length;
  let fixedDrawerBand=false;
  for(const block of layout.blocks){
    normalizePhotoOpenings(block,p);
    const expectedDoors=required.doors;
    if(!/не\s+(?:делай|ставь|добавляй)\s+(?:верхн\p{L}*\s+)?(?:двер|створк|антресол)|без\s+верхн\p{L}*\s+(?:двер|створк|антресол)|верхн\p{L}*[^.!?]{0,20}глух\p{L}*\s+панел/iu.test(brief)){
      const original=expectedDoors===undefined?undefined:structuredClone(block.faces);
      completeUpperRow(block,p);
      const doors=block.faces.reduce((n,f)=>n+(['door','mirror'].includes(f.kind)?f.count??1:0),0);
      if(original&&doors!==expectedDoors)block.faces=original;
    }
    photographDoorProfiles(block,p,brief);
    const drawers=block.faces.filter(face=>face.kind==='drawer');
    const bands=drawers.flatMap(face=>{
      if((face.count??1)<=1)return [face];
      if(face.repeat!=='y'||face.count!>10)return [];
      return Array.from({length:face.count!},(_,i):Face=>{
        const [l,t,r,b]=face.bbox;
        return {...face,bbox:[l,Math.round(t+(b-t)*i/face.count!),r,Math.round(t+(b-t)*(i+1)/face.count!)],count:undefined,repeat:undefined};
      });
    });
    const bank=bands.length&&union(bands.map(face=>face.bbox));
    const signed=required.drawers??schedule.drawers;
    const shelf=layout.accessories.some(item=>item.parentId===block.id&&item.kind==='shelf'&&item.use==='shoe');
    const documented=/открыт\p{L}*\s+ниш/iu.test(written)&&/обув/iu.test(written);
    const visibleMovement=drawers.some(f=>f.pull?.evidence==='brief'||f.pull?.form==='projecting'&&!!f.pull.bbox||
      (f.pull?.milling==='edge-open'&&f.pull.basis!==drawerTopSketchNote&&f.pull.evidence==='visual'&&!!f.pull.bbox)||
      /вид(?:н|ен)\p{L}*\s+(?:коробк|направляющ)|выдвинут\p{L}*\s+ящик/iu.test(f.basis??''));
    if(bank&&bands.length>1&&bands.length===drawers.reduce((n,f)=>n+(f.count??1),0)&&!signed&&(documented||shelf)&&!movingDrawers&&!visibleMovement&&
      block.faces.some(face=>face.kind==='open'&&face.bbox[3]<=bank[1]+12&&Math.abs(face.bbox[3]-bank[1])<30&&overlapX(face.bbox,bank)>w(bank)*.7)&&
      block.faces.some(face=>face.kind==='open'&&face.bbox[1]>=bank[3]-12&&overlapX(face.bbox,bank)>w(bank)*.7)&&
      fitFixedBand(bands,p)){
      block.faces=block.faces.filter(face=>!drawers.includes(face));
      block.faces.push(...bands.map(face=>({...face,kind:'fixed' as const,pull:undefined,basis:documented?
        'Отделочные полосы между нишей и обувной секцией по фото и карточке.' : provisionalFixedBandBasis})));
      fixedDrawerBand=true;
    }
    const fixed=block.faces.filter(face=>face.kind==='fixed');
    if(fixed.length&&(/обув/iu.test(written)||shelf))fitShoeBay(layout,block,fixed,p);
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
  const remainingHooks=layout.accessories.filter(item=>item.kind==='hooks');
  if(fixedDrawerBand)layout.confirmedCounts={...layout.confirmedCounts,drawers:layout.blocks.flatMap(block=>block.faces)
    .reduce((n,face)=>n+(face.kind==='drawer'?face.count??1:0),0)};
  if(!authoredHooks&&remainingHooks.length<oldHookMarkers)
    layout.confirmedCounts={...layout.confirmedCounts,hooks:remainingHooks.reduce((n,item)=>n+(item.count??1),0)};
}
