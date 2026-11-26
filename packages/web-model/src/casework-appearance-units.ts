import type { FastPerception } from './fast-perception.js';

type Block=FastPerception['blocks'][number];
type Box=Block['bbox'];
type Face=Block['faces'][number];
const cover=(boxes:readonly Box[]):Box=>[Math.min(...boxes.map(b=>b[0])),Math.min(...boxes.map(b=>b[1])),
  Math.max(...boxes.map(b=>b[2])),Math.max(...boxes.map(b=>b[3]))];
const overlap=(a:Box,b:Box)=>Math.max(0,Math.min(a[2],b[2])-Math.max(a[0],b[0]));
const w=(b:Box)=>b[2]-b[0], h=(b:Box)=>b[3]-b[1];

/** Reconcile facade groups with independently dimensioned cabinets on the drawing. */
export function restorePhotographicUnits(layout:FastPerception, widths:readonly number[]):FastPerception|undefined {
  if(layout.blocks.length===widths.length)return layout;
  if(layout.blocks.length>widths.length)return foldObservedSections(layout,widths);
  if(layout.blocks.length!==1||widths.length<2||widths.length>8)return;
  const [body]=layout.blocks;
  if(body.faces.length<widths.length*2)return;
  const groups:Face[][]=[];
  const tolerance=Math.max(6,w(body.bbox)*.028);
  let right=-1;
  for(const face of [...body.faces].sort((a,b)=>a.bbox[0]-b.bbox[0])){
    if(face.bbox[0]>right+tolerance||!groups.length)groups.push([]);
    groups.at(-1)!.push(face);right=Math.max(right,face.bbox[2]);
  }
  if(groups.length!==widths.length)return;
  const zones=groups.map(group=>cover(group.map(face=>face.bbox)));
  const scales=zones.map((zone,i)=>w(zone)/widths[i]);
  if(zones.some(zone=>h(zone)<h(body.bbox)*.55)||Math.max(...scales)>Math.min(...scales)*1.48)return;
  const assigned=new Map<string,number>();
  for(const item of layout.accessories){
    const scores=zones.map(zone=>overlap(item.bbox,zone)/w(item.bbox));
    const best=scores.indexOf(Math.max(...scores));
    if(scores[best]<.63||scores.some((share,i)=>i!==best&&share>.24))return;
    assigned.set(item.id,best);
  }
  const blocks=groups.map((faces,i):Block=>{
    const attached=layout.accessories.filter(item=>assigned.get(item.id)===i);
    const bbox=cover([zones[i],...attached.map(item=>item.bbox)]);
    return {id:body.id.slice(0,26)+'-'+(i+1),kind:body.kind,name:body.name,faces,bbox};
  });
  const accessories=layout.accessories.map(item=>({...item,parentId:item.parentId===body.id?blocks[assigned.get(item.id)!].id:item.parentId}));
  return {...layout,blocks,accessories};
}

function bboxArea(box:Box){return w(box)*h(box);}
function sharesBox(a:Box,b:Box){return overlap(a,b)*Math.max(0,Math.min(a[3],b[3])-Math.max(a[1],b[1]))/Math.min(bboxArea(a),bboxArea(b));}

function enclosesSection(body:Block, section:Block) {
  if(body===section || section.dimensions || section.profiledFront || section.drawerBank || section.shelfGrid ||
    section.frontCorners?.round || !body.faces.length || !section.faces.length ||
    body.mounting?.support && section.mounting?.support && body.mounting.support!=='unknown' &&
      section.mounting.support!=='unknown' && body.mounting.support!==section.mounting.support) return false;
  // A separate product photographed inside an opening does not share the parent cabinet's frontage.
  const box=body.bbox, inner=section.bbox;
  if(bboxArea(inner)>.80*bboxArea(box) || sharesBox(box,inner)<.98) return false;
  const flushX=[0,2].some(i=>Math.abs(box[i]-inner[i])<=Math.max(2,w(box)*.025));
  const flushY=[1,3].some(i=>Math.abs(box[i]-inner[i])<=Math.max(2,h(box)*.025));
  return flushX && flushY && section.faces.every(face=>sharesBox(face.bbox,inner)>=.95 &&
    body.faces.every(existing=>sharesBox(face.bbox,existing.bbox)<.20));
}

function foldObservedSections(layout:FastPerception, widths:readonly number[]):FastPerception|undefined {
  if(!widths.length || widths.some(size=>!Number.isFinite(size)||size<=0))return;
  const owners=new Map<string,Block>();
  for(const section of layout.blocks) {
    const possible=layout.blocks.filter(body=>enclosesSection(body,section));
    if(possible.length>1)return;
    if(possible.length)owners.set(section.id,possible[0]);
  }
  const roots=layout.blocks.filter(block=>!owners.has(block.id)).sort((a,b)=>a.bbox[0]-b.bbox[0]);
  if(roots.length!==widths.length || [...owners.values()].some(root=>owners.has(root.id)) ||
     roots.some((root,i)=>i>0 && overlap(root.bbox,roots[i-1].bbox)>.10*Math.min(w(root.bbox),w(roots[i-1].bbox))))return;
  const scales=roots.map((root,i)=>w(root.bbox)/widths[i]);
  if(Math.max(...scales)>Math.min(...scales)*1.45)return;
  const blocks:Block[]=[];
  for(const root of roots) {
    const children=layout.blocks.filter(block=>owners.get(block.id)===root);
    if(!children.length){blocks.push(root);continue;}
    const faces=[...root.faces];
    const pockets=[...root.pockets??[]];
    for(const child of children){
      if(child.faces.some(face=>faces.some(prior=>sharesBox(prior.bbox,face.bbox)>=.20)) ||
        child.pockets?.some(pocket=>pockets.some(prior=>prior.id===pocket.id)))return;
      faces.push(...child.faces);
      pockets.push(...child.pockets??[]);
    }
    blocks.push({...root,faces,...(pockets.length&&{pockets})});
  }
  return {...layout,blocks,accessories:layout.accessories.map(item=>{
    const owner=owners.get(item.parentId);
    return owner?{...item,parentId:owner.id}:item;
  })};
}

export function addObservedUnits(previous:FastPerception, additional:FastPerception, count:number):FastPerception|undefined {
  if(previous.visualImage!==additional.visualImage||previous.blocks.length+additional.blocks.length!==count||
    additional.blocks.some(block=>previous.blocks.some(base=>sharesBox(block.bbox,base.bbox)>.22)))return;
  const taken = new Set([...previous.blocks,...previous.accessories].map(item=>item.id)), rename=new Map<string,string>();
  for(const item of [...additional.blocks,...additional.accessories]){
    let id=item.id;
    for(let i=2;taken.has(id);i++)id=item.id.slice(0,26)+'-'+i;
    taken.add(id);rename.set(item.id,id);
  }
  return {...previous,blocks:[...previous.blocks,...additional.blocks.map(item=>({...item,id:rename.get(item.id)!}))],
    accessories:[...previous.accessories,...additional.accessories.map(item=>({...item,id:rename.get(item.id)!,parentId:rename.get(item.parentId)!}))]};
}
