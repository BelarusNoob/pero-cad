import type { Origin } from './origins.js';
import type { SketchLink } from './sketches.js';

type Node=Origin['nodes'][number];
const identifiers=(n:Node)=>['card:'+n.card,...n.patterns.map(p=>'pattern:'+p),...n.geometry.map(h=>'geometry:'+h)];
const roots=(o:Origin)=>[...o.rootPatterns.map(p=>'pattern:'+p),...o.rootGeometry.map(h=>'geometry:'+h)];

/** Деление выполняется до построения индексов. Общий механизм не делает два изделия целиком одинаковыми. */
export function partition(origins:Origin[],links:SketchLink[],reserved:readonly string[]) {
  const sources=new Map(origins.map(o=>[o.key,o]));
  if(sources.size!==origins.length)throw new Error('В источниках повторился ключ модели.');
  const blocked=new Set(reserved);
  if(reserved.some(k=>!sources.has(k)||sources.get(k)!.format==='skb'))
    throw new Error('Контрольный файл не подтверждён.');
  if(links.some(link=>link.modelKeys.some(k=>!sources.has(k))))
    throw new Error('Эскиз связан с неизвестной моделью.');

  const images=new Set<string>();
  const projects=new Set<string>();
  const products=new Set<string>();
  const fingerprints=new Set<string>();
  const groups=new Set<string>();
  // На небольшом закрытом наборе проходим все связи до неподвижной точки.
  // Например, файл может быть одновременно частью двух заказов.
  let previous=-1;
  while(previous!==blocked.size+groups.size+images.size){
    previous=blocked.size+groups.size+images.size;
    for(const key of blocked){
      const o=sources.get(key)!;
      for(const src of o.sources) {projects.add(src.project);products.add(src.product);}
      for(const value of roots(o))fingerprints.add(value);
    }
    for(const o of origins){
      if(o.sources.some(s=>projects.has(s.project)||products.has(s.product)) ||
         roots(o).some(t=>fingerprints.has(t)) ||
         o.nodes.some(n=>identifiers(n).some(t=>fingerprints.has(t)))) blocked.add(o.key);
    }
    for(const link of links){
      if(groups.has(link.group)||link.modelKeys.some(k=>blocked.has(k))||link.images.some(i=>images.has(i.hash))){
        groups.add(link.group);
        for(const img of link.images)images.add(img.hash);
        for(const key of link.modelKeys)blocked.add(key);
      }
    }
  }

  const allowed=origins.filter(o=>!blocked.has(o.key)&&o.format!=='skb').sort((a,b)=>a.key.localeCompare(b.key));
  const usable=new Set(allowed.map(o=>o.key));
  const sketches=links.filter(link=>link.modelKeys.length && link.modelKeys.every(k=>usable.has(k)) &&
    !groups.has(link.group) && !link.images.some(i=>images.has(i.hash)));
  // Повторяющиеся узлы доступны только как часть другого изделия, без отдельной карточки для переноса.
  const forbidden=new Set<string>();
  for(const key of blocked)for(const n of sources.get(key)!.nodes)
    for(const value of identifiers(n))forbidden.add(value);
  const excludedCards=new Set<string>();
  for(const o of allowed)for(const n of o.nodes)
    if(identifiers(n).some(value=>forbidden.has(value)))excludedCards.add(n.card);

  return {allowed,sketches,blocked,excludedCards};
}
