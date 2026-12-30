import {checkProductionOverlaps} from '../../packages/web-model/src/production-overlap.js';
import {measureContacts,type ContactReport} from './contacts.js';
import {reviewMotion,type MotionReview} from './motion-review.js';
import type {Scene} from '../../packages/web-model/src/spec.js';

export type GeometryReview={
  coverage:'checked'|'partial'|'unavailable';
  examined:number;
  notes:string[];
  findings:{kind:'overlap'|'duplicate';partIds:[string,string];volumeMm3:number}[];
  contacts?:ContactReport;
  motion?:MotionReview;
};

/** Проверяем прочитанный файл. Номера объектов БАЗИСа действуют только внутри одной выгрузки. */
export function reviewGeometry(scene:Scene,glb:Buffer):GeometryReview{
  const report=volumes(scene,glb);
  try{
    report.contacts=measureContacts(scene,glb);
  }catch{
    report.contacts={coverage:'unavailable',examined:0,pairs:[],unconnected:[],
      notes:['Не удалось измерить примыкания по сетке B3D.']};
  }
  try{
    report.motion=reviewMotion(scene,glb);
  }catch{
    report.motion={coverage:'unavailable',examined:0,motions:[],findings:[],
      notes:['Не удалось проверить траектории в B3D.']};
  }
  return report;
}

function volumes(scene:Scene,glb:Buffer):GeometryReview{
  try{
    const result=checkProductionOverlaps(scene,glb);
    const notes=new Set(result.checks.flatMap(check=>check.note?[check.note]:[]));
    // Проверки совпадения и пересечения используют один проход по парам.
    const examined=Math.max(0,...result.checks.map(check=>check.examined));
    const parts=[...scene.panels,...scene.solids??[]];
    const byId=new Map(parts.map(p=>[p.id,p]));
    const seen=new Set<string>(),ambiguous=new Set<string>();
    for(const {sourcePartId:id} of parts){
      if(!id?.trim() || seen.has(id)){
        if(id)ambiguous.add(id);
        notes.add('Не все детали однозначно связаны с программой построения.');
      }else seen.add(id);
    }
    const findings:GeometryReview['findings']=[];
    for(const {kind,partIds,volumeMm3} of result.findings){
      const a=byId.get(partIds[0]),b=byId.get(partIds[1]);
      if((kind!=='overlap' && kind!=='duplicate') || !volumeMm3 || !a?.sourcePartId || !b?.sourcePartId ||
         ambiguous.has(a.sourcePartId) || ambiguous.has(b.sourcePartId))continue;
      // На стыке больших плит округление вершин GLB до Float32 может создать тонкий слой.
      // Учитываем только подтверждённое наложение габаритов из B3D по всем трём осям.
      if(a.min.some((low,i)=>Math.min(a.max[i],b.max[i])-Math.max(low,b.min[i])<=1e-6))continue;
      findings.push({kind,partIds:[a.sourcePartId,b.sourcePartId],volumeMm3});
    }
    const coverage=result.checks.every(check=>check.coverage==='unavailable')?'unavailable':
      notes.size || result.checks.some(check=>check.coverage!=='checked')?'partial':'checked';
    return {coverage,examined,notes:[...notes],findings};
  }catch{
    return {coverage:'unavailable',examined:0,notes:['Не удалось проверить объёмы деталей B3D.'],findings:[]};
  }
}
