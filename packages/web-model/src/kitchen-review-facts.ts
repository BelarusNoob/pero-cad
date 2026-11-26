import type { KitchenOverview } from './kitchen-layout.js';
import { signedShowcaseLighting } from './kitchen-requirements.js';
import { matchesTallKitchenFrontStock, type kitchenTallFrontInventory, type KitchenTallFrontStock } from './kitchen-tall-front-stock.js';
import type { SourceNote } from './reference-context.js';
import type { Scene, WebSpec } from './spec.js';

type Check = {runId:string;scope:'row'|'placement';instruction:string};

export function isConfirmedTallStockReminder(check:Check, fronts:ReturnType<typeof kitchenTallFrontInventory>,
  expected?:KitchenTallFrontStock) {
  if (check.scope !== 'row' || !expected) return false;
  const text = check.instruction.normalize('NFKC').toLowerCase().replaceAll('ё','е');
  const substitution = /(?:перевести|заменить)[^.;]*?\s+на\s+([^.;]+)/u.exec(text);
  if (!substitution && /перевести|заменить/u.test(text)) return false;
  const requestedStock = substitution?.[1] ?? text;
  if (!/фасад|створк|двер/u.test(text) || !/пенал|высок\p{L}*\s+шкаф/u.test(text) ||
      !/двух?сторонн|с\s+(?:обеих|двух)\s+сторон/u.test(requestedStock) ||
      !/шпон/u.test(requestedStock) || !/дуб/u.test(requestedStock) ||
      /лдсп|фанер|экошпон|односторонн/u.test(requestedStock) ||
      !/сохран|остав|перевести|заменить|вернуть|использовать/u.test(text)) return false;
  if (/[;!?]|ширин|высот|глубин|толщин|числ|количеств|ритм|шов|зазор|располож|положени|смещ|перенос|разворот|сдвин|угол|ни[шщ]|техник|ручк|петел|проем|стекл|добав|убра|вырез|друг\p{L}*\s+(?:цвет|пород)|темнее|светлее|тониров|по\s+ral|артикул/u.test(text))
    return false;
  // Refuse a compound instruction or a different target stock.
  if (/\s(?:а\s+также|затем|и\s+(?:проверь|исправ|измен|перекрас|усиль|ослаб|выравн))\p{L}*/u.test(text) ||
      /\bfront-(?!oak-pale-19\b|oak-veneer-19\b|oak-veneered-mdf-19-sketch\b)[a-z\d-]+\b/u.test(text)) return false;
  const row = fronts.filter(front=>front.rowId===check.runId);
  return row.length > 0 && row.every(front=>matchesTallKitchenFrontStock(front,expected));
}

/** A reminder to retain confirmed stock only counts as a problem when the manufactured parts disagree. */
export function isConfirmedShowcaseReminder(check:Check,overview:KitchenOverview,spec:WebSpec,scene:Scene,
  userText:string,notes:readonly SourceNote[]) {
  if(check.scope!=='row'||!overview.plans.some(row=>row.id===check.runId&&row.kind==='upper'))return false;
  const text=check.instruction.normalize('NFKC').toLowerCase();
  if(!/стекл|алюмини|подсвет|кельвин|\bled\b/iu.test(text)||
     !/сохран\p{L}*|остав\p{L}*|не\s+меня\p{L}*/iu.test(text)||
     /ширин|высот|глубин|перепл[её]т|числ|количеств|ритм|шов|недоста|отсутств|не\s+установлен|изменить|заменить|перенест|смещен|добавить|убрать|расположени/iu.test(text))return false;
  const written=[userText,...notes.filter(note=>note.role==='specification').flatMap(note=>note.requirements)].join('\n');
  if(!/стекл\p{L}*\s+(?:цвета\s+)?[«"]?графит/iu.test(written)||!/алюмини\p{L}*\s+рам/iu.test(written))return false;
  const rowIds=new Set(spec.modules.filter(module=>module.kitchenRow?.id===check.runId).map(module=>module.id));
  const panes=scene.panels.filter(part=>part.role==='front'&&rowIds.has(part.moduleId));
  const stock=new Map(scene.materials.map(material=>[material.id,material]));
  if(!panes.length||panes.some(part=>{
    const material=stock.get(part.materialId),thick=part.frame?.thickness??Math.min(part.max[0]-part.min[0],part.max[2]-part.min[2]);
    if((material?.baseMaterialId??material?.id)!=='front-glass-graphite-6'||Math.abs(thick-6)>.08||!part.groupId)return true;
    const rails=scene.solids?.filter(solid=>solid.groupId===part.groupId&&
      (stock.get(solid.materialId)?.baseMaterialId??solid.materialId)==='metal-aluminum-graphite')??[];
    const hinge=scene.motions?.find(motion=>motion.kind==='door'&&motion.tracks.some(track=>track.type==='hinge'&&
      track.partIds.includes(part.id)&&rails.every(rail=>track.partIds.includes(rail.id))));
    return rails.length<4||!hinge;
  }))return false;
  const lighting=signedShowcaseLighting(userText,notes);
  if(lighting===undefined)return !/подсвет|кельвин|\bled\b/iu.test(text);
  return panes.every(pane=>scene.solids?.some(part=>part.role==='lighting'&&part.moduleId===pane.moduleId&&
    new RegExp(`\\b${lighting}\\s*K\\b`,'iu').test(part.name)));
}
