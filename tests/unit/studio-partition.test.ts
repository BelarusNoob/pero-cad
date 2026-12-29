import { expect, it } from 'vitest';
import type { Origin } from '../../studio/library/origins.js';
import type { SketchLink } from '../../studio/library/sketches.js';
import { partition } from '../../studio/library/partition.js';

function origin(key:string,project=key,product=key,format:Origin['format']='b3d'):Origin {
  return {key,format,sources:[{project,product,priority:'production'}],
    rootPatterns:[key],rootGeometry:[key],nodes:[{card:key,patterns:[key],geometry:[key]}]};
}
function link(group:string,modelKeys:string[],hash=group):SketchLink {
  return {group,modelKeys,images:[{hash,ref:group}],ambiguous:false,relation:'sameRecordOnly'};
}

it('сначала отделяет целиком проект, копии, пары, составное вхождение изделия и повторные изображения',()=>{
  const copied=origin('copy');
  copied.rootGeometry=['related'];
  const mixed=origin('mixed');
  mixed.nodes.push({card:'sub',patterns:['copy'],geometry:['other']});
  const sketch=origin('drawing','unrelated','paired','skp');
  const data=[origin('sample','a','paired'),origin('related','a'),copied,mixed,sketch,origin('extra'),
    origin('photo'),origin('safe'),origin('backup','x','y','skb')];
  const images=[link('sketch',['drawing','extra']),link('two',['photo'],'sketch'),link('ok',['safe'])];
  const {allowed,sketches}=partition(data,images,['sample']);
  expect(allowed.map(o=>o.key)).toEqual(['safe']);
  expect(sketches).toEqual([images[2]]);
  expect(partition(data.reverse(),images.reverse(),['sample']).allowed).toEqual(allowed);
});

it('при сравнении не возвращает общий каталог, если подходящих примеров нет',()=>{
  const sources=[origin('sample'),origin('next','sample')];
  expect(partition(sources,[],['sample']).allowed).toHaveLength(0);
  expect(partition(sources,[],[]).allowed).toHaveLength(2);
  expect(()=>partition(sources,[],['missing'])).toThrow();
  expect(()=>partition(sources,[link('bad',['unknown'])],[])).toThrow();
  expect(()=>partition([...sources,sources[0]],[],[])).toThrow();
});

it('не считает общую петлю копией целого изделия, но отмечает её для удаления из выдачи узлов',()=>{
  const shared={card:'hinge',patterns:[],geometry:['fit']};
  const items=[origin('a'),origin('b')];
  for(const item of items)item.nodes.push(shared);
  const {allowed,excludedCards}=partition(items,[],['a']);
  expect(allowed.map(o=>o.key)).toEqual(['b']);
  expect(excludedCards.has('hinge')).toBe(true);
});

it('не позволяет резервной копии участвовать в поиске или содержать контрольное задание',()=>{
  const backup=origin('reserve','one','x','skb');
  expect(partition([backup],[],[]).allowed).toHaveLength(0);
  expect(()=>partition([backup],[],['reserve'])).toThrow();
});
