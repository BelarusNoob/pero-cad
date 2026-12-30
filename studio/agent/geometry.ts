import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {makeGlb} from '../../packages/web-model/src/glb.js';
import {reviewGeometry, type GeometryReview} from '../kernel/geometry-review.js';
import type {Snapshot} from './workspace.js';

// Для архива повторяем импорт нативного файла. При зеркальном представлении сетки
// одна и та же пара кривых поверхностей может округляться по-разному.
const previous=new Map<string,GeometryReview>();

export function geometryFor({geometryReview,b3d,hashes}:Snapshot['artifact']):GeometryReview{
  if(geometryReview?.contacts && geometryReview.motion)return geometryReview;
  const key=hashes.b3d;
  let review=previous.get(key);
  if(!review){
    review=reviewFile(b3d);
    if(review.coverage!=='unavailable'){
      if(previous.size>=32)previous.delete(previous.keys().next().value!);
      previous.set(key,review);
    }
  }
  return structuredClone(geometryReview?{...geometryReview,contacts:geometryReview.contacts??review.contacts,
    motion:geometryReview.motion??review.motion}:review);
}

export function reviewFile(b3d:Buffer):GeometryReview{
  try{
    const {scene,nativeMeshes}=importB3dWithNativeMeshes(b3d,'Проверка редакции');
    return reviewGeometry(scene,makeGlb(scene,undefined,nativeMeshes));
  }catch{
    return {coverage:'unavailable',examined:0,notes:['Не удалось прочитать геометрию архивной редакции.'],findings:[]};
  }
}

export function reviewSummary(artifact:Snapshot['artifact']){
  const {findings,contacts,motion,...scope}=geometryFor(artifact);
  return {...scope,total:findings.length,findings:findings.slice(0,6),
    motion:motion&&{coverage:motion.coverage,examined:motion.examined,total:motion.findings.length,
      findings:motion.findings.slice(0,6),notes:motion.notes},
    contacts:contacts&&{coverage:contacts.coverage,total:contacts.pairs.length,
      unconnectedCount:contacts.unconnected.length,unconnected:contacts.unconnected.slice(0,12),
      islandCount:contacts.islands?.length??0,notes:contacts.notes}};
}
