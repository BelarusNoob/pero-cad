import { rotateY, yawMatrix } from '@bazis/geometry';
import { axes, rectangle, sample } from './contours.js';
import { framePoint } from './frames.js';
import { compileScene } from './scene.js';
import { modelError, type FreePanel, type Module, type Scene, type ScenePanel, type Solid, type Vec2, type Vec3, type WebSpec } from './spec.js';

type Box = {min:Vec3;max:Vec3};
type Frame = Pick<Module,'id'|'x'|'y'|'z'|'yaw'|'depth'|'frontClearance'>;
type SeatInput = {
  spec:WebSpec; saved:Scene; body:Frame; removed:ReadonlySet<string>; added:ReadonlySet<string>; wholeMotions:ReadonlySet<string>;
  revisedFinish?:ReadonlySet<string>;
};
const EPS=.035;
const round=(n:number)=>Math.round(n*1000)/1000;
const fail=(reason:string):never=>{throw modelError('MODEL_INVALID',reason);};
const span=(b:Box,axis:number)=>b.max[axis]-b.min[axis];
const overlap=(a:Box,b:Box,axis:number)=>Math.min(a.max[axis],b.max[axis])-Math.max(a.min[axis],b.min[axis]);
const proximity=(a:Box,b:Box,axis:number)=>Math.max(0,-overlap(a,b,axis));
const same=(a:number,b:number)=>Math.abs(a-b)<=EPS;
const copy=(b:Box):Box=>({min:[...b.min],max:[...b.max]});

function mapped(box:Box,position:(p:Vec3)=>Vec3):Box{
  const a=position(box.min),b=position(box.max);
  return {min:a.map((v,i)=>Math.min(v,b[i])) as Vec3,max:a.map((v,i)=>Math.max(v,b[i])) as Vec3};
}

function projections(body:Frame) {
  const offset:Vec3=[body.x,body.y,body.z], yaw=yawMatrix(body.yaw), inverse=yawMatrix((360-body.yaw)%360 as Module['yaw']);
  const local=(p:Vec3)=>rotateY(p.map((n,i)=>n-offset[i]) as Vec3,inverse);
  const world=(p:Vec3)=>rotateY(p,yaw).map((n,i)=>n+offset[i]) as Vec3;
  return {local,world,read:(b:Box)=>mapped(b,local),write:(b:Box)=>mapped(b,world)};
}

function polygonArea(loop:Vec2[]) {
  return Math.abs(loop.reduce((sum,[x,y],i)=>{
    const [X,Y]=loop[(i+1)%loop.length];return sum+x*Y-y*X;
  },0)/2);
}

function clip(loop:Vec2[],axis:0|1,edge:number,inward:1|-1) {
  const included=(p:Vec2)=>(p[axis]-edge)*inward>=0;
  return loop.flatMap((p,i)=>{
    const q=loop[(i+1)%loop.length], a=included(p),b=included(q);
    if(a===b)return a?[p]:[];
    const k=(edge-p[axis])/(q[axis]-p[axis]), next:Vec2=[p[0]+(q[0]-p[0])*k,p[1]+(q[1]-p[1])*k];
    return a?[p,next]:[next];
  });
}

/** Intersect a rectangular slab with the filled orthogonal panel profile, including its through-cutouts. */
export function intersectsPanelStock(slab:Box,other:ScenePanel) {
  if([0,1,2].some(axis=>overlap(slab,other,axis)<=EPS))return false;
  if(other.frame||other.bend)return true; // A shaped or arbitrarily oriented neighbour cannot be automatically cut around.
  const [u,v]=axes[other.plane], lows=[u,v].map(axis=>Math.max(slab.min[axis],other.min[axis])-other.min[axis]),
    highs=[u,v].map(axis=>Math.min(slab.max[axis],other.max[axis])-other.min[axis]);
  const loops=other.contours??[rectangle(span(other,u),span(other,v))];
  const areas=loops.map(loop=>polygonArea(clip(clip(clip(clip(sample(loop),0,lows[0],1),0,highs[0],-1),1,lows[1],1),1,highs[1],-1)));
  return areas[0]-areas.slice(1).reduce((sum,a)=>sum+a,0)>EPS*EPS;
}

/** A cylindrical or ring-shaped insert fits its real circular bore, including under a rotated cabinet. */
export function intersectsRoundInsertStock(insert:Solid,panel:ScenePanel) {
  if(!intersectsPanelStock(insert,panel))return false;
  const rim=insert.geometry.kind==='extrusion'&&insert.geometry.contours[0][0];
  if(!rim||rim.type!=='circle'||panel.frame||panel.bend)return true;
  const [u,v,n]=axes[panel.plane], [U,V]=rim.center;
  const center=framePoint(insert.frame,[U,V,0]), next=framePoint(insert.frame,[U,V,1]);
  if(Math.abs(next[n]-center[n])<.999)return true;
  const room=panel.contours?.slice(1).some(loop=>{
    const hole=loop[0];
    return loop.length===1&&hole.type==='circle'&&
      Math.hypot(center[u]-panel.min[u]-hole.center[0],center[v]-panel.min[v]-hole.center[1])+rim.radius<=hole.radius+EPS;
  });
  return !room;
}

function rectangular(panel:FreePanel) {
  return !panel.rotation&&!panel.bend&&!panel.contours&&panel.outline==='rectangle';
}

function writePanel(panel:FreePanel,world:Box,old:Box) {
  const [u,v,n]=axes[panel.plane];
  const oldSpan=[span(old,u),span(old,v),span(old,n)], nextSpan=[span(world,u),span(world,v),span(world,n)];
  if(nextSpan.some(d=>d<=EPS))fail('Деталь «'+panel.name+'» не помещается в сохранённой секции.');
  const machining=panel.holes.length>0 || !!panel.milling?.length;
  if(!rectangular(panel)||machining){
    if(oldSpan.some((size,i)=>!same(size,nextSpan[i])))
      fail('Деталь «'+panel.name+'» имеет собственный контур или обработку. Уточните новую посадку.');
    [panel.x,panel.y,panel.z]=[panel.x,panel.y,panel.z].map((v,i)=>round(v+world.min[i]-old.min[i]));
    return;
  }
  [panel.x,panel.y,panel.z]=world.min.map(round) as Vec3;
  [panel.uSize,panel.vSize,panel.thickness]=nextSpan.map(round);
}

const movingFace=(p:ScenePanel)=>p.role==='front'||p.role==='drawer-front';
const frontFace=(p:ScenePanel,box:Box,body:Frame)=>movingFace(p)||
  p.role==='fixed-fascia'&&box.min[2]<=Math.max(4,body.frontClearance??0)+1;
type Landmark={panel:ScenePanel;box:Box};

function finishedDonor(part:Landmark, old:Landmark[], removed:ReadonlySet<string>, isFront:boolean) {
  const {box,panel}=part;
  // Extending the bank can add a leaf beyond every former face. Its finish
  // and seating still come from the selected bank, including after a split.
  if(isFront&&panel.role==='fixed-fascia'){
    const lane=old.filter(other=>removed.has(other.panel.id)&&other.panel.role==='fixed-fascia'&&
      overlap(box,other.box,0)>=.75*Math.min(span(box,0),span(other.box,0))&&
      proximity(box,other.box,1)<=.9*Math.max(span(box,1),span(other.box,1)));
    const distanceY=(other:Landmark)=>Math.abs((box.min[1]+box.max[1])-(other.box.min[1]+other.box.max[1]));
    if(lane.length)return lane.sort((a,b)=>overlap(box,b.box,1)-overlap(box,a.box,1)||
      distanceY(a)-distanceY(b))[0];
  }
  const score=(other:Landmark)=>{
    const o=other.box;
    if(isFront){
      const commonX=Math.max(0,overlap(box,o,0)),commonY=Math.max(0,overlap(box,o,1));
      const vertical=commonY/Math.min(span(box,1),span(o,1));
      if(vertical<.35)return Infinity;
      if(removed.has(other.panel.id)&&commonX>=.55*Math.min(span(box,0),span(o,0)))return (1-vertical)*10;
      return proximity(box,o,0)+20*(1-vertical)+Math.abs(o.min[2]-box.min[2]);
    }
    if(overlap(box,o,0)<.7*Math.min(span(box,0),span(o,0)))return Infinity;
    return Math.abs(box.min[1]-o.min[1]) +(panel.role===other.panel.role?0:40);
  };
  const ordered=old.map(o=>({o,distance:score(o)})).sort((a,b)=>a.distance-b.distance);
  return Number.isFinite(ordered[0]?.distance)?ordered[0].o:undefined;
}

function copyStock(spec:WebSpec, panel:FreePanel, donor:ScenePanel, materials:Map<string,Scene['materials'][number]>, isFront:boolean) {
  const finished=materials.get(donor.materialId);
  if(!finished)return fail('Не найден сохранённый материал для детали «'+panel.name+'».');
  panel.materialId=finished.baseMaterialId??finished.id;
  const edges=[...new Set(donor.edges.map(strip=>strip.materialId))];
  if(edges.length===1)panel.edgeMaterial=materials.get(edges[0])?.baseMaterialId??edges[0];
  if(!isFront)return;
  const id=panel.id+'/panel';
  const edits=spec.objectEdits?.filter(edit=>edit.target.id!==id||
    (edit.action!=='setAppearance'&&edit.action!=='setMaterial'))??[];
  if(finished.baseMaterialId)edits.push({action:'setAppearance',target:{kind:'part',id},color:finished.color,
    ...(finished.texture&&{texture:finished.texture})});
  if(spec.objectEdits||edits.length)spec.objectEdits=edits;
}

function translateNewFront(spec:WebSpec,id:string,delta:Vec3,wholeMotions:ReadonlySet<string>,added:ReadonlySet<string>) {
  if(delta.every(d=>Math.abs(d)<=EPS))return;
  const tracks=(spec.motions??[]).filter(m=>wholeMotions.has(m.id)).flatMap(m=>m.tracks).filter(t=>t.partIds.includes(id));
  for(const track of tracks){
    const parts=new Set(track.partIds.filter(other=>other!==id));
    if([...parts].some(part=>!added.has(part)))fail('Новая плоскость фасада сдвинула бы сохранённую фурнитуру. Уточните посадку.');
    if(track.type==='hinge')track.pivot=track.pivot.map((v,i)=>round(v+delta[i])) as Vec3;
    for(const solid of spec.solids??[])if(parts.has(solid.id+'/solid'))
      [solid.x,solid.y,solid.z]=[solid.x,solid.y,solid.z].map((v,i)=>round(v+delta[i]));
    for(const panel of spec.panels)if(parts.has(panel.id+'/panel'))
      [panel.x,panel.y,panel.z]=[panel.x,panel.y,panel.z].map((v,i)=>round(v+delta[i]));
  }
}

export function seatScopedCasework({spec,saved,body,removed,added,wholeMotions,revisedFinish}:SeatInput):Scene {
  const projected=projections(body), old=saved.panels.filter(p=>p.moduleId===body.id).map(panel=>({panel,box:projected.read(panel)}));
  const retained=old.filter(p=>!removed.has(p.panel.id));
  const materials=new Map(saved.materials.map(m=>[m.id,m]));
  const before=compileScene(spec), raw=new Map(spec.panels.map(p=>[p.id+'/panel',p]));
  const changed=new Set<string>();
  const horizontal=(p:ScenePanel)=>p.plane==='xz'&&(p.role==='shelf'||p.role==='partition'||p.role==='top'||p.role==='bottom');
  const stockWalls=retained.filter(p=>p.panel.role==='back'||p.panel.role==='fixed-fascia');
  for(const face of before.panels){
    if(!added.has(face.id)||face.moduleId!==body.id)continue;
    const surface=raw.get(face.id),box=projected.read(face), proposed={panel:face,box};
    const isFront=frontFace(face,box,body);
    if(!surface||!isFront&&!horizontal(face))continue;
    const donor=finishedDonor(proposed,old.filter(o=>isFront?frontFace(o.panel,o.box,body):horizontal(o.panel)),removed,isFront);
    const stockChanged=revisedFinish?.has(face.id);
    if(donor&&!stockChanged)copyStock(spec,surface,donor.panel,materials,isFront);
    if(isFront){
      const seated=copy(box);
      if(donor){
        seated.min[2]=donor.box.min[2];
        seated.max[2]=seated.min[2]+span(stockChanged?box:donor.box,2);
      }
      const placed=projected.write(seated);
      const hit=retained.find(o=>intersectsPanelStock(placed,o.panel));
      if(hit)fail('Фасад «'+face.name+'» пересекает сохранённую деталь «'+hit.panel.name+'». Уточните толщину или положение створки.');
      translateNewFront(spec,face.id,placed.min.map((v,i)=>v-face.min[i]) as Vec3,wholeMotions,added);
      writePanel(surface,placed,face);
      changed.add(face.id);
      continue;
    }
    const thickness=donor?span(donor.box,1):span(box,1);
    const levels=new Set([box.min[1]]);
    for(const {box:obstacle} of retained){
      if(overlap(box,obstacle,0)<=EPS||overlap(box,obstacle,2)<=EPS)continue;
      for(const y of [obstacle.max[1],obstacle.min[1]-thickness])
        if(Math.abs(y-box.min[1])<=thickness+EPS)levels.add(y);
    }
    const choices=[...levels].flatMap(y=>{
      const seated=copy(box);seated.min[1]=y;seated.max[1]=y+thickness;
      for(const wall of stockWalls){
        if(wall.box.min[2]>seated.min[2]&&wall.box.min[2]<seated.max[2]&&
           wall.box.min[2]>=body.depth*.55&&overlap(seated,wall.box,0)>.92*span(seated,0)&&overlap(seated,wall.box,1)>EPS)
          seated.max[2]=wall.box.min[2];
      }
      const world=projected.write(seated);
      if(span(seated,2)<=EPS||retained.some(part=>intersectsPanelStock(world,part.panel)))return [];
      return [{world,depth:span(seated,2),shift:Math.abs(y-box.min[1])}];
    }).sort((a,b)=>Math.abs(a.depth-b.depth)>EPS?b.depth-a.depth:a.shift-b.shift);
    if(!choices.length)fail('Полка «'+face.name+'» не совмещается с сохранённым задником и откосами. Уточните её высоту или глубину.');
    writePanel(surface,choices[0].world,face);
    changed.add(face.id);
  }
  const after=compileScene(spec);
  for(const part of after.panels.filter(p=>changed.has(p.id))){
    const collision=after.panels.find(other=>other.id!==part.id&&other.moduleId===body.id&&intersectsPanelStock(part,other));
    if(collision)fail('Новая деталь «'+part.name+'» пересекает «'+collision.name+'». Уточните посадку.');
  }
  for(const fixture of (after.solids??[]).filter(s=>added.has(s.id)&&s.moduleId===body.id&&(s.role==='lighting'||s.role==='light-cover'))){
    const collision=after.panels.find(p=>p.moduleId===body.id&&intersectsRoundInsertStock(fixture,p));
    if(collision)fail('Светильник «'+fixture.name+'» пересекает материал «'+collision.name+'» за пределами кругового выреза.');
  }
  return after;
}
