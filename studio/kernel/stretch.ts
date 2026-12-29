export type XYZ=[number,number,number];
export type Blank={id:string; min:XYZ; max:XYZ; thickness:number; plane:'xy'|'xz'|'yz'};
export type Stretch={axis:'x'|'y'|'z'; at:number; delta:number};

const axes=['x','y','z'] as const;
const normal={xy:2,xz:1,yz:0} as const;
// В ведомости PERO координаты округлены до 0,001 мм. Добавка покрывает
// погрешность вычитания при переносе далеко от начала системы координат.
const tolerance=0.001+1e-9;
const mm=(v:number)=>Number.isFinite(v) && Math.abs(v)<=1_000_000;
const xyz=(v:XYZ)=>Array.isArray(v) && v.length===3 && mm(v[0]) && mm(v[1]) && mm(v[2]);

function validate(p:Blank) {
  if(!Object.hasOwn(normal,p.plane))throw new Error('Проверьте плоскость детали «'+p.id+'».');
  if(!xyz(p.min) || !xyz(p.max))throw new Error('Недопустимые координаты детали «'+p.id+'».');
  if(p.max.some((end,i)=>end-p.min[i]<=tolerance))
    throw new Error('Неположительный или вырожденный размер детали «'+p.id+'».');
  const i=normal[p.plane];
  if(!mm(p.thickness) || p.thickness<=tolerance || Math.abs(p.max[i]-p.min[i]-p.thickness)>tolerance)
    throw new Error('Проверьте толщину детали «'+p.id+'».');
}

function bounds(parts:Blank[]) {
  const min:XYZ=[Infinity,Infinity,Infinity], max:XYZ=[-Infinity,-Infinity,-Infinity];
  for(const p of parts)for(let i=0;i<3;i++){
    min[i]=Math.min(min[i],p.min[i]);
    max[i]=Math.max(max[i],p.max[i]);
  }
  return {min,max};
}

// Координаты всех секущих заданы в исходном пространстве узла.
// Грань, лежащая на секущей, следует за своей панелью.
function move(p:Blank,origin:XYZ,changes:Stretch[]) {
  const min:XYZ=[...p.min],max:XYZ=[...p.max];
  const depth=normal[p.plane];
  for(const {axis,at,delta} of changes){
    const i=axes.indexOf(axis);
    if(at<=p.min[i]+tolerance) {
      min[i]+=delta;
      max[i]+=delta;
    }else if(at<p.max[i]-tolerance){
      if(i===depth)throw new Error('Секущая '+axis+' меняет толщину детали «'+p.id+'».');
      max[i]+=delta;
    }
  }
  for(let i=0;i<3;i++){
    min[i]+=origin[i];
    max[i]+=origin[i];
  }
  max[depth]=min[depth]+p.thickness;
  const moved={...p,min,max};
  validate(moved);
  return moved;
}

function relation(a:Blank,b:Blank) {
  const distances=axes.map((_,i)=>Math.min(a.max[i],b.max[i])-Math.max(a.min[i],b.min[i]));
  const separated=distances.filter(d=>d<=tolerance);
  if(!separated.length)
    throw new Error('Обнаружено объёмное пересечение деталей «'+a.id+'» и «'+b.id+'».');
  // Касание ребром или одной точкой не образует стык по площади.
  if(separated.length!==1)return;
  const axis=distances.indexOf(separated[0]);
  const area=distances[(axis+1)%3]*distances[(axis+2)%3];
  return {axis,area,contact:separated[0]>=-tolerance,forward:a.min[axis]<b.min[axis]};
}

type Contact={a:string; b:string; axis:Stretch['axis']; area:number};

/** Перенос осевых плит без изменения толщины. Проверка касается только этих плит,
 * не кромки, присадки, фурнитуры и движения остальной сборки. */
export function stretch(parts:Blank[],origin:XYZ,changes:Stretch[]):{parts:Blank[];contacts:Contact[];size:XYZ} {
  if(!Array.isArray(parts) || !parts.length)throw new Error('Пустой узел.');
  if(!xyz(origin))throw new Error('Проверьте вектор переноса.');
  const ids=new Set<string>();
  for(const p of parts) {
    if(typeof p?.id!=='string' || !p.id.trim() || ids.has(p.id))
      throw new Error('Отсутствует или повторяется идентификатор детали.');
    validate(p);
    ids.add(p.id);
  }
  const input=bounds(parts);
  for(const c of changes){
    if(!c || !axes.includes(c.axis) || !mm(c.at) || !Number.isFinite(c.delta))
      throw new Error('Проверьте параметры секущей.');
    const i=axes.indexOf(c.axis);
    if(c.at<=input.min[i]+tolerance || c.at>=input.max[i]-tolerance)
      throw new Error('Секущая должна находиться внутри границ узла.');
  }
  const cuts=changes.filter(c=>c.delta!==0).sort((a,b)=>a.at-b.at || a.delta-b.delta);
  const moved=parts.map(p=>move(p,origin,cuts));
  const contacts:Contact[]=[];
  for(let i=0;i<parts.length;i++)for(let j=i+1;j<parts.length;j++){
    const a=parts[i].id,b=parts[j].id;
    const before=relation(parts[i],parts[j]);
    const after=relation(moved[i],moved[j]);
    if(before?.contact && (!after?.contact || before.axis!==after.axis || before.forward!==after.forward))
      throw new Error('Нарушен стык деталей «'+a+'» и «'+b+'».');
    if(before && after && before.axis===after.axis && before.forward!==after.forward)
      throw new Error('Изменился порядок деталей «'+a+'» и «'+b+'».');
    if(after?.contact)contacts.push({a,b,axis:axes[after.axis],area:after.area});
  }
  const {min,max}=bounds(moved);
  return {parts:moved,contacts,size:[max[0]-min[0],max[1]-min[1],max[2]-min[2]]};
}
