import { createHash } from 'node:crypto';
import { rotateY, yawMatrix } from '@bazis/geometry';
import { addBarPull, addRunnerPair, type Hardware } from './cabinet-hardware.js';
import { axes, rectangle } from './contours.js';
import { framePoint, geometryBounds, multiplyRotation } from './frames.js';
import { facadeMilling, type LocatedProfiledFront } from './casework-front-relief.js';
import { barPostPlacement, profiledHandle, profiledHandleCenters, profiledRunnerCount, scheduledWallHangers } from './casework-profile-construction.js';
import { profiledRunnerLengths, profiledRunnerNote, readProfiledRunnerOrder, type ProfiledRunnerOrder } from './casework-profile-runners.js';
import { frontMilling, validateMilling } from './milling.js';
import type { SceneEdit } from './scene-edits-schema.js';
import { compileScene } from './scene.js';
import { modelError, webSpecSchema, type Frame, type Hole, type Module, type Motion, type Scene, type ScenePanel, type Solid, type Vec3, type WebSpec } from './spec.js';

type Body = Pick<Module, 'id'|'name'|'x'|'y'|'z'|'yaw'|'width'|'height'|'depth'>;
type Box = readonly [number,number,number,number];
type OwnedFront = { panel:ScenePanel; motion:Motion; track:number };
type Dimensions = [number,number,number];
type Overlay = { spec:WebSpec; scene:Scene; body:Body; ownerIds:readonly string[]; bodyBox:Box;
  details:LocatedProfiledFront; authored:string; wall:boolean; assumptions:Set<string> };

const zero:Vec3=[0,0,0];
function invalid(message:string):never { throw modelError('MODEL_INVALID',message); }
const namedId=(name:string)=>'profile-'+createHash('sha256').update(name).digest('hex').slice(0,20);
const dot=(a:Vec3,b:Vec3)=>a.reduce((value,n,i)=>value+n*b[i],0);
const subtract=(a:Vec3,b:Vec3):Vec3=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]];
const isHandle=(part:Solid)=>part.role==='handle'||part.role==='handle-post'||part.role==='hardware'&&/ручк|handle/iu.test(part.name);

function localBounds(body:Body,parts:readonly {min:Vec3;max:Vec3}[]) {
  const {c,s}=yawMatrix(body.yaw),origin:Vec3=[body.x,body.y,body.z];
  const corners=parts.flatMap(part=>[part.min,part.max].map(point=>rotateY(subtract(point,origin),{c,s:-s})));
  return {min:zero.map((_,axis)=>Math.min(...corners.map(point=>point[axis]))) as Vec3,
    max:zero.map((_,axis)=>Math.max(...corners.map(point=>point[axis]))) as Vec3};
}

function frontFrame(panel:ScenePanel) {
  if(panel.frame)return { frame:panel.frame, size:[panel.frame.width,panel.frame.height,panel.frame.thickness] as Dimensions };
  if(panel.plane==='xz')invalid('Укажите вертикальный подвижный фасад для фрезеровки.');
  const rotation:Frame['rotation']=panel.plane==='xy'?[0,0,0,1]:[.5,.5,.5,.5];
  return {frame:{origin:panel.min,rotation},size:axes[panel.plane].map(axis=>panel.max[axis]-panel.min[axis]) as Dimensions};
}

function targetFrame(panel:ScenePanel,body:Body) {
  if(panel.bend)invalid('Для фрезеровки «'+panel.name+'» нужна разметка плоского фасада.');
  const {frame,size}=frontFrame(panel);
  const normal=framePoint({...frame,origin:zero},[0,0,1]), inward=rotateY([0,0,1],yawMatrix(body.yaw));
  const agreement=dot(normal,inward);
  if(Math.abs(agreement)<.999)invalid('Укажите лицевую плоскость фасада «'+panel.name+'».');
  const face=agreement>0?'min' as const:'max' as const;
  return {frame,size,face};
}

function fronts(scene:Scene,owners:readonly string[],kind:'drawer'|'door'):OwnedFront[] {
  const panels=new Map(scene.panels.filter(panel=>owners.includes(panel.moduleId)&&
    panel.role===(kind==='drawer'?'drawer-front':'front')).map(panel=>[panel.id,panel]));
  return (scene.motions??[]).filter(motion=>motion.kind===kind).flatMap(motion=>motion.tracks.flatMap((track,index)=>{
    if(kind==='door'&&(track.type!=='hinge'||Math.abs(track.axis[1])<.999))return [];
    const selected=track.partIds.flatMap(id=>panels.get(id)?[panels.get(id)!]:[]);
    return selected.length===1?[{panel:selected[0],motion,track:index}]:[];
  }));
}

function photoBox(body:Body,frame:Box,panel:ScenePanel):Box {
  const [l,t,r,b]=frame,box=localBounds(body,[panel]);
  const x=(point:number)=>l+point/body.width*(r-l),y=(point:number)=>b-point/body.height*(b-t);
  return [x(box.min[0]),y(box.max[1]),x(box.max[0]),y(box.min[1])];
}

function intersection(a:Box,b:Box) {
  const area=([left,top,right,bottom]:Box)=>(right-left)*(bottom-top);
  const common=Math.max(0,Math.min(a[2],b[2])-Math.max(a[0],b[0]))*Math.max(0,Math.min(a[3],b[3])-Math.max(a[1],b[1]));
  return common/(area(a)+area(b)-common);
}

function chooseFronts(input:Overlay,scene:Scene) {
  const {body,bodyBox,ownerIds,details}=input, {features,targetFaces}=details;
  const pick=fronts(scene,ownerIds,features.kind==='drawers'?'drawer':'door').filter(({panel})=>{
    const material=scene.materials.find(stock=>stock.id===panel.materialId);
    return material&&(material.kind==='front'||material.kind==='board')&&
      !/стекл|зеркал|\bglass\b|\bmirror\b/iu.test(material.name+' '+material.id);
  });
  const unclear=()=>invalid('Укажите '+(features.kind==='drawers'?'ящики':'дверцы')+' с фрезеровкой на общем виде изделия.');
  if(!targetFaces){
    if(pick.length!==features.count||new Set(pick.map(owner=>owner.motion.id)).size!==pick.length)return unclear();
    return pick;
  }
  if(targetFaces.length!==features.count)return unclear();
  const selected:OwnedFront[]=[];
  for(const box of targetFaces){
    const ranked=pick.map(owner=>({owner,coverage:intersection(box,photoBox(body,bodyBox,owner.panel))}))
      .sort((a,b)=>b.coverage-a.coverage);
    const a=ranked[0];
    if(!a||a.coverage<.54||ranked[1]&&a.coverage-ranked[1].coverage<.12||selected.includes(a.owner))return unclear();
    selected.push(a.owner);
  }
  if(new Set(selected.map(owner=>owner.motion.id)).size!==selected.length)return unclear();
  return selected;
}

function worldFrame(body:Body,local:Vec3):Frame {
  const diff=rotateY(local,yawMatrix(body.yaw)),angle=body.yaw*Math.PI/360;
  return {origin:[body.x+diff[0],body.y+diff[1],body.z+diff[2]],rotation:[0,Math.sin(angle),0,Math.cos(angle)]};
}

function movedSolid(solid:Solid, frame:Frame) {
  const [x,y,z]=framePoint(frame,solid.frame.origin);
  return {id:namedId(solid.id),name:solid.name,role:solid.role??'hardware_proxy',sku:solid.sku,materialId:solid.materialId,
    x,y,z,rotation:multiplyRotation(frame.rotation,solid.frame.rotation),geometry:solid.geometry};
}

function panelPoint(world:Vec3,frame:Frame) {
  const [x,y,z,w]=frame.rotation;
  return framePoint({origin:zero,rotation:[-x,-y,-z,w]},subtract(world,frame.origin));
}

function mountHandle(input:Overlay,scene:Scene,owner:OwnedFront,placement:ReturnType<typeof targetFrame>) {
  const {panel,motion,track}=owner, {body,details,authored,assumptions}=input;
  const partIds=new Set(motion.tracks[track].partIds);
  if(scene.solids?.some(part=>partIds.has(part.id)&&isHandle(part)))return;
  const box=localBounds(body,[panel]), width=box.max[0]-box.min[0],height=box.max[1]-box.min[1];
  const thickness=placement.size[2],handle=profiledHandle(details.features,width,height,authored,assumptions);
  if(!handle||panel.milling?.some(operation=>operation.id==='finger-pull'))return;
  if(handle.kind!=='knob'){
    const centers=profiledHandleCenters(authored);
    const found=barPostPlacement(panel.name,handle,centers,facadeMilling(details.features.relief,width,height,thickness),width,[height],thickness);
    if(found===undefined)invalid('Уточните межосевое расстояние ручки на фасаде «'+panel.name+'».');
    handle.centers=found;
  }
  const pseudo:ScenePanel={...panel,min:[0,0,0],max:[width,height,thickness],holes:[]};
  const hardware:Hardware={groups:[],solids:[]};
  addBarPull(hardware,pseudo,handle);
  const frame=worldFrame(body,box.min);
  const holes:Hole[]=pseudo.holes.map(hole=>{
    const [u,v]=panelPoint(framePoint(frame,[hole.center[0],hole.center[1],0]),placement.frame);
    return {...hole,face:placement.face==='min'?'max':'min',center:[u,v]};
  });
  const group=panel.groupId?undefined:{id:namedId(panel.id+'-handle'),moduleId:panel.moduleId,name:panel.name+' · ручка'};
  return {group,solids:hardware.solids.map(item=>({...movedSolid(item,frame),groupId:panel.groupId??group!.id})),holes};
}

function overlapsPart(part:Pick<Solid,'min'|'max'>, other:Pick<Solid,'min'|'max'>) {
  return part.min.every((point,axis)=>Math.min(part.max[axis],other.max[axis])-Math.max(point,other.min[axis])>.1);
}

function runnerParts(scene:Scene,owner:OwnedFront,module:Module,order:ProfiledRunnerOrder) {
  const {motion,track,panel}=owner, actual=motion.tracks[track];
  if(actual.type!=='slide')return;
  const ids=new Set(actual.partIds), boxPanels=scene.panels.filter(part=>ids.has(part.id)&&part.id!==panel.id);
  if(!boxPanels.length)return;
  const estimate=localBounds(module,boxPanels),[left,y,z]=estimate.min,[right]=estimate.max;
  const stroke=Math.hypot(...actual.offset);
  if(!stroke||order.travel!==undefined&&order.travel>stroke+.01)return;
  const lengths=profiledRunnerLengths(order,module.depth-z,Math.ceil(stroke/50)*50);
  const trials=[
    {left,right,y:y-10.5,z,sideThickness:13},
    ...(order.family==='generic'?[{left:left-14,right:right+14,y,z,sideThickness:0}]:[]),
  ];
  const frame=worldFrame(module,zero), obstacles=[...scene.panels,...scene.solids??[]];
  for(const nominalLength of lengths)for(const build of trials){
    if(build.right-build.left<2*build.sideThickness+26 || build.y+1<-.01)continue;
    const travel=order.travel??Math.min(stroke,nominalLength);
    const example={family:order.family,brand:'BLUM',nominalLength,sideStabilizer:false};
    const kit:Hardware={groups:[],solids:[]};
    addRunnerPair(kit,module,example,{drawerKey:motion.id+'/',length:nominalLength-4,...build});
    const solids=kit.solids.map(part=>({...movedSolid(part,frame),groupId:namedId(kit.groups[0].id)}));
    // Confirm the mounting lanes against the actual boards before adding any rails.
    const placed=solids.map(part=>geometryBounds(part.geometry,{origin:[part.x,part.y,part.z],rotation:part.rotation}));
    if(placed.some(part=>obstacles.some(other=>overlapsPart(part,other))))continue;
    // In the open pose the drawer and intermediate profiles track the same two lanes.
    // Check the swept translation against stationary panels and fittings.
    const stationary=obstacles.filter(part=>!ids.has(part.id));
    const blocked=placed.some((part,i)=>{
      const fraction=kit.solids[i].id.includes('/moving-')?1:kit.solids[i].id.includes('/intermediate-')?.5:0;
      if(!fraction)return false;
      const offset=actual.offset.map(axis=>axis*(travel/stroke)*fraction);
      const sweep={ min:part.min.map((value,axis)=>value+Math.min(0,offset[axis])) as Vec3,
        max:part.max.map((value,axis)=>value+Math.max(0,offset[axis])) as Vec3 };
      return stationary.some(other=>overlapsPart(sweep,other));
    });
    if(blocked)continue;
    const label=kit.groups[0];
    const group={id:namedId(label.id),moduleId:module.id,name:label.name,properties:{PERO_HARDWARE_BRAND:'BLUM'}};
    return {group,solids,moving:solids.filter((_,i)=>kit.solids[i].id.includes('/moving-')).map(s=>s.id+'/solid'),
      intermediate:solids.filter((_,i)=>kit.solids[i].id.includes('/intermediate-')).map(s=>s.id+'/solid'),travel,stroke};
  }
}

/** Machine the selected existing blanks without replacing the casework or its mechanisms. */
export function applyCaseworkFacadeProfile(input:Overlay): {spec:WebSpec;scene:Scene} {
  const {body,details,authored,wall,ownerIds,assumptions}=input;
  let spec=input.spec,scene=input.scene;
  if(wall&&scheduledWallHangers(authored)){
    spec=webSpecSchema.parse({...spec,modules:spec.modules.map(module=>ownerIds.includes(module.id)&&!module.hanging?
      {...module,hanging:{family:'camar'}}:module)});
    scene=compileScene(spec);
    assumptions.add('Настенные навесы CAMAR указаны в ТЗ. Серия и присадка подлежат согласованию.');
  }
  const chosen=chooseFronts(input,scene),edits:SceneEdit[]=[],groups=[...spec.groups??[]],solids=[...spec.solids??[]];
  const motions=new Map((spec.motions??[]).map(motion=>[motion.id,motion]));
  const attach=(owner:OwnedFront,ids:string[],intermediate:string[]=[],travel?:number)=>{
    const motion=motions.get(owner.motion.id)??owner.motion;
    const tracks=motion.tracks.map((track,index)=>{
      if(index!==owner.track)return track;
      const partIds=[...track.partIds,...ids];
      if(track.type!=='slide'||travel===undefined)return {...track,partIds};
      const stroke=Math.hypot(...track.offset);
      return {...track,partIds,offset:track.offset.map(coordinate=>coordinate/stroke*travel) as Vec3};
    });
    const track=tracks[owner.track];
    if(intermediate.length&&track.type==='slide')tracks.push({...track,partIds:intermediate,offset:track.offset.map(coordinate=>coordinate/2) as Vec3});
    motions.set(motion.id,{...motion,tracks});
  };
  for(const owner of chosen){
    const panel=owner.panel,placement=targetFrame(panel,body),[width,height,thickness]=placement.size;
    if(Math.min(width,height)<60)invalid('На фасаде «'+panel.name+'» не хватает места под пояса фрезеровки.');
    const geometry={...facadeMilling(details.features.relief,width,height,thickness),face:placement.face};
    const operations=[...(panel.milling??[]).filter(op=>!/^belt-\d+$/u.test(op.id)),...frontMilling(geometry,width,height,thickness,panel.name)];
    const handle=mountHandle(input,scene,owner,placement);
    const holes=[...panel.holes,...handle?.holes??[]];
    try{validateMilling(operations,panel.contours??[rectangle(width,height)],thickness,holes,panel.name);}
    catch(error){return invalid(panel.name+' — проверьте положение поясов и существующей присадки. '+(error instanceof Error?error.message:''));}
    const target={kind:'part' as const,id:panel.id};
    if(handle){
      if(handle.group)groups.push(handle.group);
      solids.push(...handle.solids);
      attach(owner,handle.solids.map(solid=>solid.id+'/solid'));
      edits.push({action:'replaceHoles',target,holes});
    }
    edits.push({action:'replaceMilling',target,operations});
  }
  const runnerOrder=readProfiledRunnerOrder(authored);
  if(runnerOrder){
    const drawers=fronts(scene,ownerIds,'drawer'),signed=profiledRunnerCount(authored);
    if(signed!==undefined&&drawers.length!==signed)invalid('Укажите ящики для '+signed+' комплектов направляющих BLUM.');
    for(const drawer of drawers){
      const ids=new Set(drawer.motion.tracks.flatMap(track=>track.partIds));
      if(scene.solids?.some(part=>ids.has(part.id)&&/направляющ/iu.test(part.name)))continue;
      const module=spec.modules.find(module=>module.id===drawer.panel.moduleId);
      const kit=module&&runnerParts(scene,drawer,module,runnerOrder);
      if(!kit)return invalid(runnerOrder.length!==undefined?
        'Направляющие BLUM длиной '+runnerOrder.length+' мм не помещаются в монтажном канале «'+drawer.panel.name+'». Уточните длину или свободную глубину.' :
        'Для «'+drawer.panel.name+'» нужен свободный монтажный канал направляющих BLUM. Уточните глубину или схему крепления.');
      groups.push(kit.group);
      solids.push(...kit.solids);
      attach(drawer,kit.moving,kit.intermediate,kit.travel);
      if(kit.travel<kit.stroke-.01)assumptions.add('Ход выдвижения принят '+Math.round(kit.travel*10)/10+' мм по доступной длине профилей.');
    }
    if(drawers.length)assumptions.add(profiledRunnerNote(drawers.length));
  }
  assumptions.add('Пояса фрезеровки построены на выбранных фасадах. Глубина и сечение приняты для эскиза.');
  const result=webSpecSchema.parse({...spec,groups,solids,motions:[...motions.values()],assumptions:[...assumptions].slice(0,20),
    objectEdits:[...spec.objectEdits??[],...edits]});
  const after=compileScene(result);
  const ids=new Set(chosen.map(owner=>owner.panel.id));
  const machined=after.panels.filter(panel=>ids.has(panel.id)&&panel.milling?.filter(operation=>/^belt-\d+$/u.test(operation.id)).length===details.features.relief.rings);
  if(machined.length!==chosen.length)invalid('Не удалось подтвердить пояса фрезеровки на выбранных фасадах.');
  return {spec:result,scene:after};
}
