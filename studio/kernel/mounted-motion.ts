import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {mountMarker} from '../../packages/web-model/src/b3d-mount-import.js';
import {makeGlb} from '../../packages/web-model/src/glb.js';
import {nativeChild,nativeProperties,nativeValue,readNativePreviewModel,type NativeNode}
  from '../../packages/web-model/src/native-artifact.js';
import {auditBoring} from './boring-audit.js';
import {reviewHardwareMotion,type HardwareMotionMount,type HardwareMotionReview} from './hardware-motion.js';

type Channel=NonNullable<HardwareMotionMount['channels']>[number];
type Group={members:Set<string>;channels:Channel[];panels:Set<string>;fixed:boolean;hinged:boolean};

// Только после импорта, проверившего состав, подписи и принадлежность ветвей.
// Один FastID может повторяться в разных узлах. Сопоставление ведём по UID
// экземпляров, включая отдельные винты, на которых лежат каналы ручки.
export function readMountedGroups(bytes:Buffer,visible:ReadonlySet<string>){
  const {model}=readNativePreviewModel(bytes);
  const owners=new Map<number,Group>(),groups=new Map<string,Group>();
  let withoutMesh=0;
  function walk(node:NativeNode,group?:Group,hinged=false){
    const type=nativeValue(node,'Type'),id=Number(nativeValue(node,'ID'));
    const key='b3d-'+id;
    const anim=nativeChild(node,'Anim');
    const door=hinged||nativeValue(anim,'AnimType')===1;
    if((type===1005||type===4001)&&mountMarker(node)){
      const instance=nativeProperties(node).get('PERO_MOUNT_ID')!;
      group=groups.get(instance)??{members:new Set<string>(),channels:[],panels:new Set<string>(),fixed:false,hinged:false};
      groups.set(instance,group);
      if(door)group.hinged=true;
      else group.fixed=true;
    }
    if(type===3001){
      if(group)owners.set(id,group);
      if(!visible.has(key))withoutMesh++;
    }
    if(group&&visible.has(key))group.members.add(key);
    for(const entry of nativeChild(node,'Objs')?.children??[])walk(entry,group,door);
  }
  for(const node of model.children)walk(node);
  let unlinked=0;
  if(owners.size){
    const audit=auditBoring(bytes);
    for(const h of audit.holes){
      const kit=owners.get(h.ownerId);
      if(!kit)continue;
      if(h.status==='matched'){
        const panelId='b3d-'+h.panelId;
        kit.panels.add(panelId);
        kit.channels.push({panelId,entry:h.entry,direction:h.direction,diameterMm:h.diameterMm,depthMm:h.depthMm});
      }
      else unlinked++;
    }
    // Отсутствие отверстий у подтверждённого покупного тела допустимо.
    const known=new Set(audit.holes.map(h=>h.ownerId));
    for(const body of audit.catalogBodies??[])known.add(body.ownerId);
    for(const id of owners.keys())if(!known.has(id))unlinked++;
  }
  const mounts:HardwareMotionMount[]=[];
  let conditional=false;
  for(const [id,g] of groups){
    if(g.hinged&&g.fixed)conditional=true;
    if(g.members.size)mounts.push({id:'b3d-'+id,meshIds:[...g.members],panelIds:[...g.panels],channels:g.channels});
  }
  return {mounts,withoutMesh,conditional,unlinked};
}

const label=(s:string)=>s.replace(/[\s\p{C}]+/gu,' ').trim();

// Исполнитель получает только байты выбранного файла. У разных входов
// в студию нет своей трактовки поз, геометрии и единиц измерения.
export function reviewMountedFile(bytes:Buffer):HardwareMotionReview{
  try{
    const {scene,nativeMeshes}=importB3dWithNativeMeshes(bytes,'assembly.b3d');
    const {mounts,withoutMesh,conditional,unlinked}=readMountedGroups(bytes,new Set(nativeMeshes.map(p=>p.id)));
    const report=reviewHardwareMotion(scene,makeGlb(scene,undefined,nativeMeshes),nativeMeshes,mounts);
    const notes=new Set(report.notes);
    const missing=Math.max(scene.unresolvedB3dFasteners??0,withoutMesh);
    if(missing)notes.add('Записей крепежа и присадки без собственной 3D-геометрии '+missing+'. Их тела не проверены.');
    if(unlinked)notes.add('Не все крепления удалось связать с панелями. Требуется сверка посадки.');
    if(conditional)notes.add('Поворот двери показан условно. Работа рычагов петли не подтверждена.');
    const coverage=report.coverage==='checked'&&(missing||unlinked||conditional)?'partial':report.coverage;
    return {...report,coverage,notes:[...notes],parts:report.parts.map(p=>({...p,name:label(p.name)})),
      motions:report.motions.map(m=>({...m,label:label(m.label)}))};
  }catch{
    return {coverage:'unavailable',examined:0,tested:0,parts:[],motions:[],unverified:0,findings:[],
      notes:['Не удалось прочитать фурнитуру или положения выбранной сборки.']};
  }
}
