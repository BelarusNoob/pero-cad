import { Matrix4, Quaternion, Vector3 } from 'three';
import type { Snapshot } from './workspace.js';
import {effectiveScene} from './finish-plan.js';

type Measured = Snapshot['artifact']['readback']['parts'][number];
type Vector = readonly number[];
const fields = ['name','material','geometry','position','binding','motion','edges','cuts'] as const;
type Field = typeof fields[number];
export type Comparison = {
  added:string[];
  removed:string[];
  unchanged:string[];
  changed:{id:string;fields:Field[]}[];
};

// Миллиметры сравниваем непосредственно, без округления на границе разрядов.
// Компоненты поворотов и углы требуют отдельной точности.
const mm = .001 + 1e-10;
const angle = 1e-8;
function same(a:unknown,b:unknown,tolerance=mm):boolean {
  if(typeof a==='number' && typeof b==='number')return Math.abs(a-b)<=tolerance;
  if(a===b)return true;
  if(Array.isArray(a))return Array.isArray(b) && a.length===b.length &&
    a.every((value,i)=>same(value,b[i],tolerance));
  if(!a || !b || typeof a!=='object' || typeof b!=='object' || Array.isArray(b))return false;
  const left=a as Record<string,unknown>, right=b as Record<string,unknown>;
  return [...new Set([...Object.keys(left),...Object.keys(right)])].every(k=>
    same(left[k],right[k],['basis','axis','angleDegrees','direction','startDegrees','arcDegrees'].includes(k)?angle:tolerance));
}

function index<T extends {id:string}>(items:readonly T[]) {
  const values=new Map(items.map(item=>[item.id,item]));
  if(values.size!==items.length)throw new Error('В данных деталей повторился идентификатор.');
  return values;
}

function size({min,max}:{min:Vector;max:Vector}) {
  return max.map((end,i)=>end-min[i]);
}

function edgeOrder(a:{contourIndex:number;segmentIndex:number},b:typeof a) {
  return a.contourIndex-b.contourIndex || a.segmentIndex-b.segmentIndex;
}

function native(part:Measured) {
  // У плоских панелей контур и вход фрезы измерены в мировых координатах.
  // При переносе детали переводим их обратно в её собственную систему.
  const matrix=new Matrix4().fromArray(part.worldMatrixColumnMajor);
  const inverse=matrix.clone().invert();
  const local=(v:Vector)=>new Vector3().fromArray(v).applyMatrix4(inverse).toArray();
  const outline=[],openings=[];
  for(const s of part.segments){
    if(s.type==='circle')openings.push({...s,center:local(s.center)});
    else {
      const ends={start:local(s.start),end:local(s.end)};
      outline.push(s.type==='arc'?{...s,...ends,center:local(s.center)}:{...s,...ends});
    }
  }
  const cuts=part.cuts.map(c=>({
    face:c.face,diameter:c.diameter,depth:c.depth,developmentCenter:c.developmentCenter,
    entry:c.entry && local(c.entry),
    direction:c.direction && new Vector3().fromArray(c.direction).transformDirection(inverse).toArray(),
  }));
  return {outline,openings,cuts,basis:matrix.elements.slice(0,12)};
}

function describe(snapshot:Snapshot) {
  const scene=effectiveScene(snapshot), {parts,slides}=snapshot.artifact.readback;
  const planned=index([...scene.panels,...scene.solids??[]]);
  const measured=index(parts);
  if(measured.size!==planned.size)throw new Error('Не подтверждён состав деталей.');
  const materials=index(scene.materials);
  // Импортёр выдаёт заново пронумерованные ID. Сопоставляем покрытие по ID исходной детали.
  const imported=snapshot.artifact.scene;
  const surfaces=index(imported?.materials??[]);
  const appearance=new Map([...imported?.panels??[],...imported?.solids??[]].map(p=>{
    const m=surfaces.get(p.materialId);
    return [p.sourcePartId,m && {id:m.sourceMaterialId,name:m.name,color:m.color.toUpperCase(),
      kind:m.kind,texture:m.texture,estimate:m.appearanceEstimate}];
  }));
  const finish=(id:string)=>{
    const m=materials.get(id);
    if(!m)throw new Error('У детали отсутствует материал.');
    return {id,name:m.name,color:m.color.toUpperCase()};
  };
  const groups=index(scene.groups??[]);
  const moving=new Map<string,{id:string;origin:Vector;delta?:Vector;axis?:Vector;angleDegrees?:number}>();
  for(const {id,origin,delta,movingIds} of slides)for(const key of movingIds){
    if(!planned.has(key) || moving.has(key))throw new Error('Неверная привязка движущейся детали.');
    moving.set(key,{id,origin,delta});
  }
  for(const {id,origin,axis,angleDegrees,movingIds} of snapshot.artifact.readback.rotations??[])for(const key of movingIds){
    if(!planned.has(key) || moving.has(key))throw new Error('Неверная привязка поворотной детали.');
    moving.set(key,{id,origin,axis,angleDegrees});
  }
  const sources=new Map(snapshot.copies?.flatMap(copy=>copy.targets.map(t=>
    [t.id,{node:copy.request.ref,part:t.source}] as const)));
  const result=new Map<string,Record<Field,unknown>>();
  for(const [id,p] of planned){
    const read=measured.get(id);
    if(!read)throw new Error('Не найдена деталь «'+id+'» при обратном чтении.');
    const {basis,outline,openings,cuts}=native(read);
    const panel='plane' in p?p:undefined;
    const frame=p.frame,bend=panel?.bend;
    const group=p.groupId?groups.get(p.groupId):undefined;
    // У гибов опорой служит центр цилиндра, у точёных тел начало оси.
    // Габаритная коробка этих тел сдвигается и при изменении одного радиуса.
    const origin=frame?.origin ?? (bend?[...bend.center,p.min[1]]:p.min);
    const measuredOrigin=read.turned?.origin ?? read.bend?.center ??
      (frame?read.worldMatrixColumnMajor.slice(12,15):read.bounds.min);
    const measuredMaterial=panel?.edges.map(e=>({...e,material:finish(e.materialId)})).sort(edgeOrder);
    result.set(id,{
      name:p.name,
      material:{requested:finish(p.materialId),decor:materials.get(p.materialId)?.decor,
        grain:panel?.grain,actual:appearance.get(id)},
      geometry:{
        type:read.type,plane:panel?.plane,thickness:read.thickness,
        size:frame||bend?undefined:size(p),actualSize:frame||bend?undefined:size(read.bounds),
        dimensions:panel?.frame && [panel.frame.width,panel.frame.height,panel.frame.thickness],
        bend:bend && {outerRadius:bend.outerRadius,thickness:bend.thickness,arcDegrees:bend.arcDegrees,
          height:p.max[1]-p.min[1]},
        measuredBend:read.bend && {outerRadius:read.bend.outerRadius,arcDegrees:read.bend.arcDegrees},
        development:read.development?.filter(s=>s.type!=='circle'),
        profile:'geometry' in p?p.geometry:undefined,turned:read.turned?.profile,
        outerRadius:read.turned?.outerRadius,outline,requestedOutline:panel?.contours?.[0],
      },
      position:{origin,measuredOrigin,axis:read.turned?.axis,startDegrees:bend?.startDegrees,
        basis:[basis,frame && new Matrix4().makeRotationFromQuaternion(new Quaternion(...frame.rotation)).toArray(),
          read.bend?.startDegrees]},
      binding:{module:p.moduleId,group:p.groupId,source:sources.get(id)},
      motion:{measured:moving.get(id),requested:group?.linearMotion??group?.rotationMotion},
      edges:{requested:measuredMaterial,actual:[...read.edges].sort(edgeOrder)},
      cuts:{openings,requestedOpenings:panel?.contours?.slice(1),cuts,
        development:read.development?.filter(s=>s.type==='circle'),holes:panel?.holes},
    });
  }
  return result;
}

/** Сравнивает принятые снимки по заданию и результату чтения B3D, без повторного запуска программы. */
export function compare(before:Snapshot,after:Snapshot):Comparison {
  const a=describe(before),b=describe(after);
  const diff:Comparison={added:[],removed:[],unchanged:[],changed:[]};
  for(const id of [...new Set([...a.keys(),...b.keys()])].sort()){
    const x=a.get(id),y=b.get(id);
    if(!x)diff.added.push(id);
    else if(!y)diff.removed.push(id);
    else {
      const changes=fields.filter(field=>!same(x[field],y[field]));
      if(changes.length)diff.changed.push({id,fields:changes});
      else diff.unchanged.push(id);
    }
  }
  return diff;
}
