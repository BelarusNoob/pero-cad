import type { FastPerception } from './fast-perception.js';
import { hasSpecifiedHookCount, refinePhotographicHookRows } from './fast-appearance-hooks.js';
import { refineOrphanPhotoPockets } from './fast-appearance-pocket.js';
import type { SourceNote } from './reference-context.js';
import { photographicSeatEdges } from './photo-raster-edges.js';
import { statesStationarySeatBase, supportsUnderSeatDrawer } from './fast-casework-observation.js';

type Block = FastPerception['blocks'][number];
type Face = Block['faces'][number];
type Accessory = FastPerception['accessories'][number];
type Box = Block['bbox'];
type Boundary = (axis: 0 | 1, low: number, high: number, from: number, to: number, strength: number, expected?: number) => number | undefined;
type Contrast = (axis: 0 | 1, at: number, from: number, to: number) => { strength: number; coverage: number };
type Pixels = { data: Buffer; width: number; height: number };

const span = (b: Box, axis: 0 | 1) => b[axis + 2] - b[axis];
const intersection = (a: Box, b: Box) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
const envelope = (all: Box[]): Box => [Math.min(...all.map(b => b[0])), Math.min(...all.map(b => b[1])),
  Math.max(...all.map(b => b[2])), Math.max(...all.map(b => b[3]))];
const anchoredPanel = /крюч|open|открыт|задн\p{L}*\s+панел|облицов/iu;
const separateFront = /фальшпанел|(?:отдельн|закрыт|глух)\p{L}*\s+(?:фасад|створк|панел)|(?:closed|separate) (?:front|filler|door|panel)/iu;
const mountedBoard = /монтажн\p{L}*\s+(?:доск|планк)|(?:отдельн|накладн)\p{L}*\s+(?:доск|планк|вешалк)|(?:mounting|separate) (?:board|rail)/iu;
const roundLightSpecified = /(?:кругл|точечн|потолочн)\p{L}*\s+(?:встроенн\p{L}*\s+)?(?:светильник|ламп)\p{L}*|\b(?:downlight|spotlight)s?\b/iu;

/** Locate a dark joint, or its outward edge when registering an exterior datum. */
export function measuredDoorJoint(image:Pixels,hint:number,top:number,bottom:number,edge:'centre'|'left'|'right'='centre') {
  const center=Math.round(hint), radius=5;
  if(center<radius||center+radius>=image.width||top<0||bottom>=image.height||bottom-top<45)return hint;
  const first=center-radius, band=(bottom-top)/3;
  const votes:Array<number|undefined>=[];
  let polarity=0;
  for(let part=0;part<3;part++){
    const from=Math.ceil(top+part*band), to=Math.floor(top+(part+1)*band), stride=Math.max(1,Math.floor((to-from)/48));
    const profile=Array.from({length:2*radius+1},(_,x)=>{
      const light:number[]=[];
      for(let y=from;y<=to;y+=stride){
        const at=(y*image.width+first+x)*3;
        light.push(.26*image.data[at]+.58*image.data[at+1]+.16*image.data[at+2]);
      }
      return light.sort((a,b)=>a-b)[Math.floor(light.length/2)];
    });
    const leftSurface=(profile[0]+profile[1])/2,rightSurface=(profile.at(-1)!+profile.at(-2)!)/2;
    const change=rightSurface-leftSurface;
    if(edge!=='centre'){
      // A narrow shadow on the same facing does not establish an exterior edge.
      if(Math.abs(change)<20||polarity&&polarity!==Math.sign(change))return hint;
      polarity=Math.sign(change);
    }
    const surrounding=Math.min(leftSurface,rightSurface);
    const differences=profile.map(value=>surrounding-value), peak=Math.max(...differences);
    const gap=differences.flatMap((depth,x)=>depth>=Math.max(13,peak*.25)?[{x,depth}]:[]);
    const left=gap[0]?.x,right=gap.at(-1)?.x;
    if(peak<20||left===undefined||right===undefined||left<=1||right>=2*radius-1||gap.length>4||right-left!==gap.length-1){
      votes.push(undefined);continue;
    }
    if(edge==='centre'){
      votes.push(first+.5+gap.reduce((sum,{x,depth})=>sum+x*depth,0)/gap.reduce((sum,{depth})=>sum+depth,0));
    }else{
      const half=peak/2, core=gap.filter(({depth})=>depth>=half);
      const pivot=edge==='left'?core[0]:core.at(-1)!;
      const outside=edge==='left'?pivot.x-1:pivot.x+1;
      const fraction=(half-differences[outside])/(pivot.depth-differences[outside]);
      votes.push(first+outside+.5+(edge==='left'?fraction:-fraction));
    }
  }
  const proven=votes.filter((vote):vote is number=>vote!==undefined);
  return proven.length===votes.length&&Math.max(...proven)-Math.min(...proven)<=.9 ?
    proven.reduce((sum,value)=>sum+value,0)/proven.length : hint;
}

function panelEdge(image: Pixels, contrast: Contrast, axis: 0 | 1, low: number, high: number, cross: [number, number],
  own: number, interior: -1 | 1) {
  const limits = [image.width, image.height];
  const colors = new Map<number, number[]>();
  const color = (at: number) => {
    const center = Math.round(at), prior = colors.get(center);
    if (prior) return prior;
    const lines: number[][] = [[], [], []];
    for (let along = Math.ceil(cross[0]); along <= Math.floor(cross[1]); along += Math.max(1, Math.floor((cross[1] - cross[0]) / 65))) {
      if (along < 0 || along >= limits[1 - axis]) continue;
      for (const offset of [-1, 0, 1]) {
        const line = center + offset;
        if (line < 0 || line >= limits[axis]) continue;
        const i = (axis === 0 ? along * image.width + line : line * image.width + along) * 3;
        for (let c = 0; c < 3; c++) lines[c].push(image.data[i + c]);
      }
    }
    const value = lines.map(row => row.sort((a, b) => a - b)[Math.floor(row.length / 2)]);
    colors.set(center, value);
    return value;
  };
  const sample = color(own);
  const distance = (point: number[]) => Math.hypot(...point.map((value, i) => value - sample[i])) / Math.sqrt(3);
  const roof = axis === 1 && interior === 1;
  const nearPaint = (at: number) => {
    if (!roof) return true;
    const inside = color(at + 4), outside = color(at - 4);
    return distance(inside) <= 10 || inside.reduce((sum, value, i) => sum + (value - sample[i]) * (outside[i] - sample[i]), 0) <= 0;
  };
  let found: number | undefined, score = 0;
  for (let at = Math.max(6, Math.ceil(low)); at <= Math.min(limits[axis] - 7, Math.floor(high)); at++) {
    const edge = contrast(axis, at, ...cross);
    if (edge.coverage < .64 || edge.strength < 13) continue;
    const inside = distance(color(at + interior * 5)), outside = distance(color(at - interior * 5));
    if (inside >= 27 || !nearPaint(at) || !roof && !(outside - inside >= 11 && inside < outside * .73)) continue;
    const separation = roof ? 1 : Math.min(1, (outside - inside) / 22);
    const value = edge.coverage * edge.strength * separation / (1 + inside * .085);
    if (value > score) { found = at; score = value; }
  }
  if (found === undefined) return;
  const point = found;
  const around = [point - 3, point - 2, point - 1, point, point + 1, point + 2, point + 3];
  const local = around.filter(nearPaint).map(at => {
    const before = color(at - 1), after = color(at + 1);
    return { at, gradient: Math.hypot(...before.map((value, i) => value - after[i])) };
  });
  return local.sort((a, b) => b.gradient - a.gradient || Math.abs(a.at - point) - Math.abs(b.at - point))[0].at;
}

function doorSideInFrame(size:Pixels,outer:number,inner:1|-1,closed:Box,yBand:[number,number],w:number,h:number,
  measure:Boundary,contrast:Contrast) {
  const reach=Math.max(17,w*.062), roofReach=Math.min(45,h*.045);
  let best:{x:number;score:number}|undefined;
  for(let x=Math.max(9,Math.ceil(outer-w*.13));x<=Math.min(size.width-9,Math.floor(outer+w*.13));x++){
    const side=contrast(0,x,...yBand);
    if(side.coverage<.65||side.strength<15)continue;
    const inside=[x+inner*6,x+inner*reach].sort((a,b)=>a-b) as [number,number];
    const outside=[x-inner*5,x-inner*reach].map(value=>Math.max(2,Math.min(size.width-3,value)))
      .sort((a,b)=>a-b) as [number,number];
    if(outside[1]-outside[0]<10)continue;
    const top=measure(1,closed[1]-roofReach,closed[1]+roofReach,...inside,16,closed[1]);
    if(top===undefined)continue;
    const localRoof=contrast(1,top,...inside), otherRoof=contrast(1,top,...outside);
    if(localRoof.coverage<.67||otherRoof.coverage*otherRoof.strength>localRoof.coverage*localRoof.strength*.55)continue;
    const score=side.coverage*side.strength+localRoof.coverage*localRoof.strength*.25;
    if(!best||score>best.score)best={x,score};
  }
  return best?.x;
}

function continuousLining(image: Pixels, joint: number, left: number, right: number) {
  const y = Math.round(joint);
  if (y < 11 || y + 11 >= image.height || right - left < 30) return false;
  let valid = 0, matching = 0;
  for (let x = Math.ceil(left + (right - left) * .16); x < right - (right - left) * .18; x += 3) {
    const tint = (low: number, high: number) => {
      let r = 0, g = 0, b = 0;
      for (let y = low; y <= high; y++) {
        const i = (y * image.width + x) * 3;
        r += image.data[i]; g += image.data[i + 1]; b += image.data[i + 2];
      }
      const sum = r + g + b;
      return sum >= 120 ? [(r - b) / sum, (g - b) / sum] : undefined;
    };
    const upper = tint(y - 10, y - 5), lower = tint(y + 5, y + 10);
    if (!upper || !lower) continue;
    valid++;
    if (Math.hypot(upper[0] - lower[0], upper[1] - lower[1]) < .065) matching++;
  }
  return valid >= 8 && matching / valid >= .67;
}

function looksLikeSameLining(image: Pixels, a: Box, b: Box) {
  const left = Math.max(a[0], b[0]), right = Math.min(a[2], b[2]);
  const tint = (box: Box, x: number) => {
    let r = 0, g = 0, b = 0;
    for (let y = Math.ceil(box[1] + span(box, 1) * .22); y < box[3] - span(box, 1) * .22; y += 2) {
      const offset = (y * image.width + x) * 3;
      r += image.data[offset];
      g += image.data[offset + 1];
      b += image.data[offset + 2];
    }
    const total = Math.max(1, r + g + b);
    return [(r - b) / total, (g - b) / total];
  };
  if (right - left < 36) return false;
  const samples = Array.from({ length: 17 }, (_, i) => Math.round(left + (right - left) * (.14 + .72 * i / 16)));
  return samples.filter(x => {
    const [ar, ag] = tint(a, x), [br, bg] = tint(b, x);
    return Math.min(ar, br) > .025 && Math.hypot(ar - br, ag - bg) < .075;
  }).length >= 11;
}

function passesLiningJoint(image: Pixels, top: Box, bottom: Box) {
  const joint=Math.round((top[3]+bottom[1])/2), left=Math.max(top[0],bottom[0]), right=Math.min(top[2],bottom[2]);
  if(!continuousLining(image,joint,left,right))return false;
  const exposure=(x:number,start:number)=>{
    let luma=0;
    for(let y=start;y<start+6;y++){
      const offset=(y*image.width+x)*3;
      luma+=.26*image.data[offset]+.58*image.data[offset+1]+.16*image.data[offset+2];
    }
    return luma/6;
  };
  const votes=Array.from({length:19},(_,i)=>Math.round(left+(right-left)*(.15+.70*i/18))).filter(x=>{
    const a=exposure(x,joint-11),b=exposure(x,joint+6);
    return Math.abs(a-b)<=12 + Math.min(a,b)*.08;
  });
  // A narrow seam may divide two pieces of the same lining. A sustained
  // brightness step is evidence of a different surface or a cast shadow.
  return votes.length>=14;
}

const liningAlias = (item: Accessory) => item.kind === 'panel' &&
  (item.projection === undefined || item.projection === 'flush') && !separateFront.test(item.basis ?? '') && !mountedBoard.test(item.basis ?? '') &&
  [item.widthMm, item.heightMm, item.depthMm, item.thicknessMm].every(mm => mm === undefined);

/** The photograph may describe a lining as one panel, multiple panels or directly as a cabinet surface. */
function backingParents(layout: FastPerception, block: Block) {
  const panels = new Map(layout.accessories.filter(liningAlias).map(item => [item.id, item]));
  const owns = (panel: Box, fitting: Box) => intersection(fitting, panel) >= span(fitting, 0) * .85 &&
    fitting[1] >= panel[1] && fitting[3] <= panel[3];
  const supports = new Map<Accessory, Accessory[]>();
  for (const fitting of layout.accessories) {
    if (fitting.kind !== 'hooks') continue;
    let owner = fitting.parentId, box = fitting.bbox;
    const chain: Accessory[] = [];
    while (owner !== block.id) {
      const panel = panels.get(owner);
      if (!panel || chain.includes(panel) || !owns(panel.bbox, box) || !owns(block.bbox, panel.bbox)) break;
      chain.push(panel);
      owner = panel.parentId;
      box = panel.bbox;
    }
    if (owner === block.id) supports.set(fitting, chain);
  }
  return supports;
}

type RecoveredSupport = { fields: Set<Face>; panels: Set<Accessory>; hooks: Accessory[] };

/** Register an exposed back from the light, visible return, and the wood carrying the fittings. */
function readUnmarkedBacking({layout,block,bay,hosts,lanes,parents,lining,benchTop,image,relative,brief,notes}: {
  layout: FastPerception; block: Block; bay: Face; hosts: Face[]; lanes: Face[]; parents: ReadonlyMap<Accessory, Accessory[]>;
  lining: [number,number]; benchTop: number; image: Pixels; relative: (box:Box,toPixels:boolean)=>Box;
  brief: string; notes: readonly SourceNote[];
}): RecoveredSupport | undefined {
  const whole = relative([lining[0], relative(bay.bbox,true)[1], lining[1], benchTop],false);
  const wide = (b: Box) => intersection(b,whole) >= span(whole,0)*.84 && intersection(b,whole) >= span(b,0)*.75;
  const close = Math.max(6,span(block.bbox,1)*.022);
  const explains = (b: Box) => wide(b) && b[1]>=whole[1]-close && b[3]<=whole[3]+close && span(b,1)>=close*2;
  const fields = new Set(hosts.filter(face=>face.kind==='fixed'&&!face.pull&&!face.openingCell&&(face.count??1)===1&&
    !separateFront.test(face.basis??'')&&explains(face.bbox)));
  const possiblePanels = new Set([...parents.values()].flat().filter(part=>explains(part.bbox)));
  for (const part of layout.accessories) if (liningAlias(part)&&part.parentId===block.id&&explains(part.bbox))possiblePanels.add(part);
  if (!fields.size&&!possiblePanels.size) return;
  const hooks = [...parents].flatMap(([item,chain])=>{
    const b=item.bbox,center=(b[0]+b[2])/2;
    return chain.every(panel=>possiblePanels.has(panel))&&center>=whole[0]&&center<=whole[2]&&
      intersection(b,whole)>=span(b,0)*.76&&b[1]>=whole[1]&&b[3]<whole[3]-close?[item]:[];
  });
  if (!hooks.length) return;
  if (lanes.some(face=>face.openingCell||!wide(face.bbox)))return;
  const trial = structuredClone({...layout,blocks:[{...block,faces:[...block.faces.filter(face=>!fields.has(face)&&!lanes.includes(face)),bay]}]});
  const {verified}=refineOrphanPhotoPockets(trial,image,true,brief,notes);
  const openings=trial.blocks[0].pockets?.filter(pocket=>verified.has(pocket.id)&&wide(pocket.opening));
  if(openings?.length!==1)return;
  const [hole]=openings;
  if(hooks.some(item=>item.bbox[3]>hole.opening[1]-close*.5))return;
  const patches=[...fields,...possiblePanels,...lanes].map(part=>part.bbox)
    .filter(box=>box[1]<hole.opening[1]-close).sort((a,b)=>a[1]-b[1]);
  if(!patches.length||patches[0][1]>whole[1]+span(whole,1)*.13)return;
  let through=patches[0];
  for(const patch of patches.slice(1)){
    if(patch[3]<=through[3])continue;
    if(patch[1]>=hole.opening[1]-close)break;
    if(patch[1]>through[3]+close)return;
    if(Math.abs(patch[1]-through[3])<=close){
      const visible=(b:Box):Box=>[Math.max(b[0],whole[0]),b[1],Math.min(b[2],whole[2]),b[3]];
      if(!passesLiningJoint(image,relative(visible(through),true),relative(visible(patch),true)))return;
    }
    through=patch;
  }
  if(through[3]<hole.opening[1]-close)return;
  // Only aliases whose children have also been assigned to this measured plane may be removed.
  const assigned=new Set<Accessory>([...hooks,...possiblePanels]);
  if(layout.accessories.some(part=>!assigned.has(part)&&[...possiblePanels].some(panel=>part.parentId===panel.id)))return;
  return {fields,panels:possiblePanels,hooks};
}

function readHookLiningRun({layout,block,hosts,lanes,bay,usesHooks,relative,image,brief,notes}: {
  layout:FastPerception;block:Block;hosts:Face[];lanes:Face[];bay:Face;usesHooks:(bounds:Box)=>boolean;
  relative:(bbox:Box,toPixels:boolean)=>Box;image:Pixels;brief:string;notes:readonly SourceNote[];
}) {
  const spanX=span(bay.bbox,0), sameLane=(box:Box)=>intersection(box,bay.bbox)>=.82*Math.max(span(box,0),spanX);
  const ordered=[...lanes].sort((a,b)=>a.bbox[1]-b.bbox[1]), [opening]=ordered;
  const tolerance=Math.max(6,Math.min(16,span(block.bbox,1)*.015));
  const fields=hosts.filter(face=>face.kind==='fixed'&&!face.pull&&!face.openingCell&&(face.count??1)===1&&
    !separateFront.test(face.basis??'')&&sameLane(face.bbox)&&span(face.bbox,1)>=tolerance*3&&
    face.bbox[3]<=opening.bbox[1]+tolerance).sort((a,b)=>a.bbox[1]-b.bbox[1]);
  if(fields.length<2||!fields.some(face=>usesHooks(face.bbox))||!lanes.every(face=>sameLane(face.bbox)))return;
  if(Math.abs(fields[0].bbox[1]-bay.bbox[1])>Math.max(tolerance*3,span(bay.bbox,1)*.05))return;
  if(Math.abs(fields.at(-1)!.bbox[3]-opening.bbox[1])>tolerance||fields.slice(1).some((face,i)=>{
    const previous=fields[i];
    return Math.abs(previous.bbox[3]-face.bbox[1])>tolerance||!passesLiningJoint(image,relative(previous.bbox,true),relative(face.bbox,true));
  }))return;

  // The model may have annotated the lit recess as its own open cell. Probe
  // the complete lane and merge only joints which coincide with its reveal.
  const probe=structuredClone({...layout,blocks:[{...block,faces:block.faces.flatMap(face=>
    face===opening?[bay]:fields.includes(face)||lanes.includes(face)?[]:[face])}]});
  const {verified}=refineOrphanPhotoPockets(probe,image,true,brief,notes);
  const aperture=probe.blocks[0].pockets?.filter(item=>verified.has(item.id)&&
    Math.abs(item.opening[1]-fields.at(-1)!.bbox[3])<=tolerance);
  if(aperture?.length!==1)return;
  const edges=[aperture[0].opening[1],aperture[0].opening[3]];
  if(ordered.slice(1).some((face,i)=>Math.abs(ordered[i].bbox[3]-face.bbox[1])>tolerance||
    edges.every(edge=>Math.abs(edge-face.bbox[1])>tolerance)))return;
  return new Set(fields);
}

/** Register the tall closures and the bench on their visible front plane, keeping the recessed lining distinct. */
export function registerSeatedCabinet(layout: FastPerception, size: Pixels,
  measure: Boundary, contrast: Contrast, brief = '', notes: readonly SourceNote[] = [], opticalPockets?: ReadonlySet<string>): void {
  if (!registerSeatedFrame(layout, size, measure, contrast, brief, notes, opticalPockets, false))
    registerSeatedFrame(layout, size, measure, contrast, brief, notes, opticalPockets, true);
}

function registerSeatedFrame(layout: FastPerception, size: Pixels, measure: Boundary, contrast: Contrast, brief: string,
  notes: readonly SourceNote[], opticalPockets: ReadonlySet<string> | undefined, recoverBacking: boolean) {
  if (layout.blocks.length !== 1) return;
  const [block] = layout.blocks;
  if (block.dimensions?.plinthMm !== undefined || block.dimensions?.yaw || block.shelfGrid || block.drawerBank) return;
  const relative = (box: Box, toPixels: boolean) => box.map((value, i) => {
    const k = i % 2 ? size.height : size.width;
    return toPixels ? value * k / 1000 : Math.max(0, Math.min(1000, Math.round(value * 1000 / k)));
  }) as Box;
  const raw = relative(block.bbox, true), w = span(raw, 0), h = span(raw, 1);
  if (h < 170 || w < 130) return;
  const own = layout.accessories.filter(item => item.parentId === block.id);
  const seats = own.filter(item => item.kind === 'seat');
  const doors = block.faces.filter(face => face.kind === 'door' && span(relative(face.bbox, true), 1) >= h * .70);
  if (seats.length !== 1 || !doors.length || doors.some(face => face.repeat === 'y')) return;
  const [seat] = seats, seatHint = relative(seat.bbox, true), closed = envelope(doors.map(face => relative(face.bbox, true)));
  const seatHintHeight = span(seatHint, 1);
  if (seatHint[1] < raw[1] + h * .67 || span(seatHint, 0) < w * .19 || seatHintHeight > h * .20) return;
  // Visible fittings on the recessed lining distinguish this arrangement from independently divided open boxes.
  const parents = backingParents(layout,block), hookParts = [...parents.keys()];
  const inLane = hookParts.filter(item => item.bbox[3] < seat.bbox[1] && intersection(item.bbox, seat.bbox) >= span(item.bbox, 0) * .73);
  const liningPanel = own.some(item => item.kind === 'panel' && /крюч|hooks?/iu.test(item.basis ?? '') &&
    intersection(item.bbox, seat.bbox) >= span(seat.bbox, 0) * .8);
  const canVerifyHooks=hookParts.length>0&&hookParts.every(item=>!layout.accessories.some(child=>child.parentId===item.id));
  const canReadHooks=canVerifyHooks&&!hasSpecifiedHookCount(brief,notes);
  if (!inLane.length && (!liningPanel || !canReadHooks)) return;
  const right = seatHint[0] + seatHint[2] > closed[0] + closed[2];
  const near = seatHint[right ? 0 : 2], far = seatHint[right ? 2 : 0], outer = closed[right ? 0 : 2];
  if (Math.abs(near - closed[right ? 2 : 0]) > w * .24 || Math.abs(outer - far) < w * .66) return;
  const lanes = block.faces.filter(face => face.kind === 'open' && intersection(face.bbox, seat.bbox) >= span(seat.bbox, 0) * .65);
  if(!lanes.length&&!recoverBacking)return;
  const upper = raw[1] + h * .17, lower = raw[1] + h * .52;
  const at = (axis: 0 | 1, value: number, margin: number, from: number, to: number, strength: number) =>
    measure(axis, value - margin, value + margin, from, to, strength, value);
  const jamb = at(0, near, Math.max(9, w * .048), upper, lower, 16);
  const atImageEdge = right ? outer<=5 : outer>=size.width-5;
  // The annotated flank may be clipped to the canvas even when the actual
  // painted front begins further in. Locate where its top actually terminates.
  const sideHint = atImageEdge && jamb!==undefined ?
    doorSideInFrame(size,outer,right?1:-1,closed,[upper,lower],w,h,measure,contrast) :
    at(0, outer, Math.max(10, w * .04), upper, lower, 16);
  const side=sideHint===undefined?undefined:measuredDoorJoint(size,sideHint,upper,lower,right?'left':'right');
  if (jamb === undefined || side === undefined || Math.abs(jamb - side) < w * .44) return;
  const innerBench = Math.min(jamb, far), outerBench = Math.max(jamb, far);
  const measureSeat = (hint:Box) => photographicSeatEdges(size,hint,innerBench + (outerBench - innerBench) * .16,
    outerBench - (outerBench - innerBench) * .18,h);
  let sofa = measureSeat(seatHint);
  if(!sofa){
    const supports=block.faces.filter(face=>face.kind==='drawer'&&intersection(face.bbox,seat.bbox)>=span(seat.bbox,0)*.70)
      .map(face=>relative(face.bbox,true)).filter(box=>Math.abs(box[1]-seatHint[1])<=h*.045&&box[3]>seatHint[3]+h*.035);
    if(supports.length===1){
      const bottom=Math.min(supports[0][3]-h*.035,seatHint[1]+h*.17);
      if(bottom>seatHint[3])sofa=measureSeat([seatHint[0],seatHint[1],seatHint[2],bottom]);
    }
  }
  // A visual marker may cover the drawer beneath the upholstery. Require both actual cushion edges in that case.
  if (seatHintHeight > h * .12 && !sofa) return;
  const lowSeat = sofa?.[1] ?? seatHint[3];
  const margin = Math.max(12, w * .085);
  const facadeSide = panelEdge(size, contrast, 0, far - margin, far + margin,
    [lowSeat + Math.max(7, h * .020), lowSeat + h * .065], (near + far) / 2, right ? -1 : 1);
  if (facadeSide === undefined ||
      (right ? facadeSide - jamb : jamb - facadeSide) < w * .17) return;
  const [a, b] = right ? [side, jamb] : [jamb, side], [c, d] = right ? [jamb, facadeSide] : [facadeSide, jamb];
  const [frontL, frontR] = right ? [side, facadeSide] : [facadeSide, side];
  const safeSpan = (l: number, r: number): [number, number] => [l + (r - l) * .105, r - (r - l) * .105];
  const doorSample = safeSpan(a, b), benchSample = safeSpan(c, d);
  const top = panelEdge(size, contrast, 1, closed[1] - h * .04, closed[1] + h * .05, doorSample, closed[1] + h * .13, 1);
  const pair = [...doors].sort((f, g) => f.bbox[0] - g.bbox[0]);
  const count = pair.length > 1 ? pair.length : pair[0].count ?? 1;
  const step = (b - a) / count;
  if (top === undefined || step < 25) return;
  const seamHints = pair.length > 1 ? pair.slice(1).map((face, i) => (relative(face.bbox, true)[0] + relative(pair[i].bbox, true)[2]) / 2) :
    Array.from({ length: count - 1 }, (_, index) => a + (index + 1) * step);
  const seams = seamHints.map(hint => at(0, hint, step * .25, upper, lower, 10));
  if (seams.some(seam => seam === undefined)) return;
  const faceLimits = [a, ...seams.filter((seam):seam is number=>seam!==undefined).map(seam=>measuredDoorJoint(size,seam,upper,lower)), b];
  if (faceLimits.some((x, i) => i > 0 && x - faceLimits[i - 1] < step * .45)) return;
  if (pair.length > 1 && pair.some((face, i) => {
    const mark = relative(face.bbox, true);
    return (face.count ?? 1) > 1 && (intersection(mark, [faceLimits[i], 0, faceLimits[i + 1], 0]) < span(mark, 0) * .78 ||
      span(mark, 0) > (faceLimits[i + 1] - faceLimits[i]) * 1.2);
  })) return;
  const bottom = panelEdge(size, contrast, 1, Math.max(lowSeat + h * .028, raw[3] - h * .12),
    raw[3] + h * .065, doorSample, raw[1] + h * .84, -1);
  if (bottom === undefined || bottom - top < h * .83) return;
  const seatTop = sofa?.[0] ?? at(1, seatHint[1], Math.max(7, h * .023), ...benchSample, 15);
  const seatBottom = sofa?.[1] ?? at(1, seatHint[3], Math.max(7, h * .024), ...benchSample, 15);
  if (seatTop === undefined || seatBottom === undefined || seatBottom - seatTop < h * .015 ||
      seatBottom - seatTop > h * .105 || bottom - seatBottom < h * .035) return;

  const backSide = panelEdge(size, contrast, 0, far - margin, far + margin, [upper, lower], jamb + (facadeSide - jamb) * .43,
    right ? -1 : 1);
  const lining: [number,number] = backSide !== undefined && Math.abs(backSide - facadeSide) <= (d - c) * .22 &&
    (right ? backSide > c : backSide < d) ? (right ? [c, backSide] : [backSide, d]) : [c, d];
  const drawer = block.faces.filter(face => face.kind === 'drawer' && intersection(face.bbox, seat.bbox) >= span(seat.bbox, 0) * .7)
    .sort((m, n) => Math.abs(relative(m.bbox, true)[1] - seatBottom) - Math.abs(relative(n.bbox, true)[1] - seatBottom))[0];
  const hosts = block.faces.filter(face => !doors.includes(face) && !lanes.includes(face) && face !== drawer);
  const authored = [brief, ...notes.filter(note => note.role === 'specification' && note.transcribed && !note.needsOriginal)
    .flatMap(note => note.requirements)];
  const frontsSpecified = authored.some(text => separateFront.test(text)), signedSeatBase = statesStationarySeatBase(authored);
  if(frontsSpecified&&own.some(item=>item.kind==='panel'&&intersection(item.bbox,seat.bbox)>=span(seat.bbox,0)*.68))return;
  const hookOnBacking=(box:Box,item:Accessory)=>intersection(box,item.bbox)>=span(item.bbox,0)*.78&&
    item.bbox[1]>=box[1]&&item.bbox[3]<=box[3];
  const supportsHooks=(box:Box)=>hookParts.some(item=>hookOnBacking(box,item));
  const observedBacks = own.filter(item => item.kind === 'panel' && !item.widthMm && !item.heightMm && !item.depthMm &&
    !item.thicknessMm && !item.projection && !separateFront.test(item.basis ?? '') && supportsHooks(item.bbox));
  const aligned = (a: Box, b: Box) => intersection(a, b) >= .82 * Math.max(span(a, 0), span(b, 0));
  const returns = !frontsSpecified && observedBacks.length === 1 ? (block.pockets ?? []).filter(pocket =>
    opticalPockets?.has(pocket.id) && aligned(pocket.opening, observedBacks[0].bbox)) : [];
  const [returnOpening] = returns.map(pocket => relative(pocket.opening, true));
  const backAboveOpening = returnOpening && relative(observedBacks[0].bbox, true);
  const returnTolerance = Math.min(26, Math.max(8, h * .026));
  const needsDrawer=supportsUnderSeatDrawer(layout,block,seat,brief,notes);
  const fullBench:Box=[c,seatTop,d,bottom];
  const checkFloor=!block.mounting?.floorElevationMm&&['plinth','unknown','floor',undefined].includes(block.mounting?.support);
  const floor=checkFloor?measure(1,bottom+h*.02,bottom+h*.063,...benchSample,14):undefined;
  const bay: Face = { ...lanes[0], kind:'open', bbox: relative([c, top, d, seatBottom], false), count: 1, repeat: undefined, openingCell: undefined };
  const splitLining=lanes.length&&!frontsSpecified&&canVerifyHooks ? readHookLiningRun({layout,block,hosts,lanes,bay,usesHooks:supportsHooks,
    relative,image:size,brief,notes}) : undefined;
  const uncoveredHooks=inLane.filter(part=>!lanes.some(lane=>hookOnBacking(lane.bbox,part)));
  const repeatedRows=hookParts.length>1||hookParts.some(item=>(item.count??0)>=4);
  const recoveredSupport = recoverBacking && !splitLining && (!lanes.length || repeatedRows&&uncoveredHooks.length) && !frontsSpecified && canVerifyHooks ?
    readUnmarkedBacking({layout,block,bay,hosts,lanes,parents,lining,benchTop:seatTop,image:size,relative,brief,notes}) : undefined;
  if(!recoveredSupport&&(!lanes.length||!splitLining&&uncoveredHooks.some(part=>parents.get(part)?.length)))return;

  // A trim or rear panel may have been boxed as a façade. Keep other explicitly observed closures.
  if (hosts.some(face => {
    if(splitLining?.has(face)||recoveredSupport?.fields.has(face))return false;
    const box = relative(face.bbox, true);
    if (face.kind === 'drawer') return box[3] < seatTop - h * .025 || intersection(box, [c, top, d, bottom]) < span(box, 0) * .70;
    if (face.kind !== 'fixed') return true;
    const occupies = (panel: Box, item: Accessory) => item.kind === 'hooks' &&
      intersection(panel, item.bbox) >= span(item.bbox, 0) * .78 && item.bbox[1] >= panel[1] && item.bbox[3] <= panel[3];
    const joined = lanes.some(lane => {
      const open = relative(lane.bbox, true);
      const gap = [Math.abs(open[3] - box[1]), Math.abs(box[3] - open[1])];
      const joint = gap[0] < gap[1] ? (open[3] + box[1]) / 2 : (box[3] + open[1]) / 2;
      return Math.min(...gap) <= h * .024 && intersection(open, box) >= .83 * Math.max(span(open, 0), span(box, 0)) &&
        own.some(item => occupies(lane.bbox, item)) && continuousLining(size, joint, Math.max(open[0], box[0]), Math.min(open[2], box[2]));
    });
    const carried = own.some(item => occupies(face.bbox, item));
    const sameOpenPlane = lanes.some(lane => {
      const opening = relative(lane.bbox, true);
      return intersection(opening, box) >= .83 * Math.max(span(opening, 0), span(box, 0)) &&
        Math.min(opening[3], box[3]) - Math.max(opening[1], box[1]) > Math.min(span(opening, 1), span(box, 1)) * .56;
    });
    const back = box[3] <= seatTop + h * .027 && (sameOpenPlane && carried || anchoredPanel.test(face.basis ?? '') && (carried || joined));
    const occupied = sameOpenPlane && box[1] < seatTop && box[3] > seatBottom && own.some(item => {
      if (item.kind !== 'light') return false;
      const lamp = relative(item.bbox, true);
      return intersection(lamp, box) >= span(lamp, 0) * .73 && lamp[1] >= box[1] - h * .025 && lamp[3] < seatTop - h * .04 &&
        measure(1, lamp[1] - h * .016, lamp[3] + h * .025, ...benchSample, 21, lamp[1]) !== undefined;
    });
    // Between a measured illuminated sill and the fabric, use the continuous backing
    // only when this strip spans the same lane and its finish matches the supported wood above.
    const liningReturn = returns.length === 1 && backAboveOpening && !face.pull && (face.count ?? 1) === 1 &&
      !face.openingCell && !separateFront.test(face.basis ?? '') && aligned(box, returnOpening) &&
      Math.abs(backAboveOpening[3] - returnOpening[1]) <= returnTolerance &&
      Math.abs(box[1] - returnOpening[3]) <= returnTolerance && Math.abs(box[3] - seatTop) <= returnTolerance &&
      seatTop - returnOpening[3] >= 2 * returnTolerance && looksLikeSameLining(size, backAboveOpening, box);
    const openingBelow = !frontsSpecified && !face.pull && (face.count ?? 1) === 1 && !face.openingCell &&
      !separateFront.test(face.basis ?? '') && block.pockets?.some(pocket => {
        if (!opticalPockets?.has(pocket.id)) return false;
        const opening = relative(pocket.opening, true);
        return aligned(box, opening) && Math.abs(box[3] - opening[1]) <= returnTolerance;
      });
    const continuousAbove = openingBelow && lanes.some(lane => {
      const open = relative(lane.bbox, true);
      return aligned(open, box) && Math.abs(open[3] - box[1]) <= returnTolerance && supportsHooks(lane.bbox) &&
        passesLiningJoint(size, open, box);
    });
    // A projected rectangle can enclose the entire bench, including the wood
    // above the cushion. Confirm both fabric edges and the common wood before
    // using that lower field as the only available place for a specified drawer.
    const separateLowerField=block.faces.some(other=>{
      if(other===face||other===drawer)return false;
      const bounds=relative(other.bbox,true);
      return bounds[1]>=seatBottom-returnTolerance&&bounds[3]>seatBottom+returnTolerance&&
        intersection(bounds,fullBench)>(d-c)*.21;
    });
    const encompassesBench=needsDrawer&&sofa&&!face.pull&&(face.count??1)===1&&!face.openingCell&&
      !separateLowerField&&!separateFront.test(face.basis??'')&&aligned(box,fullBench)&&box[1]<seatTop-returnTolerance&&
      box[3]>=bottom-returnTolerance&&lanes.some(lane=>{
        const open=relative(lane.bbox,true);
        return aligned(box,open)&&Math.abs(open[3]-box[1])<=returnTolerance;
      })&&lanes.some(lane=>aligned(face.bbox,lane.bbox)&&supportsHooks(lane.bbox)&&
        looksLikeSameLining(size,relative(lane.bbox,true),[box[0],box[1],box[2],seatTop]));
    const belowCushion=!signedSeatBase&&aligned(box,fullBench)&&box[1]>=seatBottom&&box[3]>=bottom-h*.02;
    const upholstered:Box=[c,seatTop,d,seatBottom];
    const duplicatesFabric=!!sofa&&!frontsSpecified&&!face.pull&&!face.openingCell&&(face.count??1)===1&&
      !separateFront.test(face.basis??'')&&aligned(box,upholstered)&&
      Math.min(box[3],seatBottom)-Math.max(box[1],seatTop)>=.80*Math.max(span(box,1),seatBottom-seatTop);
    const floorAlias=floor!==undefined&&block.mounting?.evidence!=='brief'&&!frontsSpecified&&!face.pull&&
      (face.count??1)===1&&span(box,1)<=h*.07&&intersection(box,[frontL,bottom,frontR,floor])>(frontR-frontL)*.84&&
      box[1]>=bottom-h*.035&&box[3]>=bottom-h*.008&&box[3]<=floor+h*.018;
    return !back && !occupied && !liningReturn && !continuousAbove && !encompassesBench && !belowCushion && !duplicatesFabric && !floorAlias;
  })) return;

  const openings = !splitLining && !recoveredSupport && lanes.filter(face => face.openingCell).length > 1 ? lanes : [bay];
  if (recoveredSupport || splitLining || canReadHooks && (!inLane.length || inLane.length === hookParts.length && hookParts.length > 1)) {
    const rows=recoveredSupport?.hooks??(splitLining ? hookParts.filter(item=>[...splitLining].some(face=>hookOnBacking(face.bbox,item))) : hookParts);
    const count = rows.reduce((sum, item) => sum + (item.count ?? 0), 0);
    const box = envelope(rows.map(part => relative(part.bbox, true)));
    const lo = Math.max(upper - h * .045, box[1] - h * .018);
    const hi = Math.min(lower, box[3] + h * (inLane.length ? .028 : .145));
    let verified = false;
    if (count >= 4 && hi - lo >= 50) {
      const group: Accessory = { ...rows[0], parentId:block.id,count, pocketId: undefined,
        bbox: relative([lining[0] + 5, lo, lining[1] - 5, hi], false) };
      const separate = layout.accessories.filter(item => !rows.includes(item)&&!recoveredSupport?.panels.has(item));
      const support:Face={kind:'open',bbox:relative([lining[0],top,lining[1],seatTop],false)};
      const markerHalfHeight = rows.length===1 ? undefined : Math.min(...rows.map(item => span(relative(item.bbox, true), 1))) * .29;
      const measure = (half?: number) => {
        const sample: FastPerception = { ...layout, blocks: [{ ...block, faces: [support] }], accessories: [...separate, group] };
        refinePhotographicHookRows(sample, size, { brief, notes, twoSidedOnly: true, markerHalfHeight: half });
        const rows = sample.accessories.filter(item => !separate.includes(item));
        return rows.length>=2&&rows.every(item=>item!==group)?rows:undefined;
      };
      let recovered=measure(markerHalfHeight);
      if(!recovered&&rows.length===2&&markerHalfHeight!==undefined&&markerHalfHeight>=11){
        // A broad labeled row can include a long shadow. Require the same
        // two-sided fitting centers at two smaller scan heights.
        const narrow=measure(markerHalfHeight*.75), shorter=measure(markerHalfHeight*.55);
        const ordered=[...rows].sort((a,b)=>a.bbox[1]-b.bbox[1]);
        if(narrow?.length===2&&shorter?.length===2&&narrow.every((row,i)=>{
          const other=shorter[i];
          return row.count===ordered[i].count&&other.count===row.count&&[0,1].every(axis=>
            Math.abs((row.bbox[axis]+row.bbox[axis+2]-other.bbox[axis]-other.bbox[axis+2])/2)<=8);
        }))recovered=narrow;
      }
      if(!recovered){
        // Broad markers can include shadows or several rows. Confirm the same
        // fittings in two independent windows tied to the measured support.
        const half=Math.max(8,Math.min(14,(hi-lo)*.055,(lining[1]-lining[0])*.066));
        const measured=measure(half), narrow=measure(half*.81);
        if(measured&&narrow&&measured.length===narrow.length&&measured.every((row,i)=>{
          const other=narrow[i];
          return row.count===other.count&&([0,1] as const).every(axis=>
            Math.abs((row.bbox[axis]+row.bbox[axis+2]-other.bbox[axis]-other.bbox[axis+2])/2)<=8);
        }))recovered=measured;
      }
      verified = !!recovered;
      if (recovered) layout.accessories = [...separate, ...recovered];
    }
    if (!verified && recoveredSupport) {
      if (canReadHooks || count >= 4) return;
      const carried=new Set(recoveredSupport.hooks);
      layout.accessories=layout.accessories.filter(item=>!recoveredSupport.panels.has(item)).map(item=>
        carried.has(item)?{...item,parentId:block.id,pocketId:undefined}:item);
    } else if (!verified && (splitLining || !inLane.length)) return;
  }
  if (pair.length === 1) {
    if (count > 1) pair[0].repeat = 'x';
    pair[0].bbox = relative([a, top, b, bottom], false);
  } else for (const [i, face] of pair.entries()) Object.assign(face, {
    bbox: relative([faceLimits[i], top, faceLimits[i + 1], bottom], false), count: 1, repeat: undefined,
  });
  const base = drawer && { ...drawer, count: 1, repeat: undefined, bbox: relative([c, seatBottom, d, bottom], false) };
  const placeholder: Face = { kind: 'open', bbox: relative([c, seatBottom, d, bottom], false) };
  block.faces = [...pair, ...openings, base ?? placeholder];
  block.bbox = relative([frontL, top, frontR, bottom], false);
  block.photoFrontAspect = (frontR - frontL) / (bottom - top);
  block.observedClosureBottom = block.bbox[3];
  seat.bbox = relative([c, seatTop, d, seatBottom], false);
  const singleHookArea = own.filter(item => item.kind === 'hooks').length === 1;
  const rebase = (item: Accessory) => {
    const box = relative(item.bbox, true);
    if (intersection(box, [c, top, d, bottom]) < span(box, 0) * .75) return;
    if (item.kind === 'hooks') {
      const broad = singleHookArea && span(box, 1) >= h * .10 && span(box, 0) >= (lining[1] - lining[0]) * .56;
      const left = broad ? lining[0] + 4 : Math.max(lining[0] + 3, box[0]);
      const right = broad ? lining[1] - 4 : Math.min(lining[1] - 3, box[2]);
      if (right - left >= span(box, 0) * .6) item.bbox = relative([left, box[1], right, box[3]], false);
    }
  };
  own.forEach(rebase);

  // The registered front reaches the top of the doors. The recessed vertical
  // backing can begin lower, below an exposed ceiling plane in the same image.
  const specifiedRound = authored.flatMap(text => text.split(/[.!?;\n]/u)).some(line =>
    roundLightSpecified.test(line) && !/\bno\b|без\s+|не\s+(?:нуж|став|добав|предусматр)/iu.test(line));
  const roofLights = specifiedRound ? [] : own.flatMap(item => {
    if (item.kind !== 'light' || item.fixture !== 'round-flush' || item.pocketId || item.widthMm || item.heightMm || item.depthMm) return [];
    const box = relative(item.bbox, true), y = (box[1] + box[3]) / 2;
    if (y < top - h * .02 || y > top + h * .10 || intersection(box, [c, top, d, bottom]) < span(box, 0) * .78) return [];
    const wall = lanes.map(face => relative(face.bbox, true)).filter(open => intersection(open,box) >= span(box,0)*.75);
    const ceiling = /потол|\bceiling\b/iu.test(item.basis ?? '');
    return ceiling || wall.length && wall.every(open => y < open[1] - 2) ? [{ item, box, y }] : [];
  });
  if (roofLights.length) {
    const [left, right] = safeSpan(lining[0], lining[1]), middle = (left + right) / 2;
    const wallTop = measure(1, top + Math.max(5,h*.01), top + h*.105, left, right, 22);
    if (wallTop !== undefined && [[left,middle],[middle,right]].every(([a,b]) => {
      const edge = contrast(1,wallTop,a,b);
      return edge.coverage >= .68 && edge.strength >= 18;
    })) {
      const unrelated = new Set(roofLights.filter(({ box, y }) => y < wallTop - Math.max(2,span(box,1)*.22) &&
        box[3] < wallTop + span(box,1)*.28).map(({ item }) => item));
      if (unrelated.size) layout.accessories = layout.accessories.filter(item => !unrelated.has(item));
    }
  }

  if (checkFloor) {
    const band = floor === undefined ? undefined : relative([frontL, bottom, frontR, floor], false);
    if (band || block.mounting) block.mounting = { support: 'unknown', evidence: 'visual',
      ...(band && { floorBand: band }), basis: band ? 'На исходном фото видна нижняя полоса под фасадами. Скрытая опора по фото не установлена.' :
        'Скрытая опора по фото не установлена.' };
    if (floor !== undefined) layout.accessories = layout.accessories.filter(item => {
      if (item.parentId !== block.id || item.kind !== 'panel' || item.widthMm || item.heightMm ||
          layout.accessories.some(child => child.parentId === item.id)) return true;
      const box = relative(item.bbox, true);
      return !(box[1] >= bottom - h * .018 && box[3] > bottom && box[3] <= floor + h * .025 &&
        intersection(box, [frontL, bottom, frontR, floor]) >= (frontR - frontL) * .77);
    });
  }
  return true;
}
