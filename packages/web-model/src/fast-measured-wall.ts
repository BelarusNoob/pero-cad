import { measureSlatAppearance, visibleSlatBoundary, visibleSlatMountAssumption } from './fast-appearance-slats.js';
import type { DimensionedView, DrawingShell } from './fast-drawing.js';
import type { FastPerception } from './fast-perception.js';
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
