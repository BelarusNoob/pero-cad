import {z} from 'zod';
import type {BearingReading} from '../kernel/bearing-placement.js';
import type {HardwareTrial} from './archive.js';

export const bearingEdges=['left','right','front','back'] as const;
const mm=z.number().finite();
const text=z.string().min(1);
export const bearingSite=z.object({panel:text,edge:z.enum(bearingEdges),offsetMm:mm.positive()}).strict();
const offsets=z.object({front:mm.optional(),back:mm.optional(),left:mm.optional(),right:mm.optional()}).strict();
const reading=z.object({key:text,panel:text,host:text,side:z.enum(bearingEdges),positionMm:mm,
  fromEdgesMm:offsets,supportYmm:mm,bottomYmm:mm,gapMm:mm,overlapMm:mm.nonnegative(),
  shoulderClearanceMm:mm.nullable(),seated:z.boolean(),notes:z.array(text)}).strict()
  .refine(r=>{
    const along=r.side==='left'||r.side==='right';
    return r.panel!==r.host&&Math.abs(r.bottomYmm-r.supportYmm-r.gapMm)<.000003&&
      (along?r.fromEdgesMm.front!==undefined&&r.fromEdgesMm.back!==undefined&&
        r.fromEdgesMm.left===undefined&&r.fromEdgesMm.right===undefined:
        r.fromEdgesMm.left!==undefined&&r.fromEdgesMm.right!==undefined&&
        r.fromEdgesMm.front===undefined&&r.fromEdgesMm.back===undefined)&&
      (!r.seated||Math.abs(r.gapMm)<=1e-6&&r.overlapMm>0&&r.shoulderClearanceMm!==null&&r.shoulderClearanceMm>=-1e-6);
  });
export const bearingMeasurements=z.object({rows:z.array(reading),notes:z.array(text)}).strict();
export type BearingReport={rows:(BearingReading&{key:string})[];notes:string[]};

// Привязка остаётся неизменной при пересчёте. Измерения относятся к
// каждому конкретному файлу и не переносятся на новый габарит как есть.
export function validBearings(file:HardwareTrial){
  const subjects=file.hardware.items.filter(item=>item.bearing!==undefined);
  if(!subjects.length)return file.bearings===undefined;
  const parsed=bearingMeasurements.safeParse(file.bearings);
  if(!parsed.success||parsed.data.rows.length!==subjects.length)return false;
  return parsed.data.rows.every((row,index)=>{
    const part=subjects[index],site=bearingSite.safeParse(part.bearing);
    return site.success&&!part.pivot&&row.key===part.key&&row.host===part.panel&&row.panel===site.data.panel&&
      row.seated&&Object.hasOwn(row.fromEdgesMm,site.data.edge)&&
      Math.abs(row.fromEdgesMm[site.data.edge]!-site.data.offsetMm)<2e-6;
  });
}

export function bearingReport(rows:BearingReport['rows'],extra:string[]=[]):BearingReport{
  const notes=[...extra];
  const lines=new Map<string,BearingReport['rows']>();
  for(const row of rows){
    const peers=lines.get(row.panel)??[];
    peers.push(row);lines.set(row.panel,peers);
  }
  for(const peers of lines.values()){
    for(const [a,b,name] of [['left','right','от переднего края'],['front','back','от левого края']] as const){
      const edge=a==='left'?'front':'left';
      const values=(side:string)=>peers.filter(p=>p.side===side).map(p=>p.fromEdgesMm[edge]!).sort((x,y)=>x-y);
      const left=values(a),right=values(b);
      if(!left.length&&!right.length)continue;
      if(left.length!==right.length){
        notes.push('На противоположных сторонах разное число опор. Уточните схему.');
        continue;
      }
      const offsets=left.map((n,i)=>Math.abs(n-right[i])).filter(n=>n>1e-6);
      if(offsets.length)notes.push('Отступы '+name+' на противоположных сторонах отличаются до '+
        String(Number(Math.max(...offsets).toFixed(6))).replace('.',',')+' мм. Сверьте расположение опор.');
    }
  }
  if(rows.length)notes.push('Измерено геометрическое опирание. Нагрузка, допуски и устойчивость отдельно не проверены.');
  return {rows,notes:[...new Set(notes)]};
}

export function bearingNotes(file?:HardwareTrial){
  return file?.bearings?{bearings:file.bearings}:{};
}
