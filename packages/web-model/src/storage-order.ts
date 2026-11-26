import { materialOptions, type WebSpec } from './spec.js';
import { declaredCatalogStock, descriptiveSheetPreview, printedSheetStock, sheetMaterialClauses } from './fast-stock.js';
import { storageCompositionSchema } from './storage-composition.js';
import type { SourceNote } from './reference-context.js';

type Role = 'boardMaterial' | 'frontMaterial';
export type StorageOrder = Partial<Record<Role | 'backMaterial',string>> & {
  facadeAlternatives?: string[];
  exteriorMatchesFront: boolean; pushDrawer: boolean; pushFlap: boolean; edgeMirrorPull:boolean; brand?:string;
  lowerOutsideHeights:{owner:string;mm:number}[];
};
const normalize = (s:string) => s.normalize('NFKC').toLowerCase().replaceAll('ё','е');
const decor = /(?<![a-zа-я\d])([uwhf]\d{3,5})\s+(st\s*\d{1,3})(?![a-zа-я\d])/giu;
const codes = (s:string) => [...normalize(s).matchAll(decor)].map(m => m[1] + m[2].replace(/\s/g,''));
const facadePosition = /(?<!\p{L})(?:лев(?:ый|ая|ые|ых|ой|ую|ого)|прав(?:ый|ая|ые|ых|ой|ую|ого)|верхн\p{L}*|нижн\p{L}*|слева|справа|сверху|снизу)(?!\p{L})/iu;

export function printedMaterial(description: string, kinds: readonly string[], descriptive = false) {
  const catalogue = declaredCatalogStock(description, kinds);
  if(catalogue)return catalogue;
  const sku=codes(description);
  if(sku.length===1){
    const matches=materialOptions().filter(item=>kinds.includes(item.kind)&&codes(item.name).includes(sku[0]));
    if(matches.length===1)return matches[0].id;
  }
  return printedSheetStock(description,kinds) ?? (descriptive&&!sku.length?descriptiveSheetPreview(description,kinds):undefined);
}

export function storageOrder(brief: string, notes: readonly SourceNote[]): StorageOrder {
  const cards = notes.filter(note=>note.role==='specification');
  const evidence = [brief, ...(cards.length===1 ? [...cards[0].requirements,...cards[0].layout] : [])];
  const options=materialOptions().filter(m=>m.kind==='board' || m.kind==='front');
  const found: Record<Role,Set<string>>={boardMaterial:new Set(),frontMaterial:new Set()};
  const printed = {boardMaterial:new Set<string>(), frontMaterial:new Set<string>(), backMaterial:new Set<string>()};
  const declaredAlternatives = new Map<string, Set<string>>();
  const materialNotes = notes.filter(note => note.role === 'specification' ||
    (note.role === 'detail' && note.transcribed && !note.needsOriginal));
  for (const line of [brief,...materialNotes.flatMap(card=>card.requirements)].flatMap(text=>text.split(/[;\n]|\.(?!\d)/u))) {
    const row=/(?:^|\s)(корпус|фасад(?:ы)?|спинка|задняя стенка)(?:\s*[:—–-]\s*|\s+)(.+)$/iu.exec(line);
    if (!row) continue;
    const role = /корпус/iu.test(row[1]) ? 'boardMaterial' : /фасад/iu.test(row[1]) ? 'frontMaterial' : 'backMaterial';
    const subject=line.slice(0,row.index)+row[2].split(/\s*[:—–]|\s+из\s+/u)[0].split(/(?:ЛДСП|МДФ|ХДФ|MDF|HDF)/iu)[0];
    if (role==='frontMaterial'&&facadePosition.test(subject)) continue;
    if (!/(?:ЛДСП|МДФ|ХДФ|MDF|HDF|EGGER)/iu.test(row[2])) continue;
    const kinds = role === 'boardMaterial' ? ['board'] : role === 'backMaterial' ? ['back'] : ['front','board'];
    const clauses = sheetMaterialClauses(row[2]);
    const choices = role==='frontMaterial'&&clauses.length>1 ? clauses.map(clause=>printedMaterial(clause,kinds,true)) : [];
    const separateChoices = choices.length>1&&choices.every((choice):choice is string=>!!choice) ? choices : [];
    const id = separateChoices[0] ?? printedMaterial(row[2], kinds, role==='boardMaterial');
    if (id && role==='frontMaterial') {
      const alternatives = declaredAlternatives.get(id) ?? new Set<string>();
      for (const choice of choices) if(choice&&choice!==id)alternatives.add(choice);
      if (alternatives.size) declaredAlternatives.set(id, alternatives);
    }
    printed[role].add(id ?? 'unknown');
  }
  const brands=new Set<string>();
  let exteriorMatchesFront=false, pushDrawer=false, pushFlap=false, edgeMirrorPull=false;
  for (const line of evidence.flatMap(s=>s.split(/[.;\n]/u))) {
    const s=normalize(line);
    if (/(?:боковин|боков\p{L}*\s+панел)/u.test(s) && /цокол/u.test(s) && /(?:в декоре|в цвет|из материала)\s+фасад/u.test(s))
      exteriorMatchesFront=true;
    const role: Role | undefined = /(?:^|\s)корпус\p{L}*\s*[:—–-]/u.test(s) ? 'boardMaterial' :
      /(?:^|\s)фасад\p{L}*\s*[:—–-]/u.test(s) ? 'frontMaterial' : undefined;
    if (role&&(role!=='frontMaterial'||!facadePosition.test(s.split(/[:—–]/u)[0]))) codes(s).forEach(value=>found[role].add(value));
    if (/зеркальн\p{L}*\s+(?:двер|створк)\p{L}*\s+с\s+торцев\p{L}*\s+ручк/iu.test(s)) edgeMirrorPull=true;
    const brand=/(?:[Фф]урнитура|[Hh]ardware)\s*[:—–-]\s*([\p{Lu}][\p{L}\d-]*)(?:\s*$|\s*[,;(])/u.exec(line.trim());
    if (brand) brands.add(brand[1]);
    if (/откр\p{L}*\s+нажатием|push[- ]to[- ]open/iu.test(s)) {
      if (/ящик|ящич|drawer/u.test(s)) pushDrawer=true;
      if (/откидн|flap/u.test(s)) pushFlap=true;
    }
  }
  const lowerOutsideHeights=notes.filter(n=>n.role==='layout' || n.role==='mixed').flatMap(n=>n.measured.flatMap(({label,mm})=>{
    const [owner,measurement]=normalize(label).split(/:\s*/u);
    if (!measurement || !/нижн\p{L}*\s+(?:короб|отсек|секци)/u.test(measurement) || !/наружн|до верхн\p{L}*\s+плоскости/u.test(measurement) ||
        /ширин|глубин|от пола|от оси/u.test(measurement)) return [];
    return [{owner:owner.trim(),mm}];
  }));
  const order: StorageOrder = {exteriorMatchesFront,pushDrawer,pushFlap,edgeMirrorPull,lowerOutsideHeights,...(brands.size===1&&{brand:[...brands][0]})};
  for (const role of ['boardMaterial','frontMaterial'] as const) {
    if (found[role].size!==1) continue;
    const required=[...found[role]][0];
    const matches=options.filter(m=>codes(m.name).includes(required));
    if (matches.length===1) order[role]=matches[0].id;
  }
  for (const role of ['boardMaterial','frontMaterial','backMaterial'] as const) {
    const candidates=printed[role];
    if (candidates.size===1 && !candidates.has('unknown')) order[role]=[...candidates][0];
    if (candidates.size>1) delete order[role];
  }
  const alternatives = order.frontMaterial && declaredAlternatives.get(order.frontMaterial);
  if (alternatives) order.facadeAlternatives = [...alternatives];
  return order;
}

/** Use unambiguous printed material codes for the very parameters that manufacture the parts. */
export function applyStorageOrder(candidate: unknown, order: StorageOrder): unknown {
  if (!order.boardMaterial && !order.frontMaterial && !order.backMaterial && !order.pushDrawer && !order.pushFlap && !order.edgeMirrorPull &&
      !order.lowerOutsideHeights.length) return candidate;
  const parsed=storageCompositionSchema.safeParse(candidate);
  if (!parsed.success) return candidate;
  const value=parsed.data;
  const primary={...(order.boardMaterial&&{boardMaterial:order.boardMaterial}),...(order.frontMaterial&&{frontMaterial:order.frontMaterial}),
    ...(order.backMaterial&&{backMaterial:order.backMaterial}),
    ...(order.exteriorMatchesFront && order.frontMaterial && {exteriorMaterial:order.frontMaterial,plinthMaterial:order.frontMaterial})};
  value.finishes={...value.finishes,...primary};
  // A signed outside height of a lower box ends at the top face of its cap.
  // The nominal height stays fixed; only the datum of the already specified divider changes.
  for (const height of order.lowerOutsideHeights) {
    const owners=value.blocks.filter(b=>normalize(b.name).includes(height.owner));
    if (owners.length!==1) continue;
    const bays=owners[0].bays.filter(b=>b.zones.length>1 && Math.abs(b.zones[0].height-height.mm)<.05);
    if (bays.length===1) bays[0].zones[0].upperDatum='top';
  }
  for (const block of value.blocks) {
    block.finishes={...block.finishes,...primary};
    const fronts=[...block.bays.flatMap(b=>[b.front,...b.zones.map(z=>z.front)]),block.topTier?.front];
    for (const front of fronts) {
      if (!front || front.kind==='open') continue;
      if (order.frontMaterial && front.kind!=='mirror' && !/glass|mirror/iu.test(front.materialId ?? '') &&
          !order.facadeAlternatives?.includes(front.materialId ?? '')) front.materialId=order.frontMaterial;
      if ((front.kind==='drawers' && order.pushDrawer) || (front.kind==='flap' && order.pushFlap)) delete front.pull;
      if (front.kind==='mirror' && order.edgeMirrorPull) {
        if (!front.pull) throw Error('По технической карточке у зеркальных дверей должны быть торцевые ручки. Задай ручки в front.pull по целевому виду.');
        front.pull.kind='edge';
      }
    }
  }
  return value;
}

/** Preserve a stated mechanism and manufacturer as native moving-group properties, including when no article was supplied. */
export function recordStorageHardware(spec: WebSpec, order: StorageOrder): WebSpec {
  if (!order.brand && !order.pushDrawer && !order.pushFlap) return spec;
  const motions=new Map((spec.motions ?? []).map(m=>[m.id,m]));
  const groups=spec.groups?.map(group=>{
    const motion=motions.get(group.id);
    if (!motion) return group;
    const push=motion.kind==='drawer' ? order.pushDrawer :
      order.pushFlap && motion.tracks.some(t=>t.type==='hinge' && Math.abs(t.axis[1])<.001);
    if (!push && !order.brand) return group;
    return {...group,properties:{...group.properties,...(push&&{PERO_OPENING_METHOD:'Открывание нажатием'}),
      ...(order.brand&&{PERO_HARDWARE_BRAND:order.brand})}};
  });
  return {...spec,groups};
}
