import { stretch } from '../kernel/stretch.js';
import type { SnapshotData } from './snapshot.js';
import type { ProjectedRecord } from './project.js';
import type { B3dModel, MaterialCode } from './records.js';

type XYZ=[number,number,number];
type Panel=B3dModel['panels'][number];
type Plane='yz'|'xz'|'xy';
type Axis=B3dModel['objects'][number][2][number];

const planeByNormal:Plane[]=['yz','xz','xy'];
const mm=(x:number)=>Math.round(x*1000)/1000;
const local=(p:XYZ,o:XYZ):XYZ=>[mm(p[0]-o[0]),mm(p[1]-o[1]),mm(p[2]-o[2])];
const panelRef=(key:string,i:number)=>'P:'+key+':'+i;

// В исходных измерениях возможна погрешность 0,001 мм на каждом из концов.
function plane(p:Panel):Plane|undefined {
  const size=p[7];
  if(!(p[3]>0) || size.some(v=>!Number.isFinite(v) || v<=0) || p.length!==10)return;
  const normals=planeByNormal.filter((_,i)=>Math.abs(size[i]-p[3])<=0.002);
  if(normals.length!==1)return;
  const rest=size.filter((_,i)=>planeByNormal[i]!==normals[0]).sort((a,b)=>a-b);
  const uv=[p[8],p[9]].sort((a,b)=>a-b);
  if(uv.every((v,i)=>v>0 && Math.abs(v-rest[i])<=0.002))return normals[0];
}

function layout(record:ProjectedRecord,index:number) {
  const {model,key}=record;
  if(!('groups' in model) || !record.indexable.includes(index) || !model.groups[index])
    return {reason:'Узел недоступен. Выберите ссылку на узел B3D в текущем снимке.'};
  const group=model.groups[index];
  if(group.n[0]!==group.internal || group.internal>group.p.length)
    return {reason:'Прочитаны не все панели узла. Уточните недостающие детали и постройте их программой.'};
  if(!group.internal)return {reason:'В узле нет собственных панелей. Изучите его связи в справочнике.'};
  const panels:{index:number;panel:Panel;plane:Plane}[]=[];
  const origin:XYZ=[Infinity,Infinity,Infinity];
  for(let n=0;n<group.internal;n++){
    const i=group.p[n],p=model.panels[i];
    const fail=(why:string)=>({reason:'Деталь '+panelRef(key,i)+'. '+why+' Воспроизведите её программой по исходной геометрии.'});
    // Биты числового формата панели. 4 относится к полноте обработки, а не к габаритам.
    if(!p || !(p[2]&1))return fail('Не подтверждена позиция панели.');
    if(p[2]&8)return fail('Гнутая панель требует радиуса и развёртки.');
    if(!(p[2]&2) || p[2]>15)return fail('Прямоугольный контур не подтверждён.');
    const flat=plane(p);
    if(!flat)return fail('Не подтверждены плоскость и размеры панели.');
    for(let d=0;d<3;d++)origin[d]=Math.min(origin[d],p[6][d]);
    panels.push({index:i,panel:p,plane:flat});
  }
  return {model,group,panels,origin};
}

/** Пригодность для переноса раскладки. Монтаж и обработка требуют отдельной проверки. */
export function canExtract(record:ProjectedRecord,index:number):boolean {
  return !('reason' in layout(record,index));
}

type Candidate={size:XYZ;panelCount:number;contacts:number;isBox:boolean};
const results=new WeakMap<ProjectedRecord,Map<number,{geometry:string;candidate?:Candidate}>>();

/** Для поиска проверяем и возможные пересечения плит, не разворачивая все оси крепежа. */
export function copyCandidate(record:ProjectedRecord,index:number):Candidate|undefined {
  const checked=layout(record,index);
  if('reason' in checked)return;
  const {group,panels,origin}=checked;
  const parts=panels.map(({panel:p,plane,index:i})=>{
    const {min,max}=bounds(p,origin);
    return {id:panelRef(record.key,i),min,max,thickness:p[3],plane};
  });
  const isBox=group.box!==null;
  // Ключ кэша учитывает неизменяемый снимок всех входов stretch. После изменения
  // раскладки или области доступа старый результат использовать нельзя.
  const geometry=JSON.stringify([parts,isBox]);
  let entries=results.get(record);
  if(!entries){entries=new Map();results.set(record,entries);}
  const cached=entries.get(index);
  if(cached?.geometry===geometry)return structuredClone(cached.candidate);
  try {
    const {contacts,size}=stretch(parts,[0,0,0],[]);
    const candidate={size,panelCount:parts.length,contacts:contacts.length,isBox};
    entries.set(index,{geometry,candidate});
    return structuredClone(candidate);
  } catch {
    // Пересечения огибающих возможны, например, при заходе дна в паз.
    // Исходная карточка остаётся доступной для изучения и ручного расчёта.
    entries.set(index,{geometry});
    return;
  }
}

function bounds(p:Panel,origin:XYZ){
  const min=local(p[6],origin);
  const max:XYZ=[mm(min[0]+p[7][0]),mm(min[1]+p[7][1]),mm(min[2]+p[7][2])];
  return {min,max};
}

function axisCandidate(a:Axis,origin:XYZ,ref:(i:number)=>string) {
  const [diameter,depth,flags]=a;
  const start=a.length>=7?local([Number(a[3]),Number(a[4]),Number(a[5])],origin):null;
  const move=a[6];
  let end:XYZ|null=null;
  if(start && Array.isArray(move))end=local(move,origin);
  else if(start && typeof move==='number' && [1,-1,2,-2,3,-3].includes(move)){
    end=[...start];
    const i=Math.abs(move)-1;
    end[i]=mm(start[i]+Math.sign(move)*depth);
  }
  return {diameter,depth,mode:flags%256,contour:!!(flags&256),start,end,
    targets:a.slice(7).map(i=>ref(Number(i)))};
}

/** Возвращает исходный образец в локальных координатах, без доступа к файлу заказа. */
export function extract(data:SnapshotData,ref:string) {
  const match=/^N:([A-Za-z0-9_-]+):(0|[1-9]\d*)$/.exec(ref);
  const record=match && data.records.find(r=>r.key===match[1]);
  if(!record || !match)throw new Error('Проверьте ссылку на узел текущего снимка.');
  const index=Number(match[2]);
  const checked=layout(record,index);
  if('reason' in checked)throw new Error(checked.reason);
  const {group,model,panels,origin}=checked;
  const panel=(i:number)=>panelRef(record.key,i);
  const fitting=(i:number)=>'F:'+record.key+':'+i;
  const materials:Record<string,MaterialCode>={};
  function material(i:number) {
    const id='D:'+i;
    materials[id]=data.codebook[i];
    return id;
  }
  const parts=panels.map(({panel:p,index:i,plane})=>{
    const a=record.assignments[i];
    const {min,max}=bounds(p,origin);
    return {id:panel(i),min,max,plane,thickness:p[3],material:material(a[2]),role:data.dict.role[p[0]],
      flags:p[2],cutCount:p[5],unresolved:!!(p[2]&4),color:a[8],textureDirection:a[5],textureAngle:a[6],
      rotation:a[13],frontFace:a[7],planeWH:p.slice(8),
      edges:a[9].map(([code,thickness,width,contour,segment,allowance,cut])=>
        ({material:material(code),thickness,width,contour,segment,allowance,cut})),
      layers:a[11].map(([code,thickness,side,textureDirection,textureAngle])=>
        ({material:material(code),thickness,side,textureDirection,textureAngle})),
    };
  });

  // Индексы осей фурнитуры ссылаются на панели всей модели. Это только кандидаты.
  const fittings=group.f.map(i=>{
    const obj=model.objects[i],flags=obj[0];
    const placed=!!(flags&4) && obj.length===11;
    return {id:fitting(i),flags,nativeType:[3001,10000,3000][flags&3]??null,
      hints:data.dict.fit.filter((_,k)=>Math.floor(obj[1]/2**k)%2===1),
      position:placed?local([obj[4],obj[5],obj[6]],origin):null,
      rotation:placed?obj.slice(7):null,
      axisCandidates:obj[2].map(a=>axisCandidate(a,origin,panel)),
    };
  });
  // В отличие от фурнитуры, начало движения уже локальное, ссылки относятся к группе.
  const motions=group.m.map(([flags,pivot,vector,limit,shift,duration,p,f])=>({
    flags,kind:flags&1?'translation':'rotation',origin:flags&2?pivot:null,vector:flags&2?vector:null,
    limit,shift,duration,parts:p.map(i=>panel(group.p[i])),fittings:f.map(i=>fitting(group.f[i])),
  }));
  const issues:string[]=[];
  if(parts.some(p=>p.unresolved || p.cutCount))
    issues.push('Есть обработки или непрочитанные элементы. Контуры выборок и отверстия не перенесены.');
  if(parts.some(p=>p.edges.length))
    issues.push('Кромки относятся к обходу исходных панелей. Проверьте соответствие торцов перед переносом.');
  if(parts.some(p=>p.layers.length))issues.push('Для облицовки требуется сверить стороны и направление текстуры.');
  if(fittings.length || group.n[2])
    issues.push('Фурнитура не установлена. Присадка не подтверждена, показаны исходные оси и панели-кандидаты.');
  if(motions.length || group.n[11])issues.push('Движения исходные. Проверьте привязки и ход на новой модели.');
  return structuredClone({ref,origin,units:'mm',parts,materials,neighbours:group.p.slice(group.internal).map(panel),
    fittings,motions,flags:group.r,issues});
}

export type Part=ReturnType<typeof extract>['parts'][number];
