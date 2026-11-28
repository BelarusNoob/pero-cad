import { isDeepStrictEqual } from 'node:util';
import { atCaseworkPosition, type CaseworkEditScopeInput, type CaseworkEditTargets } from './casework-topology-edit.js';
import { readCaseworkFeedback, readCaseworkTopologyFeedback, type CaseworkTopologyFeedback } from './casework-feedback.js';
import { formatEditReport } from './edit-request.js';
import { samePublishedShape } from './edit-scope.js';
import { seatScopedCasework } from './casework-scoped-seating.js';
import type { FastPerception } from './fast-perception.js';
import { cutRoundNicheSockets, type RoundNicheSocket } from './fast-casework-niche-light.js';
import { inLoop, outline, sample } from './contours.js';
import { compileScene } from './scene.js';
import { modelError, type FreePanel, type Module, type Scene, type ScenePanel, type Solid, type WebSpec } from './spec.js';

type Box = FastPerception['blocks'][number]['bbox'];
type Part = ScenePanel | Solid;
type Phase = 'before' | 'after';
const area = (b:Box) => Math.max(0,b[2]-b[0])*Math.max(0,b[3]-b[1]);
const overlap = (a:Box,b:Box) => Math.max(0,Math.min(a[2],b[2])-Math.max(a[0],b[0]))*
  Math.max(0,Math.min(a[3],b[3])-Math.max(a[1],b[1]));
const covers = (box:Box,part:Box,margin=0) => overlap([box[0]-margin,box[1]-margin,box[2]+margin,box[3]+margin],part) > .62*area(part);
const rawId = (id:string) => id.replace(/\/(?:panel|solid)$/u,'');
const pullPart = (role?:string) => role==='handle' || role==='handle-post';
const fail = (reason:string):never => { throw modelError('MODEL_INVALID',reason); };
const horizontalPanel = (panel:ScenePanel) => panel.max[1]-panel.min[1] <=
  1.01*(panel.frame?.thickness??Math.min(...panel.max.map((n,i)=>n-panel.min[i])));
const shoeShelfName = (panel:ScenePanel) => panel.role==='shelf' && /обув|shoe/iu.test(panel.name);

function localView(body:Module, frame:Box, part:Part) {
  const transverse = body.yaw%180===0 ? 0 : 2, along = body.yaw===0||body.yaw===270 ? 1 : -1;
  const depth = transverse===0 ? 2 : 0, inward = body.yaw===0||body.yaw===90 ? 1 : -1;
  const origin = [body.x,body.y,body.z];
  const projectX = (v:number) => frame[0]+(v-origin[transverse])*along*(frame[2]-frame[0])/body.width;
  const projectY = (v:number) => frame[3]-(v-body.y)*(frame[3]-frame[1])/body.height;
  const xs=[projectX(part.min[transverse]),projectX(part.max[transverse])];
  return {box:[Math.min(...xs),projectY(part.max[1]),Math.max(...xs),projectY(part.min[1])] as Box,
    z:Math.min((part.min[depth]-origin[depth])*inward,(part.max[depth]-origin[depth])*inward), depth, inward};
}

function selectShoeShelf(panels:ScenePanel[],body:Module,frame:Box,target:CaseworkEditTargets['shoe'][number],layout:FastPerception,phase:Phase){
  const marker=layout.accessories.find(item=>item.id===target.id&&item.parentId===body.id&&item.kind==='shelf');
  const candidates=panels.flatMap(panel=>{
    if(panel.moduleId!==body.id || !horizontalPanel(panel) ||
      !(panel.role==='shelf'||phase==='before'&&panel.role==='partition'))return [];
    const {box}=localView(body,frame,panel);
    if(!covers(target.bbox,box,5))return [];
    if(marker){
      const delta=Math.abs((box[1]+box[3]-marker.bbox[1]-marker.bbox[3])/2);
      const tolerance=Math.max(3,1.5*Math.max(box[3]-box[1],marker.bbox[3]-marker.bbox[1]));
      if(delta>tolerance || !covers([marker.bbox[0],box[1],marker.bbox[2],box[3]],box,5))return [];
    }
    return [panel];
  });
  const exact=candidates.find(panel=>rawId(panel.id)===target.id);
  if(exact)return exact;
  const named=candidates.filter(shoeShelfName);
  if(named.length===1)return named[0];
  if(marker && candidates.length===1)return candidates[0];
  if(named.length>1 || marker && candidates.length>1)
    fail('Не удалось отделить обувную полку от соседних деталей по сохранённой разметке.');
}

/** Select physical owners from accepted image coordinates, never from a freshly generated global list of IDs. */
function selectScope(scene:Scene,body:Module,frame:Box,targets:CaseworkEditTargets,layout:FastPerception,phase:Phase){
  const selected=new Set<string>(), wholeMotions=new Set<string>(), pullMotions=new Set<string>(), pullFaces=new Set<string>();
  const panels=new Map(scene.panels.map(p=>[p.id,p]));
  const boxes=(f:CaseworkEditTargets['fronts'][number])=>phase==='before'?f.boxes:f.afterBoxes;
  const changingGeometry=targets.fronts.filter(edit=>edit.reviewedFixedBank!=='finish');
  const zones=changingGeometry.filter(edit=>!edit.continuousPair).flatMap(boxes);
  const continuous=new Map<CaseworkEditTargets['fronts'][number],ScenePanel[]>();
  for(const target of targets.shoe){
    const shelf=selectShoeShelf(scene.panels,body,frame,target,layout,phase);
    if(shelf)selected.add(shelf.id);
    if(phase==='after'&&(!shelf||!shoeShelfName(shelf)))fail('В открытой обувной секции отсутствует промежуточная полка.');
  }
  const closureEdges:Box[]=[], slidingFronts:Box[]=[];
  for(const motion of scene.motions??[]){
    const ids=motion.tracks.flatMap(track=>track.partIds);
    const front=ids.map(id=>panels.get(id)).find(p=>p && (p.role==='front'||p.role==='drawer-front'));
    if(!front||front.moduleId!==body.id)continue;
    const box=localView(body,frame,front).box;
    const kind=motion.kind==='drawer'?'drawer':motion.tracks.some(t=>t.type==='hinge'&&Math.abs(t.axis[1])<.1)?'flap':'door';
    const change=targets.fronts.find(f=>f[phase==='before'?'from':'to']===kind&&boxes(f).some(b=>covers(b,box,3)));
    if(change){
      wholeMotions.add(motion.id);
      if(change.continuousPair)continuous.set(change,[...continuous.get(change)??[],front]);
      else closureEdges.push(box);
      if(kind==='drawer'&&motion.tracks.some(track=>track.type==='slide'&&track.partIds.includes(front.id)&&Math.hypot(...track.offset)>.05))
        slidingFronts.push(box);
      for(const id of ids)selected.add(id);
      continue;
    }
    if(targets.pulls.some(b=>covers(b,box,3))){
      pullMotions.add(motion.id);pullFaces.add(front.id);
      for(const solid of scene.solids??[])if(ids.includes(solid.id)&&pullPart(solid.role))selected.add(solid.id);
    }
  }
  for(const p of scene.panels.filter(p=>p.moduleId===body.id&&p.role==='fixed-fascia')){
    const {box,z}=localView(body,frame,p);
    if(z<=(body.frontClearance??0)+1 && changingGeometry.some(f=>f[phase==='before'?'from':'to']==='fixed'&&boxes(f).some(b=>covers(b,box,5))))
      closureEdges.push(box);
  }
  for(const panel of scene.panels.filter(p=>p.moduleId===body.id)){
    if(panel.groupId && wholeMotions.has(panel.groupId)){selected.add(panel.id);continue;}
    const {box,z}=localView(body,frame,panel);
    // A full-depth support at the top or bottom of an overlay front can
    // straddle its photograph box. Locate the joint on the built parts.
    const joinsFace=panel.role==='partition'&&[...closureEdges,...zones].some(b=>
      Math.min(b[2],box[2])-Math.max(b[0],box[0])>.85*(box[2]-box[0]) &&
      [b[1],b[3]].some(edge=>edge>=box[1]-2&&edge<=box[3]+2));
    if(horizontalPanel(panel) && joinsFace){
      selected.add(panel.id);continue;
    }
    if(panel.role!=='fixed-fascia')continue;
    if(z<Math.max(4,body.frontClearance??0)+1 && targets.fronts.some(f=>f[phase==='before'?'from':'to']==='fixed' && boxes(f).some(b=>covers(b,box,5)))){
      selected.add(panel.id);continue;
    }
    // Linings entirely inside a reconfigured open compartment belong to that
    // compartment. Preserve a common back which also supports its neighbours.
    if(z>body.depth*.15 && targets.fronts.some(f=>f.replaceOverhang && (f.from==='open'||f.to==='open') &&
      boxes(f).some(b=>overlap([b[0]-4,b[1]-4,b[2]+4,b[3]+4],box)>=area(box)*.95))){
      selected.add(panel.id);
    }
  }
  for(const solid of scene.solids??[]){
    if(solid.moduleId!==body.id)continue;
    if(solid.groupId&&wholeMotions.has(solid.groupId)){selected.add(solid.id);continue;}
    const id=rawId(solid.id);
    for(const fixture of targets.fixtures){
      const ids=phase==='before'?fixture.oldIds:fixture.newIds;
      const named=ids.some(owner=>owner===id||owner+'-cover'===id||owner+'-ring'===id);
      // Older hook rows were exported under the wall panel's ID.
      const situated=phase==='before' && /крюч|вешал|hook/iu.test(solid.name) &&
        fixture.boxes.some(box=>covers(box,localView(body,frame,solid).box,9));
      if(named||situated)selected.add(solid.id);
    }
  }
  for(const change of targets.fronts){
    const kind=change[phase==='before'?'from':'to'], signedCount=phase==='before'?change.beforeCount:change.afterCount;
    if(change.continuousPair){
      const found=continuous.get(change)??[];
      if(found.length!==signedCount||boxes(change).some(box=>found.filter(part=>covers(box,localView(body,frame,part).box,3)).length!==1))
        fail('Не удалось однозначно связать цельные створки с полотнами сохранённого корпуса.');
    }
    if(kind==='drawer'&&signedCount!==undefined&&slidingFronts.filter(part=>boxes(change).some(b=>covers(b,part,3))).length!==signedCount)
      fail('Не удалось привязать к выбранному отсеку все настоящие выдвижные ящики.');
    if(kind!=='fixed')continue;
    const found=scene.panels.filter(p=>p.moduleId===body.id && p.role==='fixed-fascia' && selected.has(p.id) &&
      localView(body,frame,p).z<=(body.frontClearance??0)+1 && boxes(change).some(b=>covers(b,localView(body,frame,p).box,5)));
    const expected=signedCount??change.count;
    if(found.length!==expected)fail('Не удалось привязать к выбранному отсеку все глухие панели.');
  }
  return {selected, wholeMotions, pullMotions, pullFaces, continuous};
}

function replaceSelected<T extends {id:string}>(old:T[],next:T[],remove:Set<string>,add:Set<string>,suffix:string):T[]{
  const kept=old.filter(row=>!remove.has(row.id+suffix)), used=new Set(kept.map(x=>x.id));
  for(const row of next.filter(row=>add.has(row.id+suffix))){
    if(used.has(row.id))fail('Выбранная деталь пересекается с другой сохранённой деталью. Уточните отсек.');
    kept.push(row);used.add(row.id);
  }
  return kept;
}

function hasRoom(panel:FreePanel,center:[number,number,number],radius:number){
  if(panel.bend||panel.rotation)return false;
  const coords=panel.plane==='xy'?[center[0]-panel.x,center[1]-panel.y]:[center[1]-panel.y,center[2]-panel.z];
  const loops=outline(panel).map(sample);
  return Array.from({length:32},(_,i)=>{
    const a=i*Math.PI/16,point:[number,number]=[coords[0]+radius*Math.cos(a),coords[1]+radius*Math.sin(a)];
    return inLoop(point,loops[0])&&!loops.slice(1).some(loop=>inLoop(point,loop));
  }).every(Boolean);
}

/** Fit the lens and its machining to the actual saved lining. The surrounding panel retains its stock, finish and outline. */
function seatLights(spec:WebSpec, body:Module, targets:CaseworkEditTargets, saved:Scene) {
  const touched=new Set<string>(),cuts=new Map<string,RoundNicheSocket[]>();
  for(const id of targets.fixtures.flatMap(f=>f.newIds)){
    const cover=spec.solids?.find(s=>s.id===id+'-cover'),lamp=spec.solids?.find(s=>s.id===id);
    const ring=spec.solids?.find(s=>s.id===id+'-ring');
    const rim=cover?.geometry.kind==='extrusion'&&cover.geometry.contours[0][0];
    if(!cover||!lamp||!rim||rim.type!=='circle')return fail('Для выбранного светильника требуется круглая накладка.');
    const horizontal=body.yaw%180===0, axis=horizontal?2:0, coord=horizontal?'z':'x';
    const sign=body.yaw===0||body.yaw===90?1:-1;
    const center:[number,number,number]=[cover.x,cover.y,cover.z];
    const supports=spec.panels.filter(p=>p.plane===(horizontal?'xy':'yz') &&
      (p.role==='back'||p.role==='fixed-fascia') && hasRoom(p,center,rim.radius) &&
      saved.panels.some(old=>old.id===p.id+'/panel'&&old.moduleId===body.id))
      .sort((a,b)=>sign*(a[coord]-b[coord]));
    const support=supports[0];
    if(!support)return fail('Не удалось посадить светильник в сохранённую стенку ниши. Уточните его положение.');
    const face=sign>0?support[coord]:support[coord]+support.thickness;
    const delta=face-center[axis];
    if(lamp.geometry.kind!=='extrusion' || cover.geometry.kind!=='extrusion' || ring&&ring.geometry.kind!=='extrusion' ||
       (face-body[coord])*sign+cover.geometry.height+lamp.geometry.height+(ring?.geometry.kind==='extrusion'?ring.geometry.height:0)>body.depth+.05)
      return fail('За выбранной стенкой недостаточно глубины для корпуса светильника.');
    center[axis]=face;
    const sockets=cuts.get(support.id)??[];
    if(sockets.some(s=>Math.hypot(...s.center.map((v,i)=>v-center[i]))<s.radius+rim.radius))return fail('Вырезы выбранных светильников пересекаются.');
    sockets.push({center,radius:rim.radius});cuts.set(support.id,sockets);touched.add(support.id+'/panel');
    for(const solid of ring?[cover,lamp,ring]:[cover,lamp]){solid[coord]+=delta;solid.groupId=support.groupId;}
  }
  spec.panels=spec.panels.map(p=>cuts.has(p.id)?cutRoundNicheSockets(p,cuts.get(p.id)!):p);
  return touched;
}

/** Build the revision from the saved assembly and graft only addressed parts and their physical dependants. */
export function mergeCaseworkEdit({beforeSpec,candidateSpec,beforeLayout,afterLayout,targets,beforeScene}:CaseworkEditScopeInput & {beforeScene?:Scene}):WebSpec {
  const scene=beforeScene??compileScene(beforeSpec), proposed=compileScene(candidateSpec);
  const block=beforeLayout.blocks[0], body=beforeSpec.modules.find(m=>m.id===block.id);
  const newBody=candidateSpec.modules.find(m=>m.id===body?.id), newBlock=afterLayout.blocks.find(b=>b.id===block.id);
  if(!body||!newBody||!newBlock)return fail('Не удалось связать выбранный отсек с исходным корпусом.');
  const old=selectScope(scene,body,block.bbox,targets,beforeLayout,'before'), next=selectScope(proposed,newBody,newBlock.bbox,targets,afterLayout,'after');
  for(const leaves of old.continuous.values()){
    const ids=new Set(leaves.flatMap(leaf=>[leaf.id,leaf.groupId]));
    if(leaves.some(leaf=>{
      const panel=beforeSpec.panels.find(p=>p.id===rawId(leaf.id));
      return !panel||panel.outline!=='rectangle'||panel.contours||panel.rotation||leaf.holes.length||leaf.milling?.length||leaf.bend;
    })||
      beforeSpec.objectEdits?.some(edit=>ids.has(edit.target.id)))
      return fail('На выбранных полотнах есть отдельная обработка или правки. Подтвердите, какие из них перенести на цельные дверцы.');
  }
  const merged=structuredClone(beforeSpec), candidate=structuredClone(candidateSpec);
  const selectedMotions=new Set([...old.wholeMotions,...old.pullMotions]);
  const newMotions=new Set([...next.wholeMotions,...next.pullMotions]);
  const freshParts=[...proposed.panels,...proposed.solids??[]];
  const savedParts=[...scene.panels,...scene.solids??[]];
  // Pull-only doors retain their exact position, pivot, finish, and unrelated machining.
  for(const faceId of old.pullFaces){
    const p=merged.panels.find(v=>v.id===rawId(faceId)), q=candidate.panels.find(v=>v.id===rawId(faceId));
    if(!p||!q||!next.pullFaces.has(faceId))return fail('Не удалось сопоставить ручку с её сохранённой дверью.');
    const milling=[...(p.milling??[]).filter(c=>c.id!=='finger-pull'),...(q.milling??[]).filter(c=>c.id==='finger-pull')];
    if(milling.length)p.milling=milling;else delete p.milling;
    const motion=merged.motions?.find(m=>m.tracks.some(t=>t.partIds.includes(faceId)));
    const updated=candidate.motions?.find(m=>m.id===motion?.id);
    if(!motion||!updated)return fail('Не удалось сохранить открывание двери при замене ручки.');
    const newPulls=(candidate.solids??[]).filter(s=>pullPart(s.role)&&updated.tracks.some(t=>t.partIds.includes(s.id+'/solid')));
    for(const solid of newPulls)if(solid.materialId===q.materialId)solid.materialId=p.materialId;
    updated.tracks=motion.tracks.map(t=>({...t,partIds:[...t.partIds.filter(id=>!old.selected.has(id)),
      ...(t.partIds.includes(faceId)?newPulls.map(s=>s.id+'/solid'):[])]}));
    Object.assign(updated,{base:motion.base,label:motion.label,requiresOpen:motion.requiresOpen});
  }
  merged.panels=replaceSelected(merged.panels,candidate.panels,old.selected,next.selected,'/panel');
  merged.solids=replaceSelected(merged.solids??[],candidate.solids??[],old.selected,next.selected,'/solid');
  merged.motions=replaceSelected(merged.motions??[],candidate.motions??[],selectedMotions,newMotions,'');
  // Keep user edits (including colour and edge treatments) on every surviving target.
  const removed=new Set([...old.selected].filter(id=>!next.selected.has(id)));
  const priorParts=new Set(savedParts.map(p=>p.id));
  const recordedEdits=merged.objectEdits?.filter(op=>!removed.has(op.target.id)&&!old.wholeMotions.has(op.target.id))??[];
  const revisedFinish=new Set(proposed.panels.filter(panel=>panel.role==='fixed-fascia'&&next.selected.has(panel.id)&&
    targets.fronts.some(edit=>(edit.reviewedFixedBank==='finish'||edit.reviewedFixedBank==='both')&&
      edit.afterBoxes.some(box=>covers(box,localView(newBody,newBlock.bbox,panel).box,5)))&&
    !recordedEdits.some(edit=>edit.target.kind==='part'&&edit.target.id===panel.id&&
      (edit.action==='setAppearance'||edit.action==='setMaterial'))).map(panel=>panel.id));
  const newEdits=candidate.objectEdits?.filter(op=>op.target.kind==='part'&&next.selected.has(op.target.id)&&
    (!priorParts.has(op.target.id)||revisedFinish.has(op.target.id)&&(op.action==='setAppearance'||op.action==='setMaterial')))??[];
  if(merged.objectEdits || newEdits.length)merged.objectEdits=[...recordedEdits,...newEdits];
  const drilled=seatLights(merged,body,targets,scene);
  const required=new Set([...merged.panels,...merged.solids].flatMap(p=>p.groupId?[p.groupId]:[]));
  const groups=new Map((merged.groups??[]).map(g=>[g.id,g]));
  for(const group of required){
    const item=groups.get(group)??candidate.groups?.find(g=>g.id===group);
    if(!item)return fail('Не найдена сборка для изменённой детали.');
    groups.set(group,item);if(item.parentId)required.add(item.parentId);
  }
  const affectedGroups=new Set(savedParts.filter(p=>p.groupId&&old.selected.has(p.id)).map(p=>p.groupId!));
  merged.groups=[...groups.values()].filter(g=>required.has(g.id)||(!old.wholeMotions.has(g.id)&&!affectedGroups.has(g.id)));
  const after=seatScopedCasework({spec:merged,saved:scene,body,removed:old.selected,added:next.selected,
    wholeMotions:next.wholeMotions,revisedFinish});
  const finalParts=new Map([...after.panels,...after.solids??[]].map(p=>[p.id,p]));
  for(const p of savedParts){
    if(old.selected.has(p.id)||drilled.has(p.id)||old.pullFaces.has(p.id))continue;
    if(!samePublishedShape(p,finalParts.get(p.id)))return fail('Остановил правку до сохранения. Изменилась соседняя деталь «'+p.name+'».');
  }
  for(const m of scene.motions??[])if(!selectedMotions.has(m.id)&&!samePublishedShape(m,after.motions?.find(n=>n.id===m.id)))
    return fail('Остановил правку до сохранения. Изменилось открывание соседней детали «'+m.label+'».');
  // A substituted piece must survive materialization, even if its source ID matched an older part.
  for(const part of freshParts)if(next.selected.has(part.id)&&!finalParts.has(part.id))return fail('Выбранная деталь «'+part.name+'» отсутствует в сборке.');
  for(const part of proposed.panels)if(revisedFinish.has(part.id)&&finalParts.get(part.id)?.materialId!==part.materialId)
    return fail('Отделка выбранной неподвижной полосы перекрыта сохранённой операцией. Уточните, какой материал оставить.');
  const drawers=after.motions?.some(m=>m.kind==='drawer');
  if(targets.fronts.some(f=>f.from==='drawer') && !drawers && merged.fittings){
    const replaced=new Set([...old.wholeMotions,body.id]);
    merged.fittings=merged.fittings.filter(f=>!(f.moduleId&&replaced.has(f.moduleId)&&/направляющ|drawer.?slide|tandem|movento/iu.test(f.name)));
  }
  const milledPulls=after.panels.some(p=>p.milling?.some(m=>m.id==='finger-pull'));
  const notes=merged.assumptions.filter(note=>(milledPulls||!/^Фрезерованные захваты/iu.test(note))&&
    (drawers||!/^Направляющие /iu.test(note)));
  const hardwareNotes=candidate.assumptions.filter(n=>targets.fixtures.length&&/^Круглые светильники /u.test(n) ||
    (targets.pulls.length||targets.fronts.some(front=>front.withHandles))&&/профиль.{0,28}(?:ручк|хват)|(?:ручк|хват).{0,20}профил/iu.test(n));
  merged.assumptions=[...new Set([...hardwareNotes,...notes])].slice(0,20);
  return merged;
}

const plurals=new Intl.PluralRules('ru');
function quantity(n:number,one:string,few:string,many:string){
  const form=plurals.select(n);
  return n+' '+(form==='one'?one:form==='few'?few:many);
}

function editReportRows(request:string){
  const clauses=request.split(/[;!?\n]+|\.(?!\d)/u).map(s=>s.trim()).filter(Boolean);
  const messages=new Map<number,Set<string>>();
  const add=(find:(clause:string)=>boolean,message:string)=>{
    const index=clauses.findIndex(find),slot=index<0?clauses.length+messages.size:index;
    const group=messages.get(slot)??new Set<string>();
    group.add(message);messages.set(slot,group);
  };
  const lines=()=>[...messages].sort(([a],[b])=>a-b).map(([,parts])=>[...parts].join(' '));
  return {clauses,add,lines};
}

/** Describe the published parts when an edit makes no geometric change. The saved annotations can belong to an older revision. */
export function describeExistingCasework(scene:Scene, body:Module, frame:Box, feedback:CaseworkTopologyFeedback, wantsPulls:boolean, request:string) {
  const panels=scene.panels.filter(part=>part.moduleId===body.id);
  const solids=(scene.solids??[]).filter(part=>part.moduleId===body.id);
  const motions=new Map((scene.motions??[]).flatMap(motion=>{
    const kind=motion.kind==='drawer'?'drawer':motion.tracks.some(t=>t.type==='hinge'&&Math.abs(t.axis[1])<.1)?'flap':'door';
    return motion.tracks.flatMap(track=>track.partIds.map(id=>[id,kind] as const));
  }));
  const {add,lines}=editReportRows(request);
  let countConflict=false;
  const inArea=(part:Part,position:CaseworkTopologyFeedback['fronts'][number]['position'])=>atCaseworkPosition(localView(body,frame,part).box,frame,position);
  for(const change of feedback.fronts){
    const region=[change.position.y==='top'?'сверху':change.position.y==='bottom'?'снизу':'',
      change.position.x==='right'?'справа':change.position.x==='left'?'слева':''].filter(Boolean).join(' ');
    const place=region?' '+region:'';
    if(change.to==='open')continue;
    const faces=panels.filter(part=>inArea(part,change.position)&&(change.to==='fixed'?
      part.role==='fixed-fascia'&&localView(body,frame,part).z<=(body.frontClearance??0)+4:
      (part.role==='front'||part.role==='drawer-front')&&motions.get(part.id)===change.to));
    const names={door:'Распашные дверцы',drawer:'Выдвижные ящики',flap:'Откидные фасады',fixed:'Глухие фасадные панели'};
    add(clause=>readCaseworkTopologyFeedback(clause).fronts.some(f=>f.from===change.from&&f.to===change.to&&isDeepStrictEqual(f.position,change.position)),
      names[change.to]+place+' — '+faces.length+'.');
    if(change.count!==undefined && faces.length<change.count)countConflict=true;
  }
  if(wantsPulls){
    const position=feedback.pullAddress?.position??{};
    const handles=[...solids,...panels].filter(p=>p.role==='handle'&&inArea(p,position));
    const milled=panels.filter(p=>p.milling?.some(op=>op.id==='finger-pull')&&inArea(p,position));
    add(clause=>readCaseworkFeedback(clause).mentionsHandles,'Накладные ручки — '+handles.length+', фасады с фрезерованным захватом — '+milled.length+'.');
  }
  if(feedback.shoe){
    const shelves=panels.filter(p=>p.role==='shelf'&&/обув|shoe/iu.test(p.name)&&inArea(p,feedback.shoeAddress?.position??{}));
    add(clause=>/обув|shoe/iu.test(clause),'Обувные полки — '+shelves.length+(shelves.length===1?', верх полки на высоте '+Math.round(shelves[0].max[1])+' мм.':'.'));
  }
  for(const change of feedback.fixtures){
    const covers=solids.filter(part=>part.role==='light-cover'&&inArea(part,change.position));
    add(clause=>readCaseworkTopologyFeedback(clause).fixtures.some(f=>isDeepStrictEqual(f.position,change.position)),
      'Светильники с накладкой — '+covers.length+'.');
    if(change.count!==undefined && covers.length<change.count)countConflict=true;
  }
  return {rows:lines(),countConflict};
}

/** Keep the employee's grouping, with receipts only for actual, materialized changes. */
export function summarizeCaseworkEdit(before:Scene,after:Scene,targets:CaseworkEditTargets,request:string){
  const {clauses,add,lines}=editReportRows(request);
  if(targets.pulls.length){
    const oldHandles=before.solids?.filter(s=>s.role==='handle')??[];
    const nextHandles=after.solids?.filter(s=>s.role==='handle')??[];
    const serialized=(part:Solid)=>JSON.parse(JSON.stringify(part));
    const handles=nextHandles.filter(part=>{
      const old=oldHandles.find(s=>s.id===part.id);
      return !old||!isDeepStrictEqual(serialized(part),serialized(old));
    });
    const removed=oldHandles.filter(s=>!nextHandles.some(part=>part.id===s.id)).length;
    const tonal=handles.length && handles.every(s=>after.materials.find(m=>m.id===s.materialId)?.baseMaterialId==='component-tonal-pull' ||
      after.panels.some(p=>p.groupId===s.groupId&&p.role==='front'&&p.materialId===s.materialId));
    const vertical=handles.length && handles.every(s=>s.max[1]-s.min[1]>2*Math.max(s.max[0]-s.min[0],s.max[2]-s.min[2]));
    add(c=>readCaseworkFeedback(c).mentionsHandles,handles.length?
      'На дверях '+quantity(handles.length,vertical?'вертикальная ручка':'ручка',vertical?'вертикальные ручки':'ручки',vertical?'вертикальных ручек':'ручек')+
        (tonal?' в тон фасадам':'')+'.':removed===1?'Убрана лишняя ручка.':removed>1?'Убраны лишние ручки — '+removed+'.':'Изменена выборка под захват на выбранных фасадах.');
  }
  if(targets.shoe.length){
    const n=after.panels.filter(p=>p.role==='shelf'&&/обув/iu.test(p.name)).length;
    add(c=>readCaseworkTopologyFeedback(c).shoe,'В обувной секции '+quantity(n,'промежуточная полка','промежуточные полки','промежуточных полок')+'.');
  }
  const nouns={fixed:['глухая панель','глухие панели','глухих панелей'],door:['распашная дверца','распашные дверцы','распашных дверец'],
    flap:['откидной фасад','откидных фасада','откидных фасадов'],drawer:['выдвижной ящик','выдвижных ящика','выдвижных ящиков'],
    open:['открытый отсек','открытых отсека','открытых отсеков']} as const;
  const previous={fixed:'глухих панелей',door:'распашных дверец',flap:'откидных фасадов',drawer:'выдвижных ящиков',open:'открытых отсеков'};
  for(const front of targets.fronts){
    if(front.continuousPair){
      add(c=>readCaseworkFeedback(c).mentionsHandles,'Собраны две цельные створки с парными вертикальными ручками в тон фасада.');
      continue;
    }
    if(front.withHandles){
      add(c=>readCaseworkFeedback(c).mentionsHandles,'У двух высоких полотен сделано распашное открывание и установлены парные ручки в тон фасадов.');
      continue;
    }
    const match=(c:string)=>readCaseworkTopologyFeedback(c).fronts.find(f=>f.from===(front.requestedFrom??front.from)&&f.to===front.to);
    if(front.from==='fixed'&&front.reviewedFixedBank){
      if(front.beforeCount!==undefined&&front.afterCount!==undefined&&front.beforeCount!==front.afterCount){
        add(c=>!!match(c),'В выбранном отсеке теперь '+quantity(front.afterCount,'глухая панель','глухие панели','глухих панелей')+'.');
        continue;
      }
      const stockChanged=after.panels.some(part=>part.role==='fixed-fascia'&&
        before.panels.some(old=>old.id===part.id&&old.materialId!==part.materialId));
      const boundsChanged=front.reviewedFixedBank!=='finish';
      const detail=stockChanged&&boundsChanged?'Границы и отделка неподвижных полос уточнены по исходному виду.':
        stockChanged?'Отделка неподвижных полос уточнена по исходному виду.':'Границы неподвижных полос совмещены с видимыми швами.';
      add(c=>!!match(c),detail);
      continue;
    }
    const position=clauses.map(match).find(Boolean)?.position;
    const where=[position?.y==='top'?'Сверху':position?.y==='bottom'?'Снизу':'',position?.x==='left'?'слева':position?.x==='right'?'справа':''].filter(Boolean).join(' ');
    const [one,few,many]=nouns[front.to], label=quantity(front.count,one,few,many);
    const detail=where?where+' — '+label+'.':'Вместо '+previous[front.from]+' — '+label+'.';
    add(c=>!!match(c),detail.charAt(0).toUpperCase()+detail.slice(1));
  }
  if(targets.fixtures.length){
    const ids=targets.fixtures.flatMap(f=>f.newIds);
    const count=after.solids?.filter(s=>s.role==='light-cover'&&ids.some(id=>s.id===id+'-cover/solid')).length??0;
    add(c=>readCaseworkTopologyFeedback(c).fixtures.length>0,'Вместо крючков — '+quantity(count,'врезной светильник','врезных светильника','врезных светильников')+
      (count===1?' под плоской прозрачной накладкой.':' под плоскими прозрачными накладками.'));
  }
  return formatEditReport(lines().map((details,i)=>({number:i+1,details})));
}
