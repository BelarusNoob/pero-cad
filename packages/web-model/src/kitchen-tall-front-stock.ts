import { transformedAabb } from '@bazis/geometry';
import type { SourceNote } from './reference-context.js';
import { material, modelError, type Scene, type WebSpec } from './spec.js';

const doubleOakStock = 'front-oak-veneered-mdf-19-sketch';
export type KitchenTallFrontStock = typeof doubleOakStock;

export const tallFrontStockNote = 'Глухие фасады пеналов — МДФ с натуральным дубовым шпоном с обеих сторон. Оттенок и номинальную толщину согласовать.';

const facade = /(?<!\p{L})(?:фасад|створк|двер)\p{L}*/u;
const tallCabinet = /(?<!\p{L})(?:пенал\p{L}*|высок\p{L}*\s+(?:шкаф|колонн)\p{L}*)/u;
const glazedTier = /(?:верхн\p{L}*\s+(?:фасад|створк|двер)|остекл|стекл|витрин)/u;
const heading = /^(?:корпус|столешниц|подоконник|наполнени|остров|антресол|верхн\p{L}*\s+ярус)\p{L}*(?:\s|[:—–-]|$)/u;
const naturalOak = /натуральн\p{L}*/u;
const bothFaces = /двух?сторонн\p{L}*|с\s+(?:обеих|двух)\s+сторон/u;
const oak = /(?<!\p{L})дуб\p{L}*/u;
const veneer = /(?<!\p{L})шпон\p{L}*/u;
const mdf = /(?<!\p{L})(?:мдф|mdf)(?!\p{L})/u;
const alternate = /(?<!\p{L})(?:лдсп|дсп|фанер\p{L}*|массив\p{L}*|односторонн\p{L}*|шпонирован\p{L}*\s+только|экошпон\p{L}*|или|либо|например)(?!\p{L})/u;

function normalize(text:string) {
  return text.normalize('NFKC').toLowerCase().replaceAll('ё','е').trim();
}

function hasSpecifiedStock(text:string) {
  return !alternate.test(text) && !/[?]|(?<!\p{L})(?:не|без|если|возможно)\s+(?:натуральн|двух?сторонн|шпон|мдф)/u.test(text) &&
    naturalOak.test(text) && bothFaces.test(text) && oak.test(text) && veneer.test(text) && mdf.test(text);
}

export function signedTallKitchenFrontStock(userText:string, notes:readonly SourceNote[]):KitchenTallFrontStock|undefined {
  const documents = [userText, ...notes.filter(note=>note.role==='specification' && note.transcribed)
    .map(note=>note.requirements.join('\n'))];
  for (const document of documents) {
    const lines = normalize(document).split(/[\n;]+|(?<!\d)\.(?!\d)|,(?=\s*верхн\p{L}*\s+фасад)/u);
    let section:string[] = [];
    for (const line of lines) {
      if (facade.test(line) && tallCabinet.test(line) && !glazedTier.test(line)) {
        if (hasSpecifiedStock(section.join(' '))) return doubleOakStock;
        section = [line];
      } else if (facade.test(line) || heading.test(line)) {
        if (hasSpecifiedStock(section.join(' '))) return doubleOakStock;
        section = [];
      } else if (section.length) section.push(line);
    }
    if (hasSpecifiedStock(section.join(' '))) return doubleOakStock;
  }
}

export function kitchenTallFrontInventory(spec:WebSpec, scene:Scene) {
  const modules = new Map(spec.modules.filter(module=>module.kitchenRow?.kind==='tall')
    .map(module=>[module.id,module]));
  const stock = new Map(scene.materials.map(item=>[item.id,item]));
  const roles = new Set(['front','drawer-front','fixed-fascia']);
  return [...scene.panels,...(scene.solids??[])].flatMap(part=>{
    const module = modules.get(part.moduleId);
    const finish = stock.get(part.materialId);
    const stockId = finish?.baseMaterialId ?? part.materialId;
    if (!module?.kitchenRow || !roles.has(part.role??'') || stockId.startsWith('front-glass-')) return [];
    const depthAxis = module.yaw % 180 === 0 ? 2 : 0;
    const origin = [module.x,module.y,module.z] as const;
    const envelope = transformedAabb([0,0,0],[module.width,module.height,module.depth],module.yaw,[...origin]);
    const insideOwner = part.min.every((value,axis)=>value>=envelope.min[axis]-.101 &&
      part.max[axis]<=envelope.max[axis]+.101);
    return [{
      rowId:module.kitchenRow.id, moduleId:module.id, partId:part.id, name:part.name, role:part.role,
      materialId:part.materialId, stockId, stock:finish?.name, layers:finish?.panelLayers,
      shadeEstimated:finish?.appearanceEstimate, thicknessMm:part.max[depthAxis]-part.min[depthAxis],
      min:part.min, max:part.max, insideOwner,
    }];
  });
}

export function matchesTallKitchenFrontStock(front:ReturnType<typeof kitchenTallFrontInventory>[number],
  expected:KitchenTallFrontStock) {
  const stock = material(expected);
  return front.stockId===expected && front.layers?.core===stock.panelLayers?.core &&
    front.layers?.front===stock.panelLayers?.front && front.layers?.back===stock.panelLayers?.back &&
    front.insideOwner && Math.abs(front.thicknessMm-stock.thickness)<.101 && front.min.every((v,i)=>front.max[i]>v);
}

export function verifyTallKitchenFrontStock(spec:WebSpec, scene:Scene, expected?:KitchenTallFrontStock) {
  if (!expected) return;
  const fronts = kitchenTallFrontInventory(spec,scene);
  if (!fronts.length) throw modelError('MODEL_INVALID','В рядах пеналов отсутствуют глухие фасады из технической карточки.');
  const wrong = fronts.find(front=>!matchesTallKitchenFrontStock(front,expected));
  if (wrong) throw Object.assign(modelError('MODEL_INVALID',
    `«${wrong.name}» — в CAD требуется основа из МДФ и натуральный дубовый шпон с обеих сторон.`), {runId:wrong.rowId});
}
