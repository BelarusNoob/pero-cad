import sharp from 'sharp';
import type { FastPerception } from './fast-perception.js';
import { refinePairedEdgePulls, requestsPhotographicDoorMilling } from './fast-appearance-edge-pull.js';
import { refinePhotographicMounting } from './fast-appearance-mount.js';
import { applyRasterCornerProfiles } from './fast-appearance-corners.js';
import { completePhotographicCasework, refineDoorAboveOpening, refineShoeBandBoundaries } from './fast-appearance-topology.js';
import { refineUnderSeatDrawerDatums } from './fast-casework-observation.js';
import { resolvePhotographicVerticalRows } from './fast-casework-repeat.js';
import { refinePhotoDrawerGaps } from './fast-appearance-drawer.js';
import { refinePhotoLightOwnership } from './fast-appearance-lighting.js';
import { preservePhotographicPocketOpening, refineOrphanPhotoPockets } from './fast-appearance-pocket.js';
import type { DimensionedView } from './fast-drawing.js';
import type { SourceNote } from './reference-context.js';
import { specifiedStorageInventory } from './storage-inventory.js';
import { refineSlatAppearance } from './fast-appearance-slats.js';
import { refinePhotographicHookRows, refinePhotographicShortHookRows } from './fast-appearance-hooks.js';
import { authoredFacadeFinishes, preservePhotoFaceFinishes, refineNicheLining } from './fast-appearance-materials.js';
import { recoverReflectedMirrorDoors } from './fast-appearance-mirrors.js';
import { reconcileMeasuredRoofBoards, reconcileMeasuredWallShelves, recoverMeasuredWallParts } from './fast-measured-wall.js';
import { registerSeatedCabinet } from './photo-seated-cabinet.js';
import { dimensionedPhotoClosureSeams } from './fast-appearance-closure-seams.js';
import { photoSeam as seam } from './photo-raster-edges.js';

type Box=[number,number,number,number];
type Block=FastPerception['blocks'][number];
type Pixels={data:Buffer;width:number;height:number};
const clamp=(v:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,v));
const span=(b:Box,axis:0|1)=>b[axis+2]-b[axis];
const union=(boxes:Box[]):Box=>[Math.min(...boxes.map(b=>b[0])),Math.min(...boxes.map(b=>b[1])),Math.max(...boxes.map(b=>b[2])),Math.max(...boxes.map(b=>b[3]))];
const valid=(b:Box)=>b[2]>b[0] && b[3]>b[1];
function coordinates(b:Box,p:Pixels,inPixels:boolean):Box {
  const k=[p.width,p.height,p.width,p.height];
  return b.map((v,i)=>inPixels?Math.round(v*k[i]/1000):clamp(Math.round(v*1000/k[i]),0,1000)) as Box;
}

function strongest(p:Pixels,axis:0|1,lo:number,hi:number,from:number,to:number,minStrength:number,expected?:number) {
  let best:number|undefined,bestScore=0;
  for(let at=Math.ceil(lo);at<=Math.floor(hi);at++){
    const e=seam(p,axis,at,from,to);
    if(e.strength<minStrength || e.coverage<.54)continue;
    const score=e.strength*e.coverage/(1+(expected===undefined?0:Math.abs(at-expected)*.025));
    if(score>bestScore){bestScore=score;best=at;}
  }
  return best;
}
function snap(p:Pixels,box:Box,fraction=.04): Box {
  const out:Box=[...box];
  for(const axis of [0,1] as const){
    const cross=axis===0?1:0, inset=Math.max(2,span(box,cross)*.045), radius=clamp(span(box,axis)*fraction,3,22);
    for(const edge of [axis,axis+2]){
      const mark=box[edge];
      out[edge]=strongest(p,axis,mark-radius,mark+radius,box[cross]+inset,box[cross+2]-inset,7,mark)??mark;
    }
  }
  return valid(out)?out:box;
}
function groupByDrawing(layout:FastPerception,views:readonly DimensionedView[]) {
  if(!views.length || layout.blocks.length<=views.length)return;
  const sorted=[...layout.blocks].sort((a,b)=>a.bbox[0]-b.bbox[0] || b.bbox[2]-a.bbox[2]);
  const gaps:{index:number;gap:number}[]=[];let end=sorted[0].bbox[2];
  for(let i=1;i<sorted.length;i++){gaps.push({index:i,gap:sorted[i].bbox[0]-end});end=Math.max(end,sorted[i].bbox[2]);}
  const splits=gaps.sort((a,b)=>b.gap-a.gap).slice(0,views.length-1);
  if(splits.some(g=>g.gap<20))return;
  const cuts=[0,...splits.map(x=>x.index).sort((a,b)=>a-b),sorted.length];
  const groups=views.map((_,i)=>sorted.slice(cuts[i],cuts[i+1]));
  const boxes=groups.map(arr=>union(arr.map(b=>b.bbox)));
  const scale=boxes.map((b,i)=>span(b,0)/views[i].widthMm);
  if(Math.max(...scale)>Math.min(...scale)*1.28)return;
  const mapping=new Map<string,string>();
  layout.blocks=groups.map((parts,i)=>{
    const base=parts.find(p=>p.dimensions?.widthMm===views[i].widthMm)??parts[0];
    for(const sub of parts)mapping.set(sub.id,base.id);
    return {...base,bbox:boxes[i],dimensions:{...base.dimensions,widthMm:views[i].widthMm,heightMm:views[i].heightMm,
      ...(views[i].depthMm&&{depthMm:views[i].depthMm})},faces:parts.flatMap(p=>p.faces)};
  });
  for(const item of layout.accessories)item.parentId=mapping.get(item.parentId)??item.parentId;
}

/** Some visual annotations give the bounds of one repeated door. Compare both readings with the real face seams. */
function fitRepeatedDoors(block: Block, view: DimensionedView, pixels: Pixels, bounds: Box) {
  const columns = [...view.columns].sort((a, b) => a.leftMm - b.leftMm);
  if (columns.length < 2) return;
  const scale = span(bounds, 0) / view.widthMm;
  const grid = [bounds[0], ...columns.slice(1).map((col, i) =>
    bounds[0] + (columns[i].rightMm + col.leftMm) / 2 * scale), bounds[2]];
  for (const face of block.faces) {
    const count = face.count ?? 1;
    if (count < 2 || count > columns.length || face.repeat === 'y' || face.kind === 'open') continue;
    const box = coordinates(face.bbox, pixels, true), width = span(box, 0), height = span(box, 1);
    const y1 = box[1] + height * .14, y2 = box[3] - height * .14;
    const line = (x: number, radius: number) => strongest(pixels, 0, x - radius, x + radius, y1, y2, 6, x);
    // Keep an already complete run, including multiple smaller doors on a single physical cupboard.
    if (Array.from({ length: count - 1 }, (_, i) => line(box[0] + (i + 1) * width / count, Math.max(2, width / count * .045)))
      .every(x => x !== undefined)) continue;
    const peers = block.faces.filter(other => other !== face).map(other => coordinates(other.bbox, pixels, true))
      .filter(b => Math.min(b[3], box[3]) - Math.max(b[1], box[1]) > height * .58);
    const candidates: { left: number; right: number }[] = [];
    for (let start = 0; start + count < grid.length; start++) {
      const left = grid[start], right = grid[start + count], cell = (right - left) / count;
      if (Math.abs(width - cell) > .17 * cell || peers.some(b => Math.min(right, b[2]) - Math.max(left, b[0]) > .20 * cell)) continue;
      const exemplar = grid.slice(start, start + count).some((x, offset) =>
        Math.abs(x - box[0]) < .13 * cell && Math.abs(grid[start + offset + 1] - box[2]) < .13 * cell);
      if (!exemplar) continue;
      const boundaries = grid.slice(start + 1, start + count);
      if (boundaries.some(x => line(x, Math.max(2, cell * .065)) === undefined)) continue;
      candidates.push({ left, right });
    }
    if (candidates.length !== 1) continue;
    const [{ left, right }] = candidates;
    face.bbox = coordinates([left, box[1], right, box[3]], pixels, false);
  }
}

function alignMeasuredFaceWidths(block: Block, view: DimensionedView, p: Pixels, bounds: Box) {
  const columns = [...view.columns].sort((a, b) => a.leftMm - b.leftMm);
  if (!columns.length) return;
  const walls = [...new Set(view.shells.flatMap(shell => [shell.leftMm, shell.rightMm]))];
  const grid = [0, ...columns.slice(1).map((col, i) => {
    const edge = walls.find(w => w >= columns[i].rightMm && w <= col.leftMm);
    return edge ?? (columns[i].rightMm + col.leftMm) / 2;
  }), view.widthMm].map(x => bounds[0] + x / view.widthMm * span(bounds, 0));
  for (const face of block.faces) {
    if (face.kind === 'open') continue;
    const b = coordinates(face.bbox, p, true), h = span(b, 1);
    const tol = clamp(span(b, 0) * .075, 3, 13);
    const edges = [b[0], b[2]].map(raw => {
      const near = grid.filter(x => Math.abs(x - raw) <= tol);
      if (near.length !== 1) return raw;
      const x = near[0];
      if (x === grid[0] || x === grid.at(-1)) return x;
      return strongest(p, 0, x-3, x+3, b[1]+.13*h, b[3]-.13*h, 7, x) ?? raw;
    });
    if (edges[1] > edges[0]) face.bbox = coordinates([edges[0], b[1], edges[1], b[3]], p, false);
  }
}

function mountWallAccessories(layout: FastPerception, block: Block, view: DimensionedView, p: Pixels, bounds: Box, shelf?: number[]) {
  const walls = layout.accessories.filter(a => a.kind === 'slats' && a.parentId === block.id);
  for (const part of layout.accessories) {
    if (!['shelf', 'mirror', 'hooks'].includes(part.kind)) continue;
    const b = coordinates(part.bbox, p, true);
    const owners = walls.filter(wall => {
      if (part.parentId !== block.id && part.parentId !== wall.id) return false;
      const wallBox = coordinates(wall.bbox, p, true);
      const overlapX = Math.min(b[2],wallBox[2])-Math.max(b[0],wallBox[0]);
      const overlapY = Math.min(b[3],wallBox[3])-Math.max(b[1],wallBox[1]);
      return overlapX >= span(b,0)*.89 && overlapY >= span(b,1)*.89;
    });
    if (owners.length !== 1) continue;
    const wall = owners[0];
    part.parentId = wall.id;
    if (part.kind !== 'shelf' || !shelf) continue;
    const panel = coordinates(wall.bbox,p,true);
    const width = shelf[0]/view.widthMm*span(bounds,0), thickness = shelf[2]/view.heightMm*span(bounds,1);
    if (width > span(panel,0) || Math.abs(width - span(b,0)) > width*.13) continue;
    const center = (b[0]+b[2])/2, middle = (panel[0]+panel[2])/2;
    const x = Math.abs(center-middle) <= Math.max(3,span(panel,0)*.035) ? middle-width/2 : center-width/2;
    if (x < panel[0] || x+width > panel[2]) continue;
    const y = strongest(p,1,b[1]-4,b[3]+4,x+3,x+width-3,15,b[3]);
    if (y !== undefined) part.bbox = coordinates([x,y-Math.max(2,thickness),x+width,y],p,false);
  }
}

function shelfSize(notes:readonly SourceNote[], brief='') {
  const sizes=[brief,...notes.filter(n=>n.role==='specification').flatMap(n=>n.requirements)].flatMap(text=>
    [...text.matchAll(/полк\p{L}*[^.\d]{0,30}(\d+(?:[.,]\d+)?)\s*[×xх]\s*(\d+(?:[.,]\d+)?)\s*[×хx]\s*(\d+(?:[.,]\d+)?)\s*мм/giu)]
      .map(m=>m.slice(1,4).map(v=>Number(v.replace(',','.')))));
  return sizes.length && sizes.every(a=>a.every((v,i)=>v===sizes[0][i])) ? sizes[0] : undefined;
}
export function refitPull(p:Pixels,face:Box,hint:Box,openAtEdge=false):Box|undefined {
  if(span(hint,1)<span(hint,0)*2.5 || span(face,1)<45)return;
  const cx=(hint[0]+hint[2])/2,cy=(hint[1]+hint[3])/2,h=span(face,1);
  const lo=Math.max(face[1]+2,hint[1]-h*.22),hi=Math.min(face[3]-2,hint[3]+h*.28);
  const margin=clamp(span(face,0)*.08,4,22);
  // When the observation identifies an edge grip, also examine that edge of the same leaf.
  const near=span(face,0)*.24;
  const x0=cx-face[0]<=near?Math.min(cx-margin,face[0]+1):cx-margin;
  const x1=face[2]-cx<=near?Math.max(cx+margin,face[2]-1):cx+margin;
  let best:{score:number;box:Box}|undefined;
  for(let x=Math.ceil(Math.max(5,face[0],x0));x<=Math.min(p.width-6,face[2],x1);x++){
    let start=-1,last=-1,total=0;
    for(let y=Math.max(2,Math.ceil(lo));y<=Math.min(p.height-2,hi+4);y++){
      const k=(y*p.width+x)*3;
      const contrast=[0,1,2].reduce((v,c)=>v+(p.data[k-15+c]+p.data[k+15+c])/6-p.data[k+c]/3,0);
      if(y<=hi && contrast>12){if(start<0)start=y;last=y;total+=Math.min(70,contrast);}
      else if(start>=0 && y-last>2) {
        const height=last-start+1, middle=(start+last)/2;
        // A long door seam clipped by the search window is not the pair of endpoints of a pull.
        const startVisible=start>Math.ceil(lo)+2, endVisible=last<Math.floor(hi)-2;
        // A milled grip can terminate at the top or bottom of its leaf. Its other
        // end must be independently visible. A continuous joint has neither end.
        const atTop=openAtEdge&&lo<=face[1]+3&&start<=Math.ceil(lo)+2;
        const atBottom=openAtEdge&&hi>=face[3]-3&&last>=Math.floor(hi)-2;
        if((startVisible&&endVisible || startVisible&&atBottom || endVisible&&atTop) &&
            height>=Math.max(12,h*.1) && height<=h*.84 && Math.abs(middle-cy)<h*.24){
          const score=total/(1+Math.abs(cx-x)*.08+Math.abs(middle-cy)/h);
          if(!best||score>best.score){
            const midY=Math.round(middle), inside=clamp(Math.round(height*.25),3,20);
            const dark=(column:number)=>{
              if(column<5||column>=p.width-5)return false;
              let hits=0;
              for(let yy=midY-inside;yy<=midY+inside;yy++){
                const i=(yy*p.width+column)*3;
                const contrast=[0,1,2].reduce((v,c)=>v+(p.data[i-15+c]+p.data[i+15+c])/6-p.data[i+c]/3,0);
                if(contrast>12)hits++;
              }
              return hits>(2*inside+1)*.7;
            };
            let l=x,r=x;
            while(l>x-5 && dark(l-1))l--;
            while(r<x+5 && dark(r+1))r++;
            best={score,box:[l,start,r+1,last+1]};
          }
        }
        start=-1;total=0;
      }
    }
  }
  return best?.box;
}

/** Refine photographed details from one raster of the original view. */
export async function refineConstructionDetails(layout:FastPerception,image:Buffer,
  options:{pulls?:boolean;hooks?:boolean;preservePocket?:FastPerception;preservePocketIdentity?:boolean;preserveBuiltPocket?:boolean;
    lighting?:boolean;brief?:string;notes?:readonly SourceNote[]}):Promise<FastPerception>{
  const hasPulls=options.pulls&&(requestsPhotographicDoorMilling(options.brief??'')||
    layout.blocks.some(b=>b.faces.some(f=>f.pull?.kind==='recessed')));
  const hasHooks=options.hooks&&layout.accessories.some(a=>a.kind==='hooks'&&(a.count===2||a.count===3));
  if(!image.length||!hasPulls&&!hasHooks&&!options.preservePocket&&!options.lighting)return layout;
  const raster=await sharp(image,{limitInputPixels:40_000_000}).rotate().resize({width:1500,height:1300,fit:'inside',withoutEnlargement:true})
    .removeAlpha().toColourspace('srgb').raw().toBuffer({resolveWithObject:true}).catch(()=>undefined);
  if(!raster)return layout;
  const output=structuredClone(layout);
  const pixels:Pixels={data:raster.data,width:raster.info.width,height:raster.info.height};
  const photograph=output.sources.some(source=>source.image===output.visualImage&&source.role==='appearance');
  if(hasPulls)for(const block of output.blocks){
    const paired=photograph?refinePairedEdgePulls(block,pixels,options.brief):undefined;
    for(const face of block.faces){
      if(paired?.has(face)||face.pull?.kind!=='recessed'||!face.pull.bbox||face.pull.milling!=='edge-open')continue;
      const refined=refitPull(pixels,coordinates(face.bbox,pixels,true),coordinates(face.pull.bbox,pixels,true),true);
      if(refined)face.pull.bbox=coordinates(refined,pixels,false);
    }
  }
  if(hasHooks&&photograph)refinePhotographicShortHookRows(output,pixels,options);
  if(photograph&&options.preservePocket)preservePhotographicPocketOpening(output,options.preservePocket,pixels,options.brief,options.notes,
    options.preservePocketIdentity,options.preserveBuiltPocket);
  if(photograph&&options.lighting)refinePhotoLightOwnership(output,pixels,options.brief,options.notes);
  return output;
}

export function refineConstructionPulls(layout:FastPerception,image:Buffer):Promise<FastPerception>{
  return refineConstructionDetails(layout,image,{pulls:true});
}

function alignLowCompartments(block:Block,view:DimensionedView,p:Pixels,bounds:Box) {
  if(!view.plinthMm || !view.columns.length)return;
  const sx=span(bounds,0)/view.widthMm,sy=span(bounds,1)/view.heightMm;
  for(const col of view.columns) {
    if(col.topMm>view.heightMm*.8) continue;
    const left=bounds[0]+col.leftMm*sx, right=bounds[0]+col.rightMm*sx;
    const movable=block.faces.filter(f=>{
      const b=coordinates(f.bbox,p,true), x=(b[0]+b[2])/2;
      return (f.kind==='drawer'||f.kind==='flap') && x>=left-2 && x<=right+2;
    });
    if(!movable.length || movable.some(f=>(f.count??1)>1 && f.repeat==='x'))continue;
    const distinct=(values:number[])=>[...new Set(values)].sort((a,b)=>b-a);
    const confirmed=col.shelves.filter(s=>s.confirmed && s.toMm>view.plinthMm! && s.toMm<col.topMm-10);
    const splits=confirmed.filter(s=>{
      const y=bounds[3]-s.toMm*sy, radius=clamp(span(bounds,1)*.047,7,34);
      return strongest(p,1,y-radius,y+radius,left+4,right-4,12,y)!==undefined;
    });
    if(!splits.length && movable.length>1)continue;
    const levels=distinct([col.topMm,...splits.map(s=>s.toMm),view.plinthMm]);
    const xlo=Math.min(...movable.map(f=>f.bbox[0])),xhi=Math.max(...movable.map(f=>f.bbox[2]));
    const ordered=[...movable].sort((a,b)=>a.bbox[1]-b.bbox[1]);
    block.faces=block.faces.filter(f=>!movable.includes(f));
    for(let i=1;i<levels.length;i++){
      const source=ordered[Math.min(i-1,ordered.length-1)];
      // Seat the compartment bounds at the signed drawing. The independently visible joint stays separate.
      const y1=Math.round((bounds[3]-levels[i-1]*sy)*1000/p.height),y2=Math.round((bounds[3]-levels[i]*sy)*1000/p.height);
      block.faces.push({...source,count:1,repeat:undefined,bbox:[xlo,y1,xhi,y2]});
    }
  }
}

function surfaceSignature(p:Pixels, b:Box):number[] {
  const values:number[]=[];
  for(const fraction of [.13,.32,.51,.73,.88]) {
    const colors:[number[],number[],number[]]=[[],[],[]];
    for(let x=1;x<=9;x++) for(const dy of [-.025,0,.025]){
      const xx=clamp(Math.round(b[0]+span(b,0)*(.12+.76*x/10)),0,p.width-1),
        yy=clamp(Math.round(b[1]+span(b,1)*(fraction+dy)),0,p.height-1), k=(yy*p.width+xx)*3;
      for(let c=0;c<3;c++)colors[c].push(p.data[k+c]);
    }
    const [r,g,bl]=colors.map(row=>row.sort((a,b)=>a-b)[Math.floor(row.length/2)]);
    values.push((r+g+bl)/5,r-g,g-bl);
  }
  return values;
}
function matchMirrorFinish(layout:FastPerception,source:FastPerception,p:Pixels,notes:readonly SourceNote[],brief:string,photograph:boolean) {
  const required=specifiedStorageInventory(brief,notes).mirrors;
  if(required===undefined)return;
  const known=layout.blocks.flatMap(b=>b.faces).filter(f=>f.kind==='mirror').reduce((sum,f)=>sum+(f.count??1),0);
  if(known>=required)return;
  const authored=authoredFacadeFinishes(layout,brief,notes);
  if(!known){
    const documents=notes.filter(note=>note.role==='specification'&&note.transcribed&&!note.needsOriginal);
    const signed=specifiedStorageInventory(brief,documents).mirrors;
    const opaque=[brief,...documents.flatMap(note=>[...note.requirements,...note.layout])].flatMap(text=>text.split(/[;.!?\n]/u)).some(text=>
      /(?<!\p{L})(?:все|кажд\p{L}*)\s+(?:двер|створк|фасад)\p{L}*[^;.!?\n]{0,70}(?:эмал|крашен|шпон|лдсп|мдф|деревян|wood|enamel)/iu.test(text)&&
      !/кроме|исключени|без\s+(?:покрыти|шпон|эмал)|основ[аыеу]|подложк|зеркал|либо|вариант/iu.test(text));
    if(photograph&&signed===required&&!opaque)recoverReflectedMirrorDoors(layout,source,p,required,authored);
    return;
  }
  const dist=(a:number[],b:number[])=>a.reduce((s,v,i)=>s+Math.abs(v-b[i]),0)/a.length;
  const candidates:{face:Block['faces'][number];score:number}[]=[];
  for(const block of layout.blocks){
    const mirrors=block.faces.filter(f=>f.kind==='mirror').map(f=>coordinates(f.bbox,p,true));
    if(!mirrors.length)continue;
    // Compare only physically neighbouring doors in the same band. Light wood in a different product is not a mirror.
    for(const face of block.faces.filter(f=>f.kind==='door'&&(!authored.has(f)||authored.get(f)==='front-mirror-silver-4'))){
      const bounds=coordinates(face.bbox,p,true), sig=surfaceSignature(p,bounds);
      const similar=mirrors.filter(m=>Math.abs(m[1]-bounds[1])<span(bounds,1)*.09 && Math.abs(m[3]-bounds[3])<span(bounds,1)*.09);
      if(!similar.length)continue;
      const score=Math.min(...similar.map(m=>dist(sig,surfaceSignature(p,m))));
      const other=block.faces.filter(f=>f!==face && f.kind==='door' &&
        Math.abs(f.bbox[1]-face.bbox[1])<(face.bbox[3]-face.bbox[1])*.08);
      const wood=other.length?Math.min(...other.map(f=>dist(sig,surfaceSignature(p,coordinates(f.bbox,p,true))))):Infinity;
      if(score<9 && score*1.35<wood) candidates.push({face,score});
    }
  }
  let remaining=required-known;
  for(const {face} of candidates.sort((a,b)=>a.score-b.score)){
    if((face.count??1)>remaining)continue;
    face.kind='mirror'; if(face.pull)face.pull.kind='edge';
    remaining-=face.count??1;
    if(!remaining)break;
  }
}

function refineOpenBayBoundary(layout:FastPerception,p:Pixels){
  if(layout.blocks.length!==1)return;
  const [block]=layout.blocks;
  const seat=layout.accessories.find(item=>item.parentId===block.id&&item.kind==='seat');
  const repeated=block.faces.filter(face=>face.kind==='door'&&(face.count??1)>1&&face.repeat!=='y');
  if(!seat||repeated.length!==1||block.faces.some(face=>face.kind==='mirror'))return;
  const openings=block.faces.filter(face=>face.kind==='open'&&
    Math.min(face.bbox[2],seat.bbox[2])-Math.max(face.bbox[0],seat.bbox[0])>=span(seat.bbox,0)*.7);
  if(!openings.length)return;
  const door=repeated[0],face=coordinates(door.bbox,p,true),bay=coordinates(union(openings.map(open=>open.bbox)),p,true);
  const width=span(coordinates(block.bbox,p,true),0), height=span(face,1);
  const right=bay[0]-face[2], left=face[0]-bay[2];
  const direction=right>0?1:left>0?-1:0;
  const gap=direction===1?right:left;
  if(!direction||gap<Math.max(9,width*.04)||gap>width*.25)return;
  const mark=direction===1?bay[0]:bay[2];
  const top=Math.max(face[1]+height*.16,bay[1]+height*.07), bottom=Math.min(face[1]+height*.59,bay[3]-height*.09);
  if(bottom-top<height*.27)return;
  const edge=strongest(p,0,mark-9,mark+9,top,bottom,18,mark);
  if(edge===undefined)return;
  const endpoint=direction===1?face[2]:face[0];
  const strip=(x:number):Box=>[x-5,top,x+5,bottom];
  const base=surfaceSignature(p,strip(endpoint-direction*14)), filled=surfaceSignature(p,strip((endpoint+edge)/2));
  const opposite=surfaceSignature(p,strip(edge+direction*16));
  const difference=(a:number[],b:number[])=>a.reduce((sum,value,i)=>sum+Math.abs(value-b[i]),0)/a.length;
  const same=difference(base,filled);
  if(same>14||difference(filled,opposite)<Math.max(13,same*1.8))return;
  door.bbox[direction===1?2:0]=clamp(Math.round(1000*edge/p.width),0,1000);
}

/** Split a repeated drawer annotation only when the expected number of long photographic seams is visible. */
function splitPhotographicDrawerStack(block: Block, p: Pixels, whole: Box) {
  const singleColumn = block.faces.length > 1 && block.faces.length <= 12 && block.faces.every(face =>
    face.kind === 'drawer' && (face.count ?? 1) === 1 && !face.pull?.bbox);
  const faces = [...block.faces].sort((a, b) => a.bbox[1] - b.bbox[1]);
  const stack = singleColumn && faces.every((face, i) => (!i || Math.abs(face.bbox[1] - faces[i - 1].bbox[3]) < 30) &&
    Math.abs(face.bbox[0] - faces[0].bbox[0]) < 28 && Math.abs(face.bbox[2] - faces[0].bbox[2]) < 28);
  const annotations: Block['faces'] = stack ? [{ ...faces[0], count: faces.length, repeat: 'y', bbox: union(faces.map(face => face.bbox)) }] : block.faces;
  const refined = annotations.flatMap(face => {
    const count = face.count ?? 1;
    if (face.kind !== 'drawer' || count < 2 || count > 12 || face.repeat !== 'y' || face.pull?.bbox) return [face];
    const box = coordinates(face.bbox, p, true), w = span(box, 0), h = span(box, 1);
    const row = h / count;
    if (w < 50 || row < 18) return [face];
    const center = (box[1] + box[3]) / 2, y1 = center - h * .32, y2 = center + h * .32;
    const broad = w > span(whole, 0) * .72;
    const [edgeLeft, edgeRight] = broad ? [whole[0], whole[2]] : [box[0], box[2]];
    const innerLeft = strongest(p, 0, edgeLeft + w * .025, edgeLeft + w * .16, y1, y2, 10);
    const innerRight = strongest(p, 0, edgeRight - w * .16, edgeRight - w * .025, y1, y2, 10);
    const hasFrame = innerLeft !== undefined && innerRight !== undefined && innerRight - innerLeft > w * .65 &&
      Math.abs((innerLeft - whole[0]) - (whole[2] - innerRight)) < w * .085;
    const left = hasFrame ? innerLeft : box[0], right = hasFrame ? innerRight : box[2];
    const from = left + (right - left) * .10, to = right - (right - left) * .10;
    const margin = Math.max(9, row * .41), candidates: { y: number; score: number }[] = [];
    for (let y = Math.ceil(box[1] + margin); y <= box[3] - margin; y++) {
      const edge = seam(p, 1, y, from, to);
      if (edge.coverage >= .66 && edge.strength >= 16) candidates.push({ y, score: edge.coverage * edge.strength });
    }
    const seams: number[] = [];
    for (const edge of candidates.sort((a, b) => b.score - a.score))
      if (seams.every(y => Math.abs(y - edge.y) > margin * .9)) seams.push(edge.y);
    if (seams.length !== count - 1) return [face];
    const top = hasFrame ? strongest(p, 1, box[1] + 4, box[1] + Math.min(row * .34, 25), from, to, 16) ?? box[1] : box[1];
    const reachesBottom = !block.dimensions?.plinthMm && broad && whole[3] > box[3] && whole[3] - box[3] < h * .16 &&
      strongest(p, 1, Math.max(seams[0] + margin, box[3] - 4), whole[3] - 6, from, to, 14) === undefined;
    const dividers = [top, ...seams.sort((a, b) => a - b), reachesBottom ? whole[3] : box[3]];
    const heights = dividers.slice(1).map((y, i) => y - dividers[i]);
    if (Math.min(...heights) < row * .32 || !hasFrame && Math.max(...heights) - Math.min(...heights) < row * .12) return [face];
    return heights.map((_, i) => ({ ...(stack ? faces[i] : face), count: 1, repeat: undefined,
      bbox: coordinates([left, dividers[i], right, dividers[i + 1]], p, false) }));
  });
  if (!stack || refined.length === faces.length) block.faces = refined;
}

/** Refine the bottom edge shared by two observed facade functions across one composition. */
function photographicClosureBottom(block: Block, p: Pixels, bounds: Box) {
  if (block.dimensions?.plinthMm !== undefined || !block.faces.some(face => face.kind === 'open')) return;
  const w = span(bounds, 0), h = span(bounds, 1);
  const doors = block.faces.filter(face => face.kind === 'door').map(face => coordinates(face.bbox, p, true))
    .filter(box => box[3] >= bounds[3] - h * .07);
  const drawers = block.faces.filter(face => face.kind === 'drawer').map(face => coordinates(face.bbox, p, true))
    .filter(box => box[3] >= bounds[3] - h * .07);
  if (!doors.length || !drawers.length) return;
  const a = union(doors), b = union(drawers);
  const common = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  if (common > w * .04 || span(a, 0) + span(b, 0) - common < w * .76 || Math.min(span(a, 0), span(b, 0)) < w * .14) return;
  const sample = (box: Box, at: number) => seam(p, 1, at, box[0] + span(box, 0) * .1, box[2] - span(box, 0) * .1);
  let best: number | undefined, score = 0;
  for (let y = Math.ceil(bounds[3] - h * .105); y <= bounds[3] - h * .017; y++) {
    const left = sample(a, y), right = sample(b, y);
    if (Math.min(left.coverage, right.coverage) < .78 || Math.min(left.strength, right.strength) < 14) continue;
    const strength = Math.sqrt(left.coverage * left.strength * right.coverage * right.strength);
    if (strength >= 23 && strength > score) { best = y; score = strength; }
  }
  if (best !== undefined) block.observedClosureBottom = Math.round(best * 1000 / p.height);
}

export async function refineFacadeLayout(source:FastPerception, image:Buffer, views:readonly DimensionedView[], notes:readonly SourceNote[], brief='') {
  const layout=structuredClone(source), raster=await sharp(image,{limitInputPixels:40_000_000}).rotate().resize({
    width:1500,height:1300,fit:'inside',withoutEnlargement:true}).removeAlpha().toColourspace('srgb').raw().toBuffer({resolveWithObject:true});
  const p:Pixels={data:raster.data,width:raster.info.width,height:raster.info.height};
  const observedShelf=shelfSize(notes);
  const knownCards=notes.filter(note=>note.role==='specification'&&note.transcribed&&!note.needsOriginal);
  const signedShelf=views.length?shelfSize(knownCards,brief):undefined;
  const authoredBoards=[brief,...knownCards.flatMap(card=>[...card.requirements,...card.layout])].join('\n');
  const roofOcclusions:Pick<FastPerception['accessories'][number],'parentId'|'bbox'>[]=[];
  const photograph=layout.sources.some(source=>source.image===layout.visualImage&&source.role==='appearance');
  if (photograph && !views.length) for (const block of layout.blocks) resolvePhotographicVerticalRows(block);
  if(photograph)preservePhotoFaceFinishes(layout,p,brief,notes);
  if(photograph && !views.length) {
    refineOpenBayBoundary(layout,p);
    completePhotographicCasework(layout,p,brief,notes);
    const register=()=>registerSeatedCabinet(layout,p,(...args)=>strongest(p,...args),(...args)=>seam(p,...args),brief,notes);
    register();
    const [block]=layout.blocks;
    if(layout.blocks.length===1&&!block.photoFrontAspect&&layout.accessories.some(item=>item.parentId===block.id&&item.kind==='seat')){
      const previous=block.faces.filter(face=>face.kind==='door').map(face=>face.bbox.join(',')).join('|');
      refinePairedEdgePulls(block,p,brief);
      const revised=block.faces.filter(face=>face.kind==='door').map(face=>face.bbox.join(',')).join('|');
      if(previous!==revised)register();
    }
  }
  groupByDrawing(layout,views);
  if(photograph)recoverMeasuredWallParts(layout,views,p,notes,brief,(...args)=>strongest(p,...args));
  const ordered=[...layout.blocks].sort((a,b)=>a.bbox[0]-b.bbox[0]);
  for(const [index,block] of ordered.entries()){
    const original=coordinates(block.bbox,p,true), bounds=block.photoFrontAspect ? original : snap(p,original,.022);
    // A recessed plinth often makes a stronger stripe than the bottom of the product.
    // Keep the exterior envelope distinct from this interior seam.
    if (Math.abs(bounds[3]-original[3])>Math.max(4,span(original,1)*.015)) bounds[3]=original[3];
    block.bbox=coordinates(bounds,p,false);
    const view=views.length===ordered.length?views[index]:undefined;
    if(view)fitRepeatedDoors(block,view,p,bounds);
    const paired=photograph?refinePairedEdgePulls(block,p,brief):undefined;
    const tier=view?.topBox?.heightMm??block.dimensions?.topTierMm;
    const blockHeight=view?.heightMm??block.dimensions?.heightMm;
    const extra:Block['faces']=[];
    for(const face of block.faces) {
      if(face.kind==='open')continue;
      const registered=photograph&&!view&&!tier&&block.photoFrontAspect&&face.kind==='door'&&
        face.bbox[1]===block.bbox[1]&&face.bbox[3]===block.bbox[3];
      let measured=coordinates(face.bbox,p,true);
      if(!registered)measured=snap(p,measured,.025);
      if(tier && blockHeight && span(measured,1)>span(bounds,1)*.60 && Math.abs(measured[1]-bounds[1])<span(bounds,1)*.06 &&
          (face.kind==='door'||face.kind==='mirror')){
        const proposed=span(bounds,1)*tier/blockHeight;
        const y=strongest(p,1,bounds[1]+Math.max(8,proposed*.5),bounds[1]+Math.min(span(bounds,1)*.38,proposed*1.5),
          measured[0]+3,measured[2]-3,17);
        if(y && y>measured[1]+5){
          const upperAlreadyMarked=block.faces.some(other=>{
            if(other===face||other.kind==='open')return false;
            const b=coordinates(other.bbox,p,true);
            const overlap=Math.min(b[2],measured[2])-Math.max(b[0],measured[0]);
            return overlap>=span(measured,0)*.8 && Math.abs(b[1]-measured[1])<span(bounds,1)*.04 &&
              Math.abs(b[3]-y)<Math.max(5,span(bounds,1)*.035);
          });
          if(!upperAlreadyMarked)extra.push({kind:'door',bbox:coordinates([measured[0],measured[1],measured[2],y],p,false),
            ...(face.count&&{count:face.count,repeat:'x'})});
          measured=[measured[0],y,measured[2],measured[3]];
        }
      }
      if(!registered)face.bbox=coordinates(measured,p,false);
      if(!paired?.has(face)&&face.pull?.bbox&&!face.pull.sameFinish){const better=refitPull(p,measured,coordinates(face.pull.bbox,p,true),face.pull.milling==='edge-open');if(better)face.pull.bbox=coordinates(better,p,false);}
    }
    block.faces.push(...extra);
    if (!views.length) {
      splitPhotographicDrawerStack(block, p, bounds);
      if (!block.photoFrontAspect) photographicClosureBottom(block, p, bounds);
    }
    if(view)alignMeasuredFaceWidths(block,view,p,bounds);
    if(view&&photograph){
      const closureSeams=dimensionedPhotoClosureSeams(p,view,bounds,(...args)=>strongest(p,...args));
      if(closureSeams.length)block.observedClosureSeams=closureSeams;
      else delete block.observedClosureSeams;
    }
    if(view)alignLowCompartments(block,view,p,bounds);
    if(view&&photograph)roofOcclusions.push(...reconcileMeasuredRoofBoards(layout,block,view,bounds,p,authoredBoards,(...args)=>strongest(p,...args)));
    if (photograph) refinePhotoDrawerGaps(block, p, brief, notes);
    const wall=layout.accessories.find(a=>a.parentId===block.id && a.kind==='slats');
    if(wall && view?.shells.length){
      const lower=view.shells.filter(s=>s.topMm<view.heightMm*.82);
      const sx=(x:number)=>block.bbox[0]+x*span(block.bbox,0)/view.widthMm;
      const sy=(y:number)=>block.bbox[3]-y*span(block.bbox,1)/view.heightMm;
      const support=lower.filter(s=>sx(s.rightMm)>wall.bbox[0]+6 && sx(s.leftMm)<wall.bbox[2]-6);
      if(support.length) {
        const x1=sx(support[0].leftMm), x2=sx(support.at(-1)!.rightMm), low=sy(Math.min(...support.map(s=>s.topMm)));
        if(Math.abs(x1-wall.bbox[0])<span(block.bbox,0)*.07 && Math.abs(x2-wall.bbox[2])<span(block.bbox,0)*.07) {
          wall.bbox[0]=Math.round(x1); wall.bbox[2]=Math.round(x2);
          if(Math.abs(wall.bbox[3]-low)<span(block.bbox,1)*.14)wall.bbox[3]=Math.round(low);
          if(Math.abs(wall.bbox[1]-block.bbox[1])<span(block.bbox,1)*.04)wall.bbox[1]=block.bbox[1];
        }
      }
    }
    if(view && wall){
      mountWallAccessories(layout,block,view,p,bounds,observedShelf);
      if(photograph && signedShelf) reconcileMeasuredWallShelves(layout,wall,view,bounds,p,signedShelf,
        authoredBoards,(...args)=>strongest(p,...args));
    }
    if(!wall || !observedShelf || layout.accessories.some(a=>a.kind==='shelf' && (a.parentId===block.id || a.parentId===wall.id)))continue;
    const physicalWidth=view?.widthMm??block.dimensions?.widthMm;
    if(!physicalWidth || !blockHeight)continue;
    const wallBox=coordinates(wall.bbox,p,true);
    const w=observedShelf[0]*span(bounds,0)/physicalWidth, thick=observedShelf[2]*span(bounds,1)/blockHeight;
    if(w<10 || w>span(wallBox,0)*1.17)continue;
    const x=(wallBox[0]+wallBox[2]-w)/2;
    const y=strongest(p,1,wallBox[1]+8,wallBox[1]+span(wallBox,1)*.56,x+4,x+w-4,20);
    if(!y)continue;
    let id='wall-shelf-'+(index+1);
    while([...layout.blocks,...layout.accessories].some(item=>item.id===id))id+='s';
    layout.accessories.push({id,parentId:wall.id,kind:'shelf',bbox:coordinates([x,y-Math.max(2,thick),x+w,y],p,false),
      depthMm:observedShelf[1],thicknessMm:observedShelf[2]});
  }
  matchMirrorFinish(layout,source,p,notes,brief,photograph);
  if (photograph && !views.length) {
    const authored=[brief,...notes.filter(note=>note.role==='specification'&&note.transcribed&&!note.needsOriginal)
      .flatMap(note=>note.requirements)].join('\n');
    for(const block of layout.blocks)refineDoorAboveOpening(block,p,authored);
    refineUnderSeatDrawerDatums(layout, p, brief, notes);
  }
  if (photograph) {
    refinePhotoLightOwnership(layout,p,brief,notes);
    const pockets = refineOrphanPhotoPockets(layout, p, !views.length, brief, notes);
    if(pockets.verified.size)refinePhotoLightOwnership(layout,p,brief,notes);
    if (!views.length && (pockets.joinedSill || pockets.verified.size && !layout.blocks[0]?.photoFrontAspect))
      registerSeatedCabinet(layout,p,(...args)=>strongest(p,...args),(...args)=>seam(p,...args),brief,notes,pockets.verified);
  }
  if(photograph)refinePhotographicShortHookRows(layout,p,{brief,notes});
  if (!views.length) refinePhotographicHookRows(layout, p, {brief,notes});
  if (photograph && !views.length) refinePhotographicMounting(layout, source, p);
  if (photograph) {
    if(!views.length)refineShoeBandBoundaries(layout,p,[brief,...notes
      .filter(note=>note.role==='specification'&&note.transcribed&&!note.needsOriginal).flatMap(note=>note.requirements)].join('\n'));
    preservePhotoFaceFinishes(layout,p,brief,notes);
    refineNicheLining(layout,p,brief,notes);
  }
  const profiled=photograph?applyRasterCornerProfiles(layout,p):layout;
  if(photograph)for(const block of profiled.blocks){
    if(block.drawerPhotoDatums?.elevation)refinePhotoDrawerGaps(block,p,brief,notes);
  }
  return refineSlatAppearance(profiled,p,views,notes,roofOcclusions);
}
