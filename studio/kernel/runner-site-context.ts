import type {B3dViewMesh} from '../../packages/web-model/src/b3d-view-mesh.js';
import type {Frame,Scene} from '../../packages/web-model/src/spec.js';
import type {HardwareDefinition} from '../library/hardware-catalog.js';
import {framePoint,identity,multiplyRotation,unitQuaternion} from '../../packages/web-model/src/frames.js';
import {nativeChild,nativeFrame,nativeProperties,nativeValue,readNativePreviewModel,type NativeNode}
  from '../../packages/web-model/src/native-artifact.js';
import {mountMarker} from '../../packages/web-model/src/b3d-mount-import.js';
import type {BoringAudit} from './boring-audit.js';

// Один фактически установленный комплект. Индекс в partIds совпадает
// с индексом в definition.parts. UID относится к байтам именно этого B3D.
export type RunnerSiteContext={
  b3d:Buffer;
  definition:HardwareDefinition;
  partIds:readonly number[];
  bindings:Readonly<Record<string,string>>;
  anchors:Readonly<Record<string,Frame>>;
  scene:Scene;
  nativeMeshes:readonly B3dViewMesh[];
  objects?:ReadonlyMap<number,{node:NativeNode;world:Frame}>;
  audit:BoringAudit;
};

type Objects=ReadonlyMap<number,{node:NativeNode;world:Frame}>;
const invalid=()=>Error('Не удалось сопоставить экземпляр направляющей с картой установки.');

export function runnerObjects(b3d:Buffer):Map<number,{node:NativeNode;world:Frame}>{
  const {model}=readNativePreviewModel(b3d);
  const objects=new Map<number,{node:NativeNode;world:Frame}>();
  function visit(node:NativeNode,parent:Frame){
    const uid=nativeValue(node,'ID');
    if(typeof uid!=='number'||!Number.isSafeInteger(uid)||uid<1||objects.has(uid))throw invalid();
    const local=nativeFrame(node);
    const world={origin:framePoint(parent,local.origin),
      rotation:unitQuaternion(multiplyRotation(parent.rotation,local.rotation),'Установка')};
    objects.set(uid,{node,world});
    for(const n of nativeChild(node,'Objs')?.children??[])visit(n,world);
  }
  for(const entry of model.children)visit(entry,{rotation:identity,origin:[0,0,0]});
  return objects;
}

// Запись распределена по неподвижной, промежуточной и подвижной ветвям.
// Установщик присваивает UID в порядке исходных частей. Общий FastID
// у нескольких винтов для восстановления этого порядка не подходит.
export function runnerMembers(objects:Objects,definition:HardwareDefinition):number[][]{
  const instances=new Map<number,number[]>();
  for(const {node} of objects.values()){
    if(!mountMarker(node))continue;
    const meta=nativeProperties(node);
    if(meta.get('PERO_MOUNT_ARTICLE')!==definition.article||meta.get('PERO_MOUNT_MAKER')!==definition.maker)continue;
    const key=Number(meta.get('PERO_MOUNT_ID'));
    if(!Number.isSafeInteger(key)||!objects.has(key))throw invalid();
    const ids=instances.get(key)??[];
    for(const part of nativeChild(node,'Objs')?.children??[]){
      const id=Number(nativeValue(part,'ID'));
      if(objects.get(id)?.node!==part)throw invalid();
      ids.push(id);
    }
    instances.set(key,ids);
  }
  return [...instances].sort(([a],[b])=>a-b).map(([,ids])=>{
    ids.sort((a,b)=>a-b);
    if(!ids.length||ids.length!==definition.parts.length||ids.some((uid,i)=>
      nativeValue(objects.get(uid)?.node,'Type')!==definition.parts[i].type))throw invalid();
    return ids;
  });
}

export function runnerMemberIds(b3d:Buffer,definition:HardwareDefinition,instance:number):number[]{
  const ids=runnerMembers(runnerObjects(b3d),definition)[instance];
  if(!Number.isSafeInteger(instance)||instance<0||!ids)throw invalid();
  return ids;
}
