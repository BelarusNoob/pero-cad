import { createHash, randomUUID } from 'node:crypto';
import { createCadImportConverter } from '../../apps/api/src/web/cad-import-process.js';
import type { Scene } from '../../packages/web-model/src/spec.js';
import {panelBounds} from '../kernel/dimensions.js';
import type { LiveArtifact } from '../../apps/frontend/src/live/types.js';

type Format='b3d'|'skp';

function limitations(scene:Scene) {
  const issues:string[]=[];
  const count=(label:string,total?:number)=>{
    if(total)issues.push(label+' — '+total+'.');
  };
  count('Крепёж без подтверждённой геометрии',scene.unresolvedB3dFasteners);
  count('Гнутые панели без подтверждённой толщины',scene.unresolvedB3dBendThickness);
  count('Тела без подтверждённой геометрии профиля',scene.unresolvedB3dSweepBodies);
  count('Профили, показанные только контурами',scene.unresolvedB3dSectionFill);
  const warnings=scene.importWarnings??[];
  count('Непрочитанные операции обработки',warnings.reduce((n,w)=>n+(w.code==='UNSUPPORTED_B3D_MACHINING'?w.count:0),0));
  count('Непрочитанные операции кромления',warnings.reduce((n,w)=>n+(w.code==='UNSUPPORTED_B3D_EDGE_TREATMENTS'?w.count:0),0));
  count('Приблизительно восстановленные движения',scene.estimatedMotionIds?.length);
  count('Возможные пересечения при открывании',scene.motionWarnings?.length);
  if(scene.sectionPlane || scene.groupSectionPlanes?.length)
    issues.push('Модель показана без сохранённых сечений.');
  if(scene.auxiliaryObjects?.length || scene.authoredDimensions?.length)
    issues.push('Разметка исходного чертежа не отображается.');
  return issues;
}

function preview(bytes:Buffer, format:Format, scene:Scene, glb:Buffer):LiveArtifact {
  const issues=limitations(scene);
  const materials=new Map(scene.materials.map(m=>[m.id,m]));
  const source=[...scene.panels,...scene.solids??[],...scene.previewParts??[]];
  const ids=new Set(source.map(p=>p.id));
  const counts=new Map<string,number>();
  for(const p of source)if('sourcePartId' in p && p.sourcePartId)
    counts.set(p.sourcePartId,(counts.get(p.sourcePartId)??0)+1);
  let estimated=false;
  const parts=source.map(p=>{
    const finish=materials.get(p.materialId);
    if(!finish || finish.appearanceEstimate)estimated=true;
    const origin='sourcePartId' in p ? p.sourcePartId : undefined;
    const sourceId=origin && counts.get(origin)===1 && !ids.has(origin) ? origin : p.id;
    return {id:p.id,sourceId,name:p.name,material:finish?.name??'Материал не определён',
      ...((!finish||finish.appearanceEstimate)&&{appearanceEstimate:true as const}),
      color:finish?.color??'#B4B1A9',materialId:p.materialId,min:p.min,max:p.max};
  });
  if(estimated)issues.push('Часть материалов показана приблизительно.');
  const inferred=new Set(scene.estimatedMotionIds);
  const motions=(scene.motions??[]).map(({id,label,kind,base,tracks})=>({
    id,label:inferred.has(id)?label+' (приблизительно)':label,kind,base:base??0,
    tracks:tracks.map(t=>t.type==='slide'
      ? {type:t.type,partIds:t.partIds,offset:t.offset}
      : {type:t.type,partIds:t.partIds,pivot:t.pivot,axis:t.axis,angleDegrees:t.angleDegrees}),
  }));
  // Все точки и направления в системе исходной сцены. Переход к осям экрана делает просмотрщик.
  const plates=format==='b3d'?panelBounds(scene):undefined;
  return {title:scene.name,sourceFormat:format,referenceView:scene.referenceView,bounds:scene.bounds,
    ...(plates&&{panelBounds:plates}),
    parts,motions,issues,glb:glb.toString('base64'),b3d:'',sha256:createHash('sha256').update(bytes).digest('hex')};
}

/** Конвертер получает только байты и имя без пути, работает отдельно от сервиса агента. */
export async function convertFile(bytes:Buffer,format:Format,name:string,skpConverter?:string,signal?:AbortSignal):Promise<LiveArtifact>{
  if(!Buffer.isBuffer(bytes)||!bytes.length || (format!=='b3d' && format!=='skp'))
    throw new Error('Выберите непустой файл B3D или SKP.');
  const sourceName=name.split(/[\\/]/u).at(-1)?.replace(/[\p{C}\p{Zl}\p{Zp}]/gu,' ').trim().slice(0,180) || 'Модель';
  const failure='Не удалось прочитать '+format.toUpperCase()+'. Проверьте содержимое файла и поддержку его версии.';
  let result;
  try {
    result=await createCadImportConverter(skpConverter,signal)({
      id:randomUUID(),leaseToken:randomUUID(),source:bytes,sourceFormat:format,sourceName,
    });
  }catch{throw new Error(failure);}
  if('error' in result)throw new Error(failure);
  const {scene,glb}=result;
  if(!scene.panels.length && !scene.solids?.length && !scene.previewParts?.length)
    throw new Error('В файле нет геометрии деталей для просмотра.');
  return preview(bytes,format,scene,glb);
}
