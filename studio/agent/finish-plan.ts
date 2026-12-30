import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {Snapshot} from './workspace.js';
import type {KernelScene} from '../kernel/runtime/result.js';
import {resolveDecor,type DecorChoice} from '../library/finishes.js';

type FinishPaint={name:string;color:string};
export type FinishChange={
  panel:string;decor?:DecorChoice;color?:string;name?:string;
  grain?:'u'|'v'|'none';edge?:FinishPaint;reset?:boolean;
};
type Panel=KernelScene['panels'][number];
type Material=KernelScene['materials'][number];
type Surface=Omit<Material,'id'>;
type Assignment={panel:string;surface?:Surface;grain?:FinishChange['grain'];edge?:FinishPaint};
export type FinishPlan={version:1;assignments:Assignment[]};
export class FinishPlanError extends Error {}

const label=z.string().regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u).refine(v=>!!v.trim());
const color=z.string().regex(/^#[0-9a-f]{6}$/iu);
const paint=z.object({name:label,color}).strict();
const grain=z.enum(['u','v','none']);
const scale=z.number().finite().min(.001).max(1_000_000);
const decor=z.object({id:z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u),
  rotationDeg:z.number().finite(),scaleMm:scale,scaleMmY:scale}).strict();
const change=z.object({
  panel:label,grain:grain.optional(),edge:paint.optional(),reset:z.boolean().optional(),
  decor:decor.partial({rotationDeg:true,scaleMm:true,scaleMmY:true}).optional(),
  color:color.optional(),name:label.optional(),
}).strict();
const stored=z.object({version:z.literal(1),assignments:z.array(z.object({
  panel:label,grain:grain.optional(),edge:paint.optional(),surface:paint.extend({decor:decor.optional()}).strict().optional(),
}).strict()).min(1)}).strict();

function populated(a:Assignment){
  return !!(a.surface||a.edge||a.grain);
}

function entries(plan:FinishPlan|undefined){
  if(plan===undefined)return [];
  const checked=stored.safeParse(plan);
  if(!checked.success||checked.data.assignments.some(a=>!populated(a))||
    new Set(checked.data.assignments.map(a=>a.panel)).size!==checked.data.assignments.length)
    throw new FinishPlanError('Не удалось проверить сохранённые назначения отделки.');
  return checked.data.assignments;
}

function pack(rows:Assignment[]):FinishPlan|undefined{
  const assignments=rows.filter(populated).sort((a,b)=>a.panel<b.panel?-1:a.panel>b.panel?1:0);
  return assignments.length?{version:1,assignments}:undefined;
}

// Составной ключ из значений, включая шаг по обеим осям. Знаки в именах,
// порядок полей JSON и совпадение имён с ключами Object не влияют на выбор.
function signature({name,color,decor}:Surface){
  return JSON.stringify([name,color.toUpperCase(),decor?.id,decor?.rotationDeg,decor?.scaleMm,decor?.scaleMmY]);
}

function lookup(scene:KernelScene){
  const panels=new Map(scene.panels.map(p=>[p.id,p]));
  const materials=new Map(scene.materials.map(m=>[m.id,m]));
  if(panels.size!==scene.panels.length||materials.size!==scene.materials.length)
    throw new FinishPlanError('Повторяются идентификаторы панелей или материалов.');
  function material(id:string){
    const value=materials.get(id);
    if(!value)throw new FinishPlanError('Не найден исходный материал панели или кромки.');
    return value;
  }
  return {panels,materials,material};
}

function resolve(choice:DecorChoice):Surface{
  try{
    const {name,color,texture:{image,rotationDeg,scaleMm,scaleMmY}}=resolveDecor(choice);
    return {name,color,decor:{id:image,rotationDeg,scaleMm,scaleMmY}};
  }catch{
    throw new FinishPlanError('Декор недоступен. Проверьте точный ID в каталоге и параметры рисунка.');
  }
}

// В архиве оставляем точное назначение, а не зависимость от будущих
// значений по умолчанию в каталоге. Чтение снимка не обращается к файлам.
export function updateFinishes(snapshot:Snapshot,changes:readonly FinishChange[]):FinishPlan|undefined{
  const parsed=z.array(change).min(1).safeParse(changes);
  if(!parsed.success)throw new FinishPlanError('Укажите панели и проверьте параметры отделки. Цвет задаётся как #RRGGBB.');
  const source=lookup(snapshot.result.scene);
  const byId=new Map<string,Assignment>(entries(snapshot.finishes).map(a=>[a.panel,a]));
  const seen=new Set<string>(),resolved=new Map<string,Surface>();
  for(const c of parsed.data){
    const p=source.panels.get(c.panel);
    if(!p)throw new FinishPlanError('Выберите ID панели из текущей редакции.');
    if(seen.has(p.id))throw new FinishPlanError('Объедините правки панели «'+p.id+'» в одну запись.');
    seen.add(p.id);
    const surface=c.color!==undefined||c.name!==undefined;
    if(c.reset){
      if(surface||c.grain||c.edge||c.decor)throw new FinishPlanError('Сброс отделки панели задаётся отдельно.');
      byId.delete(p.id);
      continue;
    }
    if(!surface&&!c.decor&&!c.grain&&!c.edge)throw new FinishPlanError('Укажите, как изменить отделку панели.');
    if(surface&&(!c.name||!c.color||c.decor))throw new FinishPlanError('Для пласти задайте декор либо название и цвет вместе.');
    const row=byId.get(p.id)??{panel:p.id};
    if(c.decor){
      const key=JSON.stringify(c.decor);
      row.surface=resolved.get(key)??resolve(c.decor);
      resolved.set(key,row.surface);
    }else if(c.color&&c.name)row.surface={color:c.color,name:c.name};
    if(c.grain)row.grain=c.grain;
    if(c.edge){
      if(!p.edges.length)throw new FinishPlanError('У панели «'+p.id+'» нет кромок. Сначала задайте их в программе.');
      row.edge=c.edge;
    }
    if(row.surface&&signature(row.surface)===signature(source.material(p.materialId)))delete row.surface;
    if(row.grain===(p.grain??'none'))delete row.grain;
    if(row.edge&&p.edges.every(e=>signature(source.material(e.materialId))===signature(row.edge!)))delete row.edge;
    byId.set(p.id,row);
  }
  return pack([...byId.values()]);
}

export function finishScene(base:KernelScene,plan?:FinishPlan):KernelScene{
  const scene=structuredClone(base);
  if(!plan)return scene;
  const {panels,materials,material}=lookup(scene);
  const ids=new Map(scene.materials.map(m=>[signature(m),m.id]));
  function assigned(style:Surface){
    const key=signature(style);
    const found=ids.get(key);
    if(found)return found;
    // Даже неиспользуемый материал программы сохраняет свой исходный ID.
    const stem='finish-'+createHash('sha256').update(key).digest('hex').slice(0,32);
    let id=stem;
    for(let i=1;materials.has(id);i++)id=stem+'-'+i;
    const record={id,...style};
    materials.set(id,record);
    scene.materials.push(record);
    ids.set(key,id);
    return id;
  }
  for(const row of entries(plan)){
    const p=panels.get(row.panel);
    if(!p||row.edge&&!p.edges.length)throw new FinishPlanError('Не найдена панель или кромка для сохранённой отделки.');
    if(row.surface)p.materialId=assigned(row.surface);
    if(row.grain==='none')delete p.grain;
    else if(row.grain)p.grain=row.grain;
    if(row.edge){
      const materialId=assigned(row.edge);
      p.edges=p.edges.map(e=>({...e,materialId}));
    }
  }
  const tapeColors=new Map<string,string>();
  for(const p of scene.panels)for(const edge of p.edges){
    const m=material(edge.materialId),hex=m.color.toUpperCase();
    if(tapeColors.has(m.name)&&tapeColors.get(m.name)!==hex)
      throw new FinishPlanError('В B3D у одноимённых кромок разные цвета. Задайте другое название ленты.');
    tapeColors.set(m.name,hex);
  }
  return scene;
}

export function effectiveScene(snapshot:Snapshot):KernelScene{
  return finishScene(snapshot.result.scene,snapshot.finishes);
}

// Изменение габаритов и порядка в массивах не меняет адрес отделки.
// Новый материал в программе имеет приоритет даже при прежнем ID.
export function rebaseFinishes(previous:Snapshot|undefined,scene:KernelScene){
  const issues:string[]=[];
  if(!previous?.finishes)return {finishes:undefined,issues};
  const before=lookup(previous.result.scene),after=lookup(scene);
  const edgeKey=(p:Panel,source:ReturnType<typeof lookup>)=>JSON.stringify(p.edges.map(e=>
    [e.contourIndex,e.segmentIndex,e.materialId,signature(source.material(e.materialId))])
    .sort((a,b)=>Number(a[0])-Number(b[0])||Number(a[1])-Number(b[1])));
  const kept:Assignment[]=[];
  for(const row of entries(previous.finishes)){
    const a=before.panels.get(row.panel),b=after.panels.get(row.panel);
    const title='Панель «'+row.panel+'». ';
    if(!a||!b){
      issues.push(title+'Прежняя отделка снята, панель не найдена по ID.');
      continue;
    }
    if(a.materialId!==b.materialId||signature(before.material(a.materialId))!==signature(after.material(b.materialId))){
      issues.push(title+'Изменился исходный материал. Прежняя отделка снята.');
      continue;
    }
    if(row.grain&&a.grain!==b.grain){
      delete row.grain;
      issues.push(title+'Сохранено новое направление рисунка из программы.');
    }
    if(row.edge&&edgeKey(a,before)!==edgeKey(b,after)){
      delete row.edge;
      issues.push(title+'Изменились кромки в программе. Прежняя отделка торцов снята.');
    }
    kept.push(row);
  }
  return {finishes:pack(kept),issues};
}
