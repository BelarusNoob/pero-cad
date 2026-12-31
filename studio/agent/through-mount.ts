import {z} from 'zod';
import type {ThroughMount} from '../kernel/through-fit.js';
import type {HardwareCatalog} from '../library/hardware-catalog.js';
import type {HardwareTrial,MountItem} from './archive.js';
import type {Snapshot} from './workspace.js';

const mm=z.number().finite().positive();
const text=z.string().min(1).max(256).refine(s=>s.trim()===s&&!/[\p{C}\p{Zl}\p{Zp}]/u.test(s));
const fields={referenceMm:mm,thicknessMm:mm,diameterMm:mm};
const details=z.discriminatedUnion('status',[
  z.object({...fields,status:z.literal('unselected')}).strict(),
  z.object({...fields,status:z.literal('proposed'),variantId:text,name:text,lengthMm:mm,projectionMm:mm}).strict(),
]).refine(d=>Math.abs(d.thicknessMm-d.referenceMm)>=1e-6&&
  (d.status!=='proposed'||Math.abs(d.lengthMm-d.thicknessMm-d.projectionMm)<1e-6));

export function verifyThroughItem(item:MountItem,snapshot:Snapshot){
  if(item.through===undefined)return true;
  const value=details.safeParse(item.through);
  if(!value.success||item.pivot||item.bearing||!item.axes)return false;
  const row=snapshot.artifact.readback.parts.find(p=>p.id===item.panel);
  const t=value.data;
  if(!row||row.thickness===null||Math.abs(row.thickness-t.thicknessMm)>=1e-6)return false;
  const channels=item.catalogParts?.filter(p=>!!p.axes);
  if(!channels)return t.status==='unselected';
  if(channels.length!==1||channels[0].mesh||channels[0].axes!==1||channels[0].count!==item.axes)return false;
  return t.status==='unselected'||channels[0].name===t.name+' (предложен, проверить)';
}

// Варианты из других проверенных записей могут совпадать по расчётному
// выходу. Это ещё не доказательство конкретной резьбы или комплектации.
export function throughNotes(file:HardwareTrial,catalog?:HardwareCatalog){
  const through=file.hardware.items.flatMap(({key,panel,id,through:t})=>{
    if(!t)return [];
    const detail={key,panel,id,...t};
    const screw=catalog?.templates.find(c=>c.id===id)?.installation?.through?.screw;
    if(!screw)return [detail];
    const projection=screw.lengthMm-t.referenceMm;
    return [{...detail,referenceProjectionMm:projection,
      candidates:screw.variants.filter(v=>Math.abs(v.lengthMm-t.thicknessMm-projection)<1e-6)}];
  });
  return through.length?{through,throughNote:'Сквозные отверстия проверены по плите. Винт при смене толщины требует отдельной сверки. См. candidates и screwVariant.'}:{};
}

export function throughNeeds(t:ThroughMount){
  return t.status==='unselected'?
    {title:'Винт не выбран',note:'Сверьте длину, резьбу и головку с новой толщиной панели и поставкой.'}:
    {title:'Предложен '+t.name,note:'Сверьте головку, глубину резьбы и наличие по фактической поставке.'};
}
