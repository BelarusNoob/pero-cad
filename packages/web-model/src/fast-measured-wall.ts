import { measureSlatAppearance, visibleSlatBoundary, visibleSlatMountAssumption } from './fast-appearance-slats.js';
import type { DimensionedView, DrawingShell } from './fast-drawing.js';
import type { FastPerception } from './fast-perception.js';
import { readMeasuredShelfSpecification } from './measured-shelf-specification.js';
import type { SourceNote } from './reference-context.js';
import { specifiedStorageInventory } from './storage-inventory.js';

type Box = [number, number, number, number];
type Pixels = { data: Buffer; width: number; height: number };
type Block = FastPerception['blocks'][number];
type Accessory = FastPerception['accessories'][number];
type View = DimensionedView & { image?: number };
type ShellEdge = { left: number; right: number; roof: number };
type WallSite = { base: Box; open: Box; scale: number; perspective: number; shells: ShellEdge[] };
type Seam = (axis: 0 | 1, lo: number, hi: number, from: number, to: number, min: number, expected?: number) => number | undefined;

const width = (box: Box) => box[2] - box[0];
const height = (box: Box) => box[3] - box[1];
const span = (a: Box, b: Box) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
const luma = (p: Pixels, x: number, y: number) => {
  const offset = (y * p.width + x) * 3;
  return .25 * p.data[offset] + .60 * p.data[offset+1] + .15 * p.data[offset+2];
};
const quantile = (xs: number[], at: number) => xs.sort((a,b) => a-b)[Math.floor((xs.length-1)*at)];
const overlaps = (a: Box, b: Box) => span(a,b)*Math.max(0,Math.min(a[3],b[3])-Math.max(a[1],b[1]));

function pixels(box: Box, raster: Pixels): Box {
  return box.map((value, axis) => Math.round(value * (axis % 2 ? raster.height : raster.width) / 1000)) as Box;
}
function normalized(box: Box, raster: Pixels): Box {
  return box.map((value, axis) => Math.max(0, Math.min(1000, Math.round(value * 1000 / (axis % 2 ? raster.height : raster.width))))) as Box;
}

function shelfEdges(box: Box, thickness: number, seam: Seam) {
  const inset = Math.max(3, width(box) * .09), radius = Math.max(3, thickness * .52);
  const edge = (y: number) => seam(1, y - radius, y + radius, box[0] + inset, box[2] - inset, 16, y);
  const top = edge(box[1]), bottom = edge(box[3]);
  return top !== undefined && bottom !== undefined && bottom - top >= Math.max(2, thickness * .48) && bottom - top <= thickness * 1.8 ?
    {top,bottom}:undefined;
}

function hasIndependentShelfEdges(box:Box,raster:Pixels,seam:Seam) {
  const h=height(box), w=width(box);
  if(h<4||w<28||h>w*.24)return false;
  const edges=shelfEdges(box,h,seam);
  if(!edges||edges.bottom-edges.top<5)return false;
  const sideRadius=Math.max(3,Math.min(8,w*.06));
  const ends=[box[0],box[2]].every(x=>{
    const side=seam(0,x-sideRadius,x+sideRadius,edges.top+1,edges.bottom-1,14,x);
    return side!==undefined&&seam(0,side-1,side+1,edges.top-h,edges.top-3,12,side)===undefined&&
      seam(0,side-1,side+1,edges.bottom+3,edges.bottom+h,12,side)===undefined;
  });
  if(ends)return true;
  // At the edge of a cabinet one end may coincide with an upright. The same backing on both sides still proves a gap.
  if(edges.top<=6||edges.bottom+5>=raster.height)return false;
  const left=Math.ceil(box[0]+w*.12),right=Math.floor(box[2]-w*.12);
  const profile=(y:number)=>Array.from({length:right-left},(_,i)=>luma(raster,left+i,y));
  const average=(xs:number[])=>xs.reduce((a,b)=>a+b,0)/xs.length;
  const texture=(xs:number[])=>average(xs.slice(4).map((x,i)=>Math.abs(x-xs[i])));
  const backing=profile(edges.top-5), board=profile(Math.round((edges.top+edges.bottom)/2));
  const contrast=texture(backing);
  if(contrast<12||texture(board)>contrast*.53)return false;
  const residual=(xs:number[])=>{
    const difference=xs.map((x,i)=>x-backing[i]), mean=average(difference);
    return average(difference.map(x=>Math.abs(x-mean)));
  };
  const unchanged=(y:number)=>residual(profile(y))<=Math.max(5,contrast*.32);
  return residual(board)>contrast*.42&&unchanged(edges.top-4)&&[3,4,5].every(i=>unchanged(edges.bottom+i));
}

export function documentsIndependentShelves(written:string) {
  const documented=readMeasuredShelfSpecification([written]);
  if((documented?.count??0)>1||(documented?.sizesMm?.length??0)>1)return true;
  const separate = /(?:полк\p{L}*[^.!?;\n]{0,32}\s+под\s+зеркал|под\s+зеркал\p{L}*[^.!?;\n]{0,24}\s+полк)|(?:дополнительн\p{L}*|ещ[её]\s+одн\p{L}*|втор\p{L}*|треть\p{L}*|отдельн\p{L}*)\s+(?:\p{L}+\s+){0,2}полк/iu;
  return written.split(/[.;!?\n]/u).some(clause=>separate.test(clause)&&
    !/не\s+(?:добавл|добавь|нуж|предусмотр|устанавлива)|без\s+(?:дополн|отдельн)/iu.test(clause));
}

function mirrorEdgeAlias(shelf: Box, mirror: Box, raster: Pixels, seam: Seam) {
  const h = height(shelf), w = width(shelf);
  if (h < 4 || w < 24 || height(mirror) < h * 4 || span(shelf, mirror) < Math.max(w, width(mirror)) * .86 ||
      mirror[3] < shelf[1] - h * .3 || mirror[3] > shelf[3] + h * .4) return false;
  const inset = Math.max(4, w * .09), from = Math.ceil(Math.max(shelf[0], mirror[0]) + inset),
    to = Math.floor(Math.min(shelf[2], mirror[2]) - inset);
  const outside = Math.round(Math.max(shelf[3],mirror[3])+h*.6), referenceY=Math.round(shelf[1]-h);
  if(outside>=raster.height||referenceY<=mirror[1]||to-from<16)return false;
  const step = Math.max(1, Math.floor((to - from) / 70)), offsets = Array.from({ length: Math.floor((to - from) / step) }, (_, i) => from + i * step);
  const profile = (y: number) => offsets.map(x => luma(raster, x, y));
  const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
  const variation = (values: number[]) => mean(values.slice(4).map((value, i) => Math.abs(value - values[i])));
  const prior = profile(referenceY), level = mean(prior), centered = prior.map(value => value - level);
  const energy = mean(centered.map(value => value ** 2)), backingTexture = variation(profile(outside)), glassTexture=variation(prior);
  if (energy < 16 || backingTexture < Math.max(12, 3 * glassTexture)) return false;
  // Locate the bottom of the smooth mirror where the visible backing returns. The candidate box may extend below it.
  const threshold=Math.max(10,glassTexture*3,backingTexture*.48);
  let edge:number|undefined;
  for(let y=Math.ceil(Math.max(referenceY+3,mirror[3]-h));y<=Math.min(outside-2,mirror[3]+h);y++){
    if([y,y+1,y+2].every(row=>variation(profile(row))>=threshold)){edge=y;break;}
  }
  if(edge===undefined||seam(1,edge-3,edge+3,from,to,18,edge)===undefined)return false;
  const first=shelf[1], last=Math.min(shelf[3],edge-2), contained=last-first;
  if(contained<Math.max(3,h*.33))return false;
  const rows=[...new Set([.17,.46,.74].map(fraction=>Math.round(first+contained*fraction)))];
  const sideRadius = Math.min(9, Math.max(3, w * .065));
  if ([mirror[0], mirror[2]].some(x => {
    const side = seam(0, x - sideRadius, x + sideRadius, referenceY - h * .8, first - 2, 12, x);
    return side === undefined || seam(0, side - 2, side + 2, first, last, 12, side) === undefined;
  })) return false;
  // A stripe reflected in glass keeps the lateral profile of the same surface. A separate painted or wood edge breaks it.
  return rows.filter(y => {
    const current = profile(y), currentLevel = mean(current), strip = current.map(value => value - currentLevel);
    const residual = mean(strip.map((value, i) => Math.abs(value - centered[i])));
    return Math.abs(currentLevel - level) <= 22 && residual <= Math.max(3.5, Math.sqrt(energy) * .47) &&
      variation(current) < backingTexture * .4;
  }).length>=Math.max(2,Math.ceil(rows.length*.66));
}

/** Bind one documented shelf to its photographed board. Remove only a proven reflection alias on the same backing. */
export function reconcileMeasuredWallShelves(layout: FastPerception, wall: Accessory, view: DimensionedView, frame: Box, raster: Pixels,
  signed: readonly number[], written: string, seam: Seam) {
  const shelves = layout.accessories.filter(part => part.kind === 'shelf' && part.parentId === wall.id);
  if (shelves.length < 2) return;
  const [widthMm, depthMm, thicknessMm] = signed;
  const expected = widthMm * width(frame) / view.widthMm, thickness = thicknessMm * height(frame) / view.heightMm;
  const matchingSpan = shelves.filter(part => Math.abs(width(pixels(part.bbox,raster))-expected)<=expected*.13);
  const matchingEdges = matchingSpan.filter(part=>shelfEdges(pixels(part.bbox,raster),thickness,seam));
  const shelf = matchingEdges.length===1?matchingEdges[0]:matchingSpan.length===1?matchingSpan[0]:undefined;
  if (shelf && (shelf.widthMm===undefined||shelf.widthMm===widthMm)&&(shelf.depthMm===undefined||shelf.depthMm===depthMm)&&
      (shelf.thicknessMm===undefined||shelf.thicknessMm===thicknessMm))Object.assign(shelf,{widthMm,depthMm,thicknessMm});
  if (documentsIndependentShelves(written)) return;
  const mirrors = layout.accessories.filter(part => part.kind === 'mirror' && part.parentId === wall.id).map(part => pixels(part.bbox, raster));
  const removable = shelf ? shelves.filter(part => part !== shelf && part.shelfEvidence!=='independent' && (part.count ?? 1) === 1 && part.projection !== 'projecting' &&
    part.projection !== 'inset' && part.widthMm === undefined && part.heightMm === undefined && part.depthMm === undefined &&
    part.thicknessMm === undefined && !part.pocketId && !part.depthQuote && !part.use &&
    !layout.accessories.some(other => other.parentId === part.id) &&
    mirrors.filter(mirror => mirrorEdgeAlias(pixels(part.bbox, raster), mirror, raster, seam)).length === 1):[];
  if (removable.length) layout.accessories = layout.accessories.filter(part => !removable.includes(part));
  for(const candidate of shelves){
    if(candidate===shelf||removable.includes(candidate)||candidate.shelfEvidence==='independent')continue;
    candidate.shelfEvidence=hasIndependentShelfEdges(pixels(candidate.bbox,raster),raster,seam)?'independent':'uncertain';
  }
}

const externalBoard = /(?:свес|вынос|вылет|выступ)\p{L}*|(?:отдельн|на\s+кронштейн)\p{L}*[^.!?;]{0,22}(?:полк|крышк|столешниц|настил)/iu;
const boardWords = /полк|полок|крышк|столешниц|козыр|настил|верхн\p{L}*\s+панел/iu;

function photographedRoofRelation(box: Box, lane: { left: number; right: number; roof: number }, raster: Pixels, seam: Seam) {
  const {left,right,roof}=lane, span=right-left, hintHeight=height(box);
  const sideTolerance=Math.max(6,Math.min(14,span*.062));
  const hintTolerance=sideTolerance+3;
  if(span<36 || hintHeight<4 || hintHeight>span*.22 || Math.abs(box[0]-left)>hintTolerance || Math.abs(box[2]-right)>hintTolerance ||
      Math.abs(box[3]-roof)>Math.max(8,hintHeight*.63))return;
  const from=Math.ceil(left+span*.12),to=Math.floor(right-span*.12);
  const first=Math.ceil(box[1]-9), last=Math.floor(Math.min(Math.max(box[1]+6,box[3]-hintHeight*.35),roof-4));
  // The first transition starts the top. Its shadow below can be darker than the actual upper edge.
  const top=Array.from({length:Math.max(0,last-first+1)},(_,i)=>first+i).find(y=>seam(1,y,y,from,to,15)!==undefined);
  if(top===undefined)return;
  const lip=seam(1,Math.max(top+5,box[3]-Math.max(9,hintHeight*.82)),Math.min(roof+7,box[3]+6),from,to,19,box[3]);
  if(lip===undefined||lip-top>Math.min(span*.24,hintHeight*1.45)+3||lip+22>=raster.height)return;
  // Register the two uprights from the front. A darker edge from a neighbouring cabinet may cross this band.
  if([left,right].some(x=>{
    const front=seam(0,x-sideTolerance,x+sideTolerance,lip+6,lip+22,12,x);
    if(front===undefined)return true;
    const junction=Math.max(3,span*.018);
    const cap=seam(0,front-junction,front+junction,top+2,lip-1,12,front);
    if(cap===undefined)return true;
    const competing=seam(0,x-sideTolerance,x+sideTolerance,top+2,lip-1,12,x);
    if(competing===undefined||Math.abs(competing-front)<=junction)return false;
    // Preserve a separate end visible only on the board. A line continuing outside the board is background.
    return seam(0,competing-1,competing+1,top-13,top-4,12,competing)===undefined&&
      seam(0,competing-1,competing+1,lip+6,lip+22,12,competing)===undefined;
  }))return;
  if(top<5)return;
  const columns=Array.from({length:17},(_,i)=>Math.round(from+(to-from)*i/16));
  const resembles=(a:number,b:number)=>columns.filter(x=>[0,1,2].every(axis=>
    Math.abs(raster.data[(a*raster.width+x)*3+axis]-raster.data[(b*raster.width+x)*3+axis])<=24)).length>=13;
  const lid=top+Math.min(4,Math.floor((lip-top)/2));
  // Light and stock can differ between a horizontal cap and its vertical front.
  // The supporting wall reappears under a suspended shelf, between two distinct boards.
  let background=0;
  const front=Math.max(lip+8,Math.min(lip+16,Math.round(roof)+6));
  for(let y=lid+1;y<front;y++){
    background=!resembles(lid,y)&&resembles(top-4,y)?background+1:0;
    if(background>=3)return 'separate';
  }
  return 'integral';
}

/** A thin observation of an existing measured top belongs to its shell rather than creating a second board. */
export function reconcileMeasuredRoofBoards(layout:FastPerception,block:Block,view:DimensionedView,frame:Box,raster:Pixels,
  written:string,seam:Seam):Pick<Accessory,'parentId'|'bbox'>[] {
  if(!view.shells.length)return [];
  const namedProjection=written.split(/[.;!?\n]/u).some(clause=>boardWords.test(clause)&&externalBoard.test(clause)&&
    !/без\s+(?:свеса|выноса|вылета|выступа)|не\s+(?:выступает|добавлять)/iu.test(clause));
  if(namedProjection)return [];
  const children=new Set(layout.accessories.map(part=>part.parentId));
  const backed=new Set(layout.accessories.filter(part=>(part.kind==='slats'||part.kind==='panel')&&part.parentId===block.id&&
    !externalBoard.test(part.basis??'')).map(part=>part.id));
  const sx=(mm:number)=>frame[0]+mm*width(frame)/view.widthMm;
  const sy=(mm:number)=>frame[3]-mm*height(frame)/view.heightMm;
  const fronts=block.faces.filter(face=>face.kind!=='open'&&face.kind!=='fixed').map(face=>pixels(face.bbox,raster));
  const lanes=view.shells.flatMap(shell=>{
    const left=sx(shell.leftMm),right=sx(shell.rightMm),roof=sy(shell.topMm),w=right-left;
    const facing=fronts.filter(face=>Math.abs(face[1]-roof)<=Math.max(8,height(frame)*.03) && face[3]>=roof+10)
      .map(face=>[Math.max(left,face[0]),Math.min(right,face[2])]).sort((a,b)=>a[0]-b[0]);
    let covered=0,end=left;
    for(const [lo,hi] of facing){covered+=Math.max(0,hi-Math.max(end,lo));end=Math.max(end,hi);}
    return covered>=w*.82?[{left,right,roof}]:[];
  });
  if(!lanes.length)return [];
  const occlusions:Pick<Accessory,'parentId'|'bbox'>[]=[];
  layout.accessories=layout.accessories.filter(part=>{
    if((part.kind!=='shelf'&&part.kind!=='panel')||(part.parentId!==block.id&&!backed.has(part.parentId))||children.has(part.id)||
      (part.count??1)!==1||part.widthMm!==undefined||part.heightMm!==undefined||part.depthMm!==undefined||part.thicknessMm!==undefined||
      part.use||part.depthQuote||part.pocketId||part.projection==='projecting'||part.projection==='inset'||externalBoard.test(part.basis??''))return true;
    const box=pixels(part.bbox,raster);
    const relations=lanes.map(lane=>photographedRoofRelation(box,lane,raster,seam)).filter(Boolean);
    if(relations.length!==1)return true;
    if(relations[0]==='separate'){
      if(part.kind==='shelf')part.shelfEvidence='independent';
      return true;
    }
    occlusions.push({parentId:part.parentId,bbox:part.bbox});
    return false;
  });
  return occlusions;
}

function measuredOpenRuns(view: DimensionedView, frame: Box): WallSite[] {
  const scale = view.widthMm / width(frame), vertical = view.heightMm / height(frame);
  if (!(scale > 0 && vertical > 0 && Math.abs(Math.log(scale / vertical)) < .20)) return [];
  const sx = (value: number) => Math.round(frame[0] + value / scale);
  const sy = (value: number) => Math.round(frame[3] - value / vertical);
  const runs: DrawingShell[][] = [];
  let current: DrawingShell[] | undefined;
  for (const shell of [...view.shells].sort((a,b)=>a.leftMm-b.leftMm)) {
    if (shell.topMm >= view.heightMm * .78) { current = undefined; continue; }
    if (!current || Math.abs(current.at(-1)!.rightMm - shell.leftMm) > 2) {
      current = [];
      runs.push(current);
    }
    current.push(shell);
  }
  return runs.map(run => {
    const left = sx(run[0].leftMm), right = sx(run.at(-1)!.rightMm), top = frame[1];
    const base: Box = [left, top, right, sy(Math.min(...run.map(shell=>shell.topMm)))];
    const open: Box = [left, top, right, sy(Math.max(...run.map(shell=>shell.topMm)))];
    const shells=run.map(shell=>({left:sx(shell.leftMm),right:sx(shell.rightMm),roof:sy(shell.topMm)}));
    const perspective=Math.max(4,Math.min(height(frame)*.10,(view.depthMm??0)/vertical*.45));
    return {base,open,scale,perspective,shells};
  });
}

/** A plate on the backing interrupts the recurring vertical bands over a large rectangular area. */
function reflectivePlate(raster: Pixels, area: Box, pitch: number, seam: Seam): Box | undefined {
  const unit = Math.max(2, Math.round(pitch / 3));
  const stride = Math.max(1, Math.round(pitch / 4));
  const kernel = Math.max(unit, Math.ceil(pitch * .75));
  const [left,top,right,bottom] = area;
  const from = left+kernel+stride, to = right-kernel-stride;
  const cols = Math.floor((to-from)/unit), rows = Math.floor((bottom-top)/unit);
  if (cols < 12 || rows < 16) return;
  const map: number[][] = [];
  for(let y=top+unit; y<top+rows*unit; y+=unit) {
    const prefix = [0];
    for(let x=left+stride;x<right-stride;x++) prefix.push(prefix.at(-1)!+Math.abs(luma(raster,x+stride,y)-luma(raster,x-stride,y)));
    map.push(Array.from({length:cols},(_,i)=>{
      const x=from+i*unit-left-stride;
      return (prefix[x+kernel]-prefix[x-kernel])/(2*kernel);
    }));
  }
  const texture = quantile(map.flat(),.68);
  if (texture < 6) return;
  const threshold = Math.max(1.8, texture * .36);
  const stacks = new Int32Array(cols), candidates: Box[] = [];
  for(const [row,line] of map.entries()) {
    for(let i=0;i<cols;i++) stacks[i]=line[i]<threshold?stacks[i]+1:0;
    const active: number[] = [];
    for(let i=0;i<=cols;i++) {
      while(active.length && stacks[active.at(-1)!]> (stacks[i]??0)) {
        const tall = stacks[active.pop()!], start = (active.at(-1)??-1)+1;
        const rw = (i-start)*unit, rh = tall*unit;
        if(rw<Math.max(18,width(area)*.10) || rw>width(area)*.76 || rh<height(area)*.25 || rh/rw>6 || rh/rw<.62) continue;
        candidates.push([from+start*unit,top+(row-tall+2)*unit,from+i*unit,top+(row+2)*unit]);
      }
      active.push(i);
    }
  }
  const areaOf = (box: Box) => width(box)*height(box);
  candidates.sort((a,b)=>areaOf(b)-areaOf(a));
  const [seed] = candidates;
  if(!seed || candidates.some(box=>areaOf(box)>areaOf(seed)*.75 && overlaps(box,seed)<areaOf(seed)*.2)) return;
  const border = Math.ceil(pitch*1.6);
  const propose = (axis:0|1, at:number, a:number,b:number) => seam(axis,at-border,at+border,a,b,7,at);
  const xInset = Math.max(2,width(seed)*.14), yInset = Math.max(2,height(seed)*.14);
  const x1=propose(0,seed[0]-kernel/2,seed[1]+yInset,seed[3]-yInset), x2=propose(0,seed[2]+kernel/2,seed[1]+yInset,seed[3]-yInset);
  const p=(y:number)=>{
    let sum=0,count=0;
    for(let x=Math.ceil(seed[0]+xInset);x<seed[2]-xInset;x+=2) {
      sum+=Math.abs(luma(raster,x-stride,y)-luma(raster,x+stride,y)); count++;
    }
    return sum/count;
  };
  const textureEdge=(at:number, outside:-1|1)=>{
    let found:number|undefined, value=0;
    for(let y=Math.max(top+4,at-border);y<=Math.min(bottom-4,at+border);y++) {
      const across=(direction:number)=>(p(y+direction*2)+p(y+direction*3))/2;
      const slats=across(outside), smooth=across(-outside);
      if(slats<texture*.55||smooth>slats*.40)continue;
      const score=(slats-smooth)/(1+Math.abs(y-at)*.06);
      if(score>value){found=y;value=score;}
    }
    return found;
  };
  const y1=propose(1,seed[1],seed[0]+xInset,seed[2]-xInset)??textureEdge(seed[1],-1);
  const y2=propose(1,seed[3],seed[0]+xInset,seed[2]-xInset)??textureEdge(seed[3],1);
  if(x1===undefined || x2===undefined || y1===undefined || y2===undefined || x1<left || x2>right || y1<top || y2>bottom ||
      x2-x1<width(seed)*.75 || y2-y1<height(seed)*.8) return;
  return [x1,y1,x2,y2];
}

/** A documented hook support has a short dark horizontal plate. Remove the constant column grain first. */
function hookSupport(raster: Pixels, area: Box, pitch: number, count: number, plates: Box[]): Box | undefined {
  const pad=Math.max(5,Math.round(pitch));
  const [left,top,right,bottom]=area;
  const requiredWidth=Math.max(pitch*2,4*count,width(area)*.14), maxWidth=width(area)*.72;
  const candidates:{box:Box; score:number}[]=[];
  for(let y=top+pad*2;y<bottom-pad*2;y++) {
    const residual=(x:number)=>Math.min(luma(raster,x,y-pad),luma(raster,x,y+pad))-luma(raster,x,y);
    let start=-1,last=-1,score=0,support=0;
    for(let x=left+2;x<=right-1;x++) {
      const dark=x<right-1&&!plates.some(box=>x>=box[0]-2&&x<=box[2]+2&&y>=box[1]-pad&&y<=box[3]+pad) ? residual(x):0;
      if(dark>12) {
        if(start<0)start=x;
        last=x; score+=Math.min(dark,60);support++;
      }
      if(start<0 || x<right-1&&x-last<=Math.max(2,pad*.49)) continue;
      const w=last-start+1;
      if (w>=requiredWidth && w<=maxWidth && support >= w*.76 && score/support>=18)
        candidates.push({box:[start,y-1,last+1,y+2],score:score/Math.sqrt(w)});
      start=-1;last=-1;score=0;support=0;
    }
  }
  const [best]=candidates.sort((a,b)=>b.score-a.score);
  if (!best || candidates.some(other=>other.score>best.score*.84 &&
      (Math.abs(other.box[1]-best.box[1])>pad*1.6 || span(other.box,best.box)<width(best.box)*.68))) return;
  const stack=candidates.filter(other=>Math.abs(other.box[1]-best.box[1])<=pad && span(other.box,best.box)>=width(best.box)*.86);
  const lo=Math.min(...stack.map(other=>other.box[1])), hi=Math.max(...stack.map(other=>other.box[3]));
  if(hi-lo>pad*2.4 || hi-lo<Math.max(3,pad*.42))return;
  return [best.box[0],lo,best.box[2],hi];
}

function findExistingWall(layout: FastPerception, owner: Block, open: Box, raster: Pixels) {
  return layout.accessories.filter(part=>part.kind==='slats'&&part.parentId===owner.id&&
    span(pixels(part.bbox,raster),open)>.80*width(open));
}

function extendsBehindLowModules(part:Accessory,site:WallSite,raster:Pixels,written:readonly string[]) {
  const box=pixels(part.bbox,raster);
  if(part.widthMm!==undefined||part.heightMm!==undefined||part.projection==='projecting'||box[3]<=site.base[3]||
      span(box,site.open)<Math.max(width(box),width(site.open))*.86||
      Math.abs(box[0]-site.open[0])>width(site.open)*.09||Math.abs(box[2]-site.open[2])>width(site.open)*.09)return false;
  return !written.some(clause=>/(?:реечн\p{L}*\s+панел|рейк|ламел|slats)[^.!?;\n]{0,80}(?:до\s+(?:самого\s+)?пола|от\s+пола|за\s+(?:закрыт\p{L}*\s+)?(?:фасад|тумб|корпус))/iu.test(clause));
}

function registerSlatsAboveClosures(part:Accessory,owner:Block,site:WallSite,raster:Pixels,pitch:number) {
  const box=pixels(part.bbox,raster), edges: { roof: number; visible: number }[]=[];
  const faces=owner.faces.map(face=>({kind:face.kind,box:pixels(face.bbox,raster)}));
  for(const {left,right,roof} of site.shells){
    const lane:Box=[left,roof,right,box[3]];
    const inset=pitch*.5, interior:Box=[left+inset,roof+inset,right-inset,box[3]];
    if(faces.some(face=>face.kind==='open'&&overlaps(face.box,interior)>0)||
      !faces.some(face=>face.kind!=='open'&&span(face.box,lane)>width(lane)*.68&&face.box[3]>roof&&
        Math.abs(face.box[1]-roof)<=site.perspective))return;
    const visible=visibleSlatBoundary(raster,[Math.max(left,box[0]),Math.min(right,box[2])],
      [roof-site.perspective,roof+site.perspective],pitch,'above');
    if(visible===undefined)return;
    edges.push({roof,visible});
  }
  if(edges.some((edge,i)=>edges.slice(0,i).some(other=>Math.abs(edge.roof-other.roof)>pitch&&
      (edge.roof-other.roof)*(edge.visible-other.visible)<=0)))return;
  const top=visibleSlatBoundary(raster,[box[0],box[2]],
    [box[1]-site.perspective*.7,box[1]+site.perspective*.7],pitch,'below');
  const bottom=Math.max(...edges.map(edge=>edge.visible));
  if(top===undefined||top>=Math.min(...edges.map(edge=>edge.visible))||bottom>=box[3])return;
  part.bbox=normalized([box[0],top,box[2],bottom],raster);
  part.basis=visibleSlatMountAssumption;
}

/** Recover only scheduled parts that have one measured supporting bay and positive photographic evidence. */
export function recoverMeasuredWallParts(layout: FastPerception, views: readonly View[], raster: Pixels,
  notes: readonly SourceNote[], brief: string, seam: Seam) {
  if (views.length<2 || views.length!==layout.blocks.length || views.some(view=>!view.depthMm||!view.columns.length||!view.shells.length) ||
      !layout.sources.some(source=>source.image===layout.visualImage&&source.role==='appearance')) return;
  const cards=notes.filter(note=>note.role==='specification'&&note.transcribed&&!note.needsOriginal);
  const written=[brief,...cards.flatMap(card=>[...card.requirements,...card.layout])].flatMap(line=>line.split(/[.;\n]/u));
  if(!written.some(line=>/(?:реечн\p{L}*\s+панел|slatted\s+panel)/iu.test(line)&&!/без\s+реечн|не\s+добав|не\s+нуж/iu.test(line)))return;
  const order=specifiedStorageInventory(brief,cards);
  const signedMirror=order.wallMirrors===1 && !layout.accessories.some(item=>item.kind==='mirror');
  const signedHooks=layout.accessories.some(item=>item.kind==='hooks')?undefined:order.hooks;
  const hasWall=layout.accessories.some(item=>item.kind==='slats');
  const blocks=[...layout.blocks].sort((a,b)=>a.bbox[0]-b.bbox[0]);
  const byDimensions=blocks.map(block=>views.filter(view=>view.widthMm===block.dimensions?.widthMm&&
    view.heightMm===block.dimensions.heightMm));
  const unique=byDimensions.every(group=>group.length===1)&&new Set(byDimensions.flat()).size===views.length;
  if(!unique && (!views[0].image || views.some(view=>view.image!==views[0].image)))return;
  const measured=unique?byDimensions.map(group=>group[0]):[...views].sort((a,b)=>a.bounds.left-b.bounds.left);
  const candidates=blocks.flatMap((block,i)=>measuredOpenRuns(measured[i],pixels(block.bbox,raster)).flatMap(site=>{
    const marked=findExistingWall(layout,block,site.open,raster);
    if(marked.length>1) return [];
    const adjust=marked[0]&&extendsBehindLowModules(marked[0],site,raster,written);
    if(hasWall&&!signedMirror&&!signedHooks&&!adjust)return [];
    const known=layout.accessories.filter(item=>item.parentId===block.id||item.parentId===marked[0]?.id);
    const masks=known.filter(item=>['shelf','mirror','hooks'].includes(item.kind)).map(item=>pixels(item.bbox,raster));
    const upper:Box=[site.open[0],site.open[1],site.open[2],Math.round(site.open[1]+height(site.open)*.34)];
    const reading=measureSlatAppearance(raster,site.open,masks,site.scale)??measureSlatAppearance(raster,upper,masks,site.scale);
    if (!reading) return [];
    return [{site,block,existing:marked[0],reading,adjust}];
  }));
  if(candidates.length!==1)return;
  const {block,site,existing,reading,adjust}=candidates[0], {base,open}=site;
  if(existing&&adjust)registerSlatsAboveClosures(existing,block,site,raster,reading.pitchPx);
  const ids=new Set([...layout.blocks,...layout.accessories].map(item=>item.id));
  function add(kind:Accessory['kind'], parentId:string, box:Box, extra:Partial<Accessory>={}) {
    const stem='measured-wall-'+kind;
    let id=stem;
    for(let suffix=2;ids.has(id);suffix++)id=stem+'-'+suffix;
    ids.add(id);
    layout.accessories.push({id,parentId,kind,bbox:normalized(box,raster),...extra});
    return id;
  }
  const parentId=existing?.id??add('slats',block.id,base,{slatPitchMm:reading.slatPitchMm,slatWidthMm:reading.slatWidthMm,slatMinimumCount:reading.minimumCount});
  const mirror=signedMirror?reflectivePlate(raster,open,reading.pitchPx,seam):undefined;
  if(mirror)add('mirror',parentId,mirror);
  if(!signedHooks)return;
  const masks=layout.accessories.filter(item=>['shelf','mirror'].includes(item.kind)&&[parentId,block.id].includes(item.parentId)).map(item=>pixels(item.bbox,raster));
  const hooks=hookSupport(raster,open,reading.pitchPx,signedHooks,masks);
  if(hooks)add('hooks',parentId,hooks,{count:signedHooks});
}
