import { rotateY, yawMatrix } from '@bazis/geometry';
import { replaceFixedDoors } from './kitchen-revision-bank.js';
import { compileScene } from './scene.js';
import { material, type Module, type Scene, type ScenePanel, type Vec3, type WebSpec } from './spec.js';

type Bounds = Pick<ScenePanel,'min'|'max'>;
const overlap=(a:Bounds,b:Bounds,axis:number)=>Math.min(a.max[axis],b.max[axis])-Math.max(a.min[axis],b.min[axis]);
const allParts=(scene:Scene)=>[...scene.panels,...scene.solids??[]];

function localBounds(part:Bounds,module:Module):Bounds {
  const matrix=yawMatrix(module.yaw);
  const reverse={c:matrix.c,s:-matrix.s};
  const a=rotateY(part.min,reverse),b=rotateY(part.max,reverse);
  return {min:a.map((value,i)=>Math.min(value,b[i])) as Vec3,max:a.map((value,i)=>Math.max(value,b[i])) as Vec3};
}

function fullyBlocked(leaf:ScenePanel,target:ReturnType<typeof allParts>[number],module:Module,at:number){
  const panel=localBounds(leaf,module),blocker=localBounds(target,module);
  const span=panel.max[0]-panel.min[0],occluded=overlap(panel,blocker,0);
  return at<.075&&['side-l','side-r'].includes(target.role??'')&&
    overlap(panel,blocker,1)>(panel.max[1]-panel.min[1])*.77&&occluded>span*.68&&span-occluded<120&&
    Math.min(Math.abs(blocker.max[2]-panel.min[2]),Math.abs(blocker.min[2]-panel.max[2]))<=1;
}

function reshapeCornerFronts(spec:WebSpec,scene:Scene,owner:Module,leaves:ScenePanel[],blocked:ReadonlySet<string>,
  level?:number, sideReturn?:{width:number;left:boolean}){
  const next=structuredClone(spec);
  const originalIds=new Set(next.panels.map(panel=>panel.id));
  replaceFixedDoors(next,[owner.id],scene);
  const fixed=next.panels.filter(panel=>!originalIds.has(panel.id));
  for(const [i,panel] of fixed.entries()){
    const leaf=leaves[i],hinge=scene.motions?.flatMap(motion=>motion.tracks).find(track=>
      track.type==='hinge'&&track.partIds.length===1&&track.partIds[0]===leaf.id);
    if(hinge?.type!=='hinge'||Math.abs(hinge.axis[1])<.999)return;
    const needsWork=blocked.has(leaf.id);
    if(needsWork&&sideReturn){
      const gap=4, free=panel.uSize-sideReturn.width, yaw=yawMatrix(owner.yaw);
      const shift=(distance:number)=>{
        const [x,,z]=rotateY([distance,0,0],yaw);
        return {x:panel.x+x,z:panel.z+z};
      };
      const far=shift(sideReturn.left?panel.uSize:0);
      const hinged={...panel,id:panel.id+'-swing',name:leaf.name,uSize:free,role:'front' as const,
        ...shift(sideReturn.left?sideReturn.width:0)};
      if(!sideReturn.left)Object.assign(panel,shift(free+gap));
      panel.uSize=sideReturn.width-gap;
      next.panels.push(hinged);
      (next.motions??=[]).push({id:hinged.id,label:hinged.name,kind:'door',base:0,
        tracks:[{...hinge,pivot:[far.x,hinged.y,far.z],angleDegrees:(sideReturn.left?-1:1)*Math.abs(hinge.angleDegrees),partIds:[hinged.id+'/panel']}]});
      continue;
    }
    if(needsWork&&level===undefined)continue;
    const split=needsWork&&level!==undefined?level:undefined;
    const y=split===undefined?leaf.min[1]:split+2;
    const movable=split===undefined?panel:{...panel,id:panel.id+'-upper',y,vSize:leaf.max[1]-y};
    movable.role='front';movable.name=split===undefined?leaf.name:`Верхний фасад · ${owner.name}`.slice(0,140);
    if(split!==undefined){panel.vSize=split-2-panel.y;next.panels.push(movable);}
    (next.motions??=[]).push({id:movable.id,label:movable.name,kind:'door',base:0,
      tracks:[{...hinge,pivot:[hinge.pivot[0],y,hinge.pivot[2]],partIds:[movable.id+'/panel']}]});
  }
  return next;
}

/** Choose a working swing for unassigned tall doors where a perpendicular lower run meets them. */
export function resolveKitchenCornerMotions(source:WebSpec) {
  let spec=source,scene=compileScene(spec);
  const notes:string[]=[];
  for(const {motionId} of scene.motionWarnings??[]){
    const warning=scene.motionWarnings?.find(item=>item.motionId===motionId);
    if(!warning)continue;
    const leaf=scene.panels.find(part=>part.id===warning.partId),target=allParts(scene).find(part=>part.id===warning.againstId);
    const motion=scene.motions?.find(item=>item.id===motionId);
    const leafOwner=spec.modules.find(module=>module.id===leaf?.moduleId);
    const shared=target&&spec.sharedRuns?.find(run=>run.id===target.moduleId);
    const targetOwner=spec.modules.find(module=>module.id===target?.moduleId)??(shared&&spec.modules
      .find(module=>shared.moduleIds.includes(module.id)&&module.kitchenRow?.kind==='lower'));
    const track=motion?.tracks[0];
    if(!leaf||!target||!leafOwner||!targetOwner||leaf.role!=='front'||leafOwner.kitchenRow?.kind!=='tall'||
      targetOwner.kitchenRow?.kind!=='lower'||(leafOwner.yaw-targetOwner.yaw)%180===0||
      motion?.kind!=='door'||motion.base||motion.tracks.length!==1||track?.type!=='hinge'||Math.abs(track.axis[1])<.999||
      motion.requiresOpen?.length||leafOwner.hingeSides?.length||leafOwner.doorAngle!==undefined||!leafOwner.doors||
      leafOwner.frontHandle||leafOwner.frontMilling||leaf.holes.length||leaf.bend||leaf.milling?.length)continue;
    const closed=localBounds(leaf,leafOwner), blocker=localBounds(target,leafOwner);
    const lower=overlap(closed,blocker,1),width=closed.max[0]-closed.min[0];
    if(lower<=.2)continue;
    const previous=new Set(scene.motionWarnings?.map(item=>item.motionId));
    const accept=(candidate:WebSpec)=>{
      const result=compileScene(candidate);
      if(result.motionWarnings?.some(item=>item.motionId===motionId||!previous.has(item.motionId)))return false;
      spec=candidate;scene=result;return true;
    };
    const declaredIndex=spec.motions?.findIndex(item=>item.id===motionId||item.tracks.some(t=>t.partIds.includes(leaf.id)))??-1;
    if(declaredIndex>=0){
      const hasCoffeeFollower=scene.motions?.some(item=>item.kind==='drawer'&&item.requiresOpen?.includes(motionId)&&
        item.tracks.some(t=>scene.solids?.some(part=>part.role==='appliance-envelope'&&t.partIds.includes(part.id)&&/кофе|coffee/iu.test(part.name))));
      const degrees=Math.floor((Math.abs(track.angleDegrees)*warning.at-3)/5)*5;
      if(hasCoffeeFollower&&degrees>=90&&degrees<Math.abs(track.angleDegrees)){
        const folded=structuredClone(spec),swing=folded.motions![declaredIndex].tracks[0];
        if(swing.type==='hinge')swing.angleDegrees=degrees*Math.sign(track.angleDegrees);
        if(accept(folded))notes.push(`У створки перед кофемашиной предусмотрен ограничитель ${degrees}°. Полка выдвигается после открытия створки.`);
      }
      continue;
    }
    const lowerIds=new Set(shared?.moduleIds??[targetOwner.id]);
    const sameCorner=allParts(scene).filter(part=>part.moduleId&&lowerIds.has(part.moduleId)&&
      ['side-l','side-r','front','handle','countertop'].includes(part.role??''));
    const unusedLowerLeaf=(part:ScenePanel,at:number)=>{
      if(at>=.075||part.max[1]-(targetOwner.y+targetOwner.height)>145||!['side-l','side-r'].includes(target.role??''))return false;
      const plane=localBounds(part,leafOwner),span=plane.max[0]-plane.min[0];
      if(overlap(plane,blocker,0)<.26*span||overlap(plane,blocker,1)<(plane.max[1]-plane.min[1])*.77)return false;
      const adjoining=sameCorner.filter(other=>overlap(part,other,1)>.2).map(other=>localBounds(other,leafOwner));
      if(!adjoining.length)return false;
      const left=blocker.min[0]<plane.min[0];
      const remaining=left?plane.max[0]-Math.max(...adjoining.map(other=>other.max[0])):
        Math.min(...adjoining.map(other=>other.min[0]))-plane.min[0];
      return remaining-2*material(leafOwner.boardMaterial).thickness<190;
    };
    const leaves=scene.panels.filter(part=>part.moduleId===leafOwner.id&&part.role==='front');
    const blockedReturn=leaves.filter(part=>{
      const hit=scene.motionWarnings?.find(item=>item.partId===part.id);
      const obstacle=hit&&allParts(scene).find(item=>item.id===hit.againstId);
      return hit&&obstacle?.moduleId===targetOwner.id&&!part.milling?.length&&!part.holes.length&&
        (fullyBlocked(part,obstacle,leafOwner,hit.at)||unusedLowerLeaf(part,hit.at));
    });
    if(blockedReturn.some(part=>part.id===leaf.id)&&leaves.length===leafOwner.doors){
      const candidate=reshapeCornerFronts(spec,scene,leafOwner,leaves,new Set(blockedReturn.map(part=>part.id)));
      if(candidate&&accept(candidate))notes.push(`Неиспользуемая часть «${leafOwner.name}» за стыком рядов закрыта неподвижной панелью.`);
      continue;
    }
    const cut=targetOwner.y+targetOwner.height;
    const sideBlockers=allParts(scene).filter(part=>part.moduleId&&lowerIds.has(part.moduleId)&&['side-l','side-r'].includes(part.role??''));
    const split=leaves.filter(part=>{
      const hit=scene.motionWarnings?.find(item=>item.partId===part.id&&item.againstId===warning.againstId);
      const physical=localBounds(part,leafOwner),span=physical.max[0]-physical.min[0];
      const closeSide=sideBlockers.some(side=>{
        const contact=localBounds(side,leafOwner);
        return overlap(physical,contact,0)>Math.max(5,span*.025)&&Math.abs(contact.max[2]-physical.min[2])<=1;
      });
      return hit&&hit.at<.105&&closeSide&&part.min[1]+270<cut&&part.max[1]-cut>250&&
        !part.milling?.length&&!part.bend&&!part.holes.length;
    });
    if(split.some(part=>part.id===leaf.id)&&leaves.length===leafOwner.doors){
      const candidate=reshapeCornerFronts(spec,scene,leafOwner,leaves,new Set(split.map(part=>part.id)),cut);
      if(candidate&&accept(candidate))notes.push(`Нижняя часть «${leafOwner.name}» за примыканием — глухой возврат. Выше соседней столешницы сохранены открывающиеся створки.`);
      continue;
    }
    const index=Number(/\/door-(\d+)$/u.exec(leaf.id)?.[1]);
    if(!Number.isInteger(index)||index>=leafOwner.doors||width<180)continue;
    const naturalHand=localBounds({min:track.pivot,max:track.pivot},leafOwner).min[0]<=closed.min[0]+1?'left':'right';
    const hand=naturalHand==='left'?'right':'left';
    const turned=structuredClone(spec);
    const setHand=(next:'left'|'right')=>{
      const changed=turned.modules.find(module=>module.id===leafOwner.id)!;
      changed.hingeSides=Array.from({length:changed.doors},(_,i)=>i===index?next:i%2?'right':'left');
    };
    setHand(hand);
    if(accept(turned)){
      notes.push(`Для фасада «${leafOwner.name}» выбрана сторона петель со свободным ходом ${Math.abs(track.angleDegrees)}°.`);
      continue;
    }
    const near=[target,...allParts(scene).filter(part=>part.moduleId&&lowerIds.has(part.moduleId)&&overlap(leaf,part,1)>.2&&
      ['side-l','side-r','front','handle','countertop','back'].includes(part.role??''))].map(part=>localBounds(part,leafOwner));
    if(!near.length)continue;
    const left=(blocker.min[0]+blocker.max[0])/2<(closed.min[0]+closed.max[0])/2;
    const clearance=left?Math.max(...near.map(part=>part.max[0]))+4-closed.min[0]:
      closed.max[0]-Math.min(...near.map(part=>part.min[0]))+4;
    if(clearance<2)continue;
    if(clearance>Math.min(48,width*.085)){
      // Keep the same cabinet and shelves. Cover the obstructed strip in the
      // adjoining corner while leaving an independently accessible leaf.
      const datum=Math.ceil(clearance*10)/10;
      if(warning.at<.105&&datum>=18&&width-datum-2*material(leafOwner.boardMaterial).thickness>=190&&
        leaves.length===leafOwner.doors){
        const candidate=reshapeCornerFronts(spec,scene,leafOwner,leaves,new Set([leaf.id]),undefined,{width:datum,left});
        if(candidate&&accept(candidate))notes.push(`За примыканием оставлен глухой добор ${datum-4} мм. Остальная часть фасада открывается.`);
      }
      continue;
    }
    setHand(left?'right':'left');
    const adjusted=Math.round((width-clearance)*10)/10;
    const positiveWidth=leafOwner.yaw===0||leafOwner.yaw===270;
    (turned.objectEdits??=[]).push({action:'resizePanel',target:{kind:'part',id:leaf.id},
      size:leaf.plane==='xy'?{u:adjusted}:{v:adjusted},anchor:left===positiveWidth?'max':'min'});
    if(accept(turned))notes.push(`Для фасада «${leafOwner.name}» оставлен торцевой зазор ${Math.round(clearance*10)/10} мм с учётом ручек соседнего ряда. Свободный ход ${Math.abs(track.angleDegrees)}°.`);
  }
  return {spec,scene,notes};
}
