import type { Snapshot } from '../agent/workspace.js';
import { stretch, type Blank, type Stretch, type XYZ } from '../kernel/stretch.js';

type Layout={ref:string;parts:(Blank&{role:string;material:string})[];issues:string[]};
export type Placement={
  ref:string; prefix:string; origin:number[]; changes?:Stretch[];
  material:string; finishes?:Record<string,string>;
};

export type Copy=ReturnType<typeof makeCopy>;

// Только геометрия, подтверждённая источником. Названия и декоры новой редакции не заимствуем из заказа.
export function makeCopy(layout:Layout,request:Placement){
  const {prefix,material,origin,changes=[],finishes={}}=request;
  if(request.ref!==layout.ref || !prefix.trim() || !material.trim() ||
    origin.length!==3 || !origin.every(Number.isFinite))throw new Error('Проверьте ссылку, префикс, начало и материал установки.');
  const materials=new Set(layout.parts.map(p=>p.material));
  for(const [code,id] of Object.entries(finishes)){
    if(!materials.has(code)||!id.trim())throw new Error('Этой привязки материала нет в узле.');
  }
  const lookup=new Map(layout.parts.map(p=>[p.id,p]));
  const shape=stretch(layout.parts,origin as XYZ,changes);
  const names=new Map<string,string>();
  const targets=shape.parts.map(p=>{
    const a=lookup.get(p.id)!;
    const id=prefix+'-'+p.id.split(':').at(-1);
    names.set(p.id,id);
    return {source:p.id,id,plane:p.plane,min:p.min,max:p.max,thickness:p.thickness,
      material:Object.hasOwn(finishes,a.material)?finishes[a.material]:material};
  });
  const roles:Record<string,string>={shelf:'Полка',top:'Верх',side:'Боковина',front:'Фасад',back:'Задняя стенка',
    bottom:'Дно',partition:'Перегородка',plinth:'Цоколь',rail:'Планка'};
  const parts=targets.map(t=>{
    const axis=(label:string)=>'xyz'.indexOf(label);
    const a=axis(t.plane[0]),b=axis(t.plane[1]);
    const role=lookup.get(t.source)!.role;
    const label=Object.hasOwn(roles,role)?roles[role]:'Панель';
    return {id:t.id,name:label+' '+t.id,material:t.material,plane:t.plane,origin:[...t.min],
      width:t.max[a]-t.min[a],height:t.max[b]-t.min[b],thickness:t.thickness};
  });
  const contacts=shape.contacts.map(c=>({...c,a:names.get(c.a)!,b:names.get(c.b)!}));
  return {request:structuredClone(request),parts,targets,contacts,size:shape.size,issues:[...layout.issues]};
}

// Исходный расчёт и наружные размеры после обратного чтения должны согласоваться.
// Разрешаем модели добавлять выборки, кромку и другие элементы в своей программе.
export function checkCopies(copies:Copy[],snapshot:Snapshot){
  const positions=new Map(snapshot.artifact.readback.parts.map(t=>[t.id,t]));
  const panels=new Map(snapshot.result.scene.panels.map(p=>[p.id,p]));
  const matched=new Set<string>();
  const issues:string[]=[];
  for(const copy of copies)for(const t of copy.targets){
    const part=positions.get(t.id),panel=panels.get(t.id);
    if(!part||!panel||matched.has(t.id)||panel.materialId!==t.material||panel.plane!==t.plane||
      part.thickness==null||Math.abs(part.thickness-t.thickness)>.002||
      t.min.some((v,i)=>Math.abs(v-part.bounds.min[i])>.002||Math.abs(t.max[i]-part.bounds.max[i])>.002))
      throw new Error('Не подтверждён перенос детали '+t.id+'. Сверьте программу с заданной установкой.');
    const ring=panel.contours?.[0];
    const rect=ring?.length===4 && ring.every(s=>s.type==='line' &&
      ((s.start[0]===s.end[0]) !== (s.start[1]===s.end[1]))) &&
      new Set(ring.map(s=>s.start.join(','))).size===4;
    if(!rect || panel.frame || panel.bend || panel.contours?.length!==1 || panel.holes?.length || panel.edges?.length)
      issues.push('Деталь '+t.id+' требует отдельной проверки стыков. Перенос подтверждён только по габаритам и материалу.');
    matched.add(t.id);
  }
  return issues;
}
