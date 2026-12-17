import {z} from 'zod';
import {axes} from './contours.js';
import {modelError,webSpecSchema,type FreePanel,type Plane} from './spec.js';
import {mm,resolveProduct} from './product-parameters.js';
import {compileScene} from './scene.js';
import {checkProduct} from './product-checks.js';
import type {ConstructionCard,LibraryBox} from './construction-search.js';
import type {ProductSession} from './product-design.js';

const span=z.number().finite().positive();
export const reuseRequest=z.object({card:z.string().regex(/^[a-f0-9]{20}$/),width:span,height:span,depth:span}).strict();
const roles:Record<string,FreePanel['role']>={'Боковина':'side','Фасад':'front','Полка':'shelf','Задняя стенка':'back',
  'Перегородка':'partition','Столешница':'countertop'};
const stock:Record<string,string>={'ЛДСП 18':'board-oak-pale-18','ЛДСП 16':'board-oak','ЛДСП 15':'board-plain-white-15','ХДФ 3':'back-hdf'};
const reject=(message:string):never=>{throw modelError('MODEL_INVALID',message);};
function normal(b:LibraryBox) {
  const match=b.max.flatMap((hi,i)=>mm(hi-b.min[i])===b.thickness?[i]:[]);
  if(match.length!==1)reject('Не определена плоскость панели.');
  return match[0];
}

// Каждая координата стыка общая для обеих деталей. Толщины сохраняются, свободные участки меняются пропорционально.
function coordinates(boxes:LibraryBox[],axis:number,source:number,target:number) {
  const points=[...new Set(boxes.flatMap(b=>[b.min[axis],b.max[axis]]))].sort((a,b)=>a-b);
  if(points[0]!==0||points.at(-1)!==source||!Number.isFinite(target))reject('Неполная размерная цепь.');
  const fixed=boxes.filter(b=>normal(b)===axis);
  const lengths=points.slice(1).map((v,i)=>({length:v-points[i],fixed:fixed.some(b=>b.min[axis]<=points[i]&&b.max[axis]>=v)}));
  const kept=mm(lengths.reduce((sum,p)=>sum+(p.fixed?p.length:0),0));
  if(target<kept || (target===kept)!==(source===kept))reject('Не хватает места для деталей сохранённой толщины.');
  const factor=source===kept?1:(target-kept)/(source-kept);
  let position=0,last=0;
  const map=new Map([[0,0]]);
  for(const [i,p] of lengths.entries()){
    position+=p.length*(p.fixed?1:factor);
    if(mm(position)<=last)reject('Проём исчезает при пересчёте размеров.');
    last=mm(position);
    map.set(points[i+1],last);
  }
  return (value:number)=>map.get(value)??reject('Неизвестная точка стыка.');
}

function joints(boxes:LibraryBox[]){
  const links=boxes.map(()=>new Set<number>());
  for(const [i,a] of boxes.entries()) for(let j=0;j<i;j++){
    const b=boxes[j];
    const d=a.max.map((v,k)=>mm(Math.min(v,b.max[k])-Math.max(a.min[k],b.min[k]))).sort((a,b)=>a-b);
    if(d[0]>0)reject('Панели узла пересекаются.');
    if(d[0]===0&&d[1]>0){links[i].add(j);links[j].add(i);}
  }
  const seen=new Set([0]);
  for(const i of seen)for(const j of links[i])seen.add(j);
  if(seen.size!==boxes.length)reject('Не подтверждены все стыки панелей.');
  return links.map(x=>[...x].join(',')).join('|');
}

export function panelLayout(card:ConstructionCard,dimensions:Pick<ConstructionCard,'width'|'height'|'depth'>) {
  const {boxes}=card;
  if(!card.completed||!card.materialized||card.kind!=='b3d'||card.scope!=='assembly'||boxes.length<3||boxes.length>200||
    boxes.some(p=>!p.rectangular||p.cuts||!stock[p.stock+' '+p.thickness]||p.max.some((x,i)=>x<=p.min[i])))
    reject('Доступно для сравнения. Для переноса нужны проверяемые прямые панели, стыки и материалы.');
  const mapped=[dimensions.width,dimensions.height,dimensions.depth].map((s,i)=>
    coordinates(boxes,i,[card.width,card.height,card.depth][i],mm(s)));
  const move=(point:number[])=>point.map((v,i)=>mapped[i](v));
  const resized=boxes.map(b=>({...b,min:move(b.min),max:move(b.max)}));
  if(joints(boxes)!==joints(resized))reject('Изменились стыки панелей.');
  for(const [i,p] of boxes.entries())if(normal(p)!==normal(resized[i]))reject('Изменилась толщина.');
  return resized;
}

export function reuseConstruction(previous:ProductSession,card:ConstructionCard,dimensions:Pick<ConstructionCard,'width'|'height'|'depth'>) {
  const boxes=panelLayout(card,dimensions);
  const original=previous.spec;
  const group='unit-'+card.id+'-'+(previous.sources?.length??0);
  const offset=original?Math.ceil(compileScene(original).bounds.max[0]*10)/10:0;
  const panels=boxes.map((b,i)=>{
    const plane:Plane=(['yz','xz','xy'] as const)[normal(b)];
    const [u,v]=axes[plane];
    return {id:group+'-'+i,name:b.role+' '+(i+1),groupId:group,materialId:stock[b.stock+' '+b.thickness],
      role:roles[b.role]??'loose',plane,thickness:b.thickness,uSize:mm(b.max[u]-b.min[u]),vSize:mm(b.max[v]-b.min[v]),
      x:mm(b.min[0]+offset),y:b.min[1],z:b.min[2]};
  });
  const spec=webSpecSchema.parse({version:1,name:card.family,...original,
    groups:[...original?.groups??[],{id:group,name:card.family}],panels:[...original?.panels??[],...panels]});
  const kept=Object.fromEntries(Object.entries(previous.parameters??{}).filter(([key])=>!key.startsWith('overall.')));
  const {scene,...resolved}=resolveProduct({spec,rules:previous.rules??[],previous:kept,instruction:''});
  const size=[dimensions.width,dimensions.height,dimensions.depth].map(mm);
  const request='Применить раскладку '+card.family+' '+size.join(' × ')+' мм';
  const reply=card.family+' · '+panels.length+' панелей. Пересчитаны пролёты, сохранены толщина и стыки.';
  const warning='Перенесена геометрия корпуса. Декор подобран по толщине. Кромки, присадка, открывание и фурнитура требуют проверки.';
  const checks=checkProduct(spec,scene);
  if(checks.blocking.length)reject(checks.blocking.join(' '));
  const product:ProductSession={...resolved,checks,turns:[...previous.turns,{request,reply:reply+' '+warning}],
    sources:[...previous.sources??[],{card:card.id,source:card.source,pattern:card.pattern,group,size}]};
  return {product,scene,summary:[reply,'Источник B3D · '+card.source,warning]};
}
