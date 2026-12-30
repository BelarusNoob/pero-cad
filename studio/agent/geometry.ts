import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {makeGlb} from '../../packages/web-model/src/glb.js';
import {reviewGeometry, type GeometryReview} from '../kernel/geometry-review.js';
import type {Snapshot} from './workspace.js';

// Для архива повторяем импорт нативного файла. При зеркальном представлении сетки
// одна и та же пара кривых поверхностей может округляться по-разному.
const previous=new Map<string,GeometryReview>();

export function geometryFor({geometryReview,b3d,hashes}:Snapshot['artifact']):GeometryReview{
  if(geometryReview)return geometryReview;
  const key=hashes.b3d;
  const known=previous.get(key);
  if(known)return structuredClone(known);
  const review=reviewFile(b3d);
  if(previous.size>=32)previous.delete(previous.keys().next().value!);
  previous.set(key,structuredClone(review));
  return review;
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
  const {findings,...scope}=geometryFor(artifact);
  return {...scope,total:findings.length,findings:findings.slice(0,6)};
}
