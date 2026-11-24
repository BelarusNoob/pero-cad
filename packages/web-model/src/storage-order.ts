import { materialOptions, type WebSpec } from './spec.js';
import { storageCompositionSchema } from './storage-composition.js';
import type { SourceNote } from './reference-context.js';

type Role = 'boardMaterial' | 'frontMaterial';
export type StorageOrder = Partial<Record<Role,string>> & {
  exteriorMatchesFront: boolean; pushDrawer: boolean; pushFlap: boolean; edgeMirrorPull:boolean; brand?:string;
};
const normalize = (s:string) => s.normalize('NFKC').toLowerCase().replaceAll('ё','е');
const decor = /(?<![a-zа-я\d])([uwhf]\d{3,5})\s+(st\s*\d{1,3})(?![a-zа-я\d])/giu;
const codes = (s:string) => [...normalize(s).matchAll(decor)].map(m => m[1] + m[2].replace(/\s/g,''));

export function storageOrder(brief: string, notes: readonly SourceNote[]): StorageOrder {
  const cards = notes.filter(note=>note.role==='specification');
  const evidence = [brief, ...(cards.length===1 ? [...cards[0].requirements,...cards[0].layout] : [])];
  const options=materialOptions().filter(m=>m.kind==='board' || m.kind==='front');
  const found: Record<Role,Set<string>>={boardMaterial:new Set(),frontMaterial:new Set()};
  const brands=new Set<string>();
  let exteriorMatchesFront=false, pushDrawer=false, pushFlap=false, edgeMirrorPull=false;
  for (const line of evidence.flatMap(s=>s.split(/[.;\n]/u))) {
    const s=normalize(line);
    if (/(?:боковин|боков\p{L}*\s+панел)/u.test(s) && /цокол/u.test(s) && /(?:в декоре|в цвет|из материала)\s+фасад/u.test(s))
      exteriorMatchesFront=true;
    const role: Role | undefined = /(?:^|\s)корпус\p{L}*\s*[:—–-]/u.test(s) ? 'boardMaterial' :
      /(?:^|\s)фасад\p{L}*\s*[:—–-]/u.test(s) ? 'frontMaterial' : undefined;
    if (role) codes(s).forEach(value=>found[role].add(value));
    if (/зеркальн\p{L}*\s+(?:двер|створк)\p{L}*\s+с\s+торцев\p{L}*\s+ручк/iu.test(s)) edgeMirrorPull=true;
    const brand=/(?:[Фф]урнитура|[Hh]ardware)\s*[:—–-]\s*([\p{Lu}][\p{L}\d-]*)(?:\s*$|\s*[,;(])/u.exec(line.trim());
    if (brand) brands.add(brand[1]);
    if (/откр\p{L}*\s+нажатием|push[- ]to[- ]open/iu.test(s)) {
      if (/ящик|ящич|drawer/u.test(s)) pushDrawer=true;
      if (/откидн|flap/u.test(s)) pushFlap=true;
    }
  }
  const order: StorageOrder = {exteriorMatchesFront,pushDrawer,pushFlap,edgeMirrorPull,...(brands.size===1&&{brand:[...brands][0]})};
  for (const role of ['boardMaterial','frontMaterial'] as const) {
    if (found[role].size!==1) continue;
    const required=[...found[role]][0];
    const matches=options.filter(m=>codes(m.name).includes(required));
    if (matches.length===1) order[role]=matches[0].id;
  }
  return order;
}

/** Use unambiguous printed material codes for the very parameters that manufacture the parts. */
export function applyStorageOrder(candidate: unknown, order: StorageOrder): unknown {
  if (!order.boardMaterial && !order.frontMaterial && !order.pushDrawer && !order.pushFlap && !order.edgeMirrorPull) return candidate;
  const parsed=storageCompositionSchema.safeParse(candidate);
  if (!parsed.success) return candidate;
  const value=parsed.data;
  const primary={...(order.boardMaterial&&{boardMaterial:order.boardMaterial}),...(order.frontMaterial&&{frontMaterial:order.frontMaterial}),
    ...(order.exteriorMatchesFront && order.frontMaterial && {exteriorMaterial:order.frontMaterial,plinthMaterial:order.frontMaterial})};
  value.finishes={...value.finishes,...primary};
  for (const block of value.blocks) {
    block.finishes={...block.finishes,...primary};
    const fronts=[...block.bays.flatMap(b=>[b.front,...b.zones.map(z=>z.front)]),block.topTier?.front];
    for (const front of fronts) {
      if (!front || front.kind==='open') continue;
      if (order.frontMaterial && front.kind!=='mirror' && !/glass|mirror/iu.test(front.materialId ?? '')) front.materialId=order.frontMaterial;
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
