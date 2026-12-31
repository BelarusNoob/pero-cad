import type {ApprovalImportTags} from './b3d-approval-import.js';
import {readFastenerCatalogReference,type B3dCatalogEntry} from './b3d-fastener-catalog.js';
import {badNative,nativeChild as child,nativeContour,nativeFrame,nativeProperties,nativeValue as value,
  type NativeNode} from './native-artifact.js';
import type {Vec3} from './spec.js';

function check(ok:unknown):asserts ok{
  if(!ok)badNative('не подтверждена структура установленной фурнитуры.');
}
const keys=['PERO_MOUNT_ID','PERO_MOUNT_MAKER','PERO_MOUNT_ARTICLE','PERO_MOUNT_SPEC'];
const extended=[...keys,'PERO_MOUNT_APPEARANCE'];
type Appearance={name:string;color:string;quality:'estimated'|'specified'};
type Row={id:number;host:number;parts:number[][];delta:Vec3|null;spec:string};
type Kit={maker:string;article:string;rows:Row[]};
const measured=(v:unknown):v is number=>typeof v==='number'&&Number.isFinite(v)&&Math.abs(v)<=1_000_000;
const label=(s:unknown):s is string=>typeof s==='string'&&s.trim().length>0;
const transform=['X','Y','Z','Rx','Ry','Rz','Rw'];

// Объекты этой схемы создаёт экспортёр студии. Помимо значений проверяем
// порядок, коды типов и отсутствие вложенных данных в каждом скалярном поле.
function fields(n:NativeNode|undefined,tags:ApprovalImportTags,names:string[],types:number[]):asserts n is NativeNode{
  check(n&&tags.get(n)===0&&n.children.length===names.length&&n.children.every((c,i)=>
    c.name===names[i]&&tags.get(c)===types[i]&&(types[i]===0||!c.children.length)));
}

function contour(n:NativeNode){
  const curves=nativeContour(n,'Contour',80_000);
  for(const s of curves){
    if(s.type==='circle'){
      check(s.center.every(measured)&&measured(s.radius)&&s.radius>0);
    }else{
      check(s.start.every(measured)&&s.end.every(measured)&&s.start.some((v,i)=>v!==s.end[i]));
      if(s.type==='arc'){
        const r=(p:number[])=>Math.hypot(p[0]-s.center[0],p[1]-s.center[1]);
        check(s.center.every(measured)&&r(s.start)>0&&Math.abs(r(s.start)-r(s.end))<=1e-6);
      }
    }
  }
}

function travel(n:NativeNode,host:NativeNode,tags:ApprovalImportTags):Vec3|null{
  const anim=child(n,'Anim');
  if(!anim)return null;
  fields(anim,tags,['AnimType','AxisStart','AxisEnd'],[3,0,0]);
  const parent=child(host,'Anim');
  check(parent&&value(parent,'AnimType')===2&&value(anim,'AnimType')===2);
  function point(a:NativeNode,name:string):Vec3{
    const p=child(a,name);
    fields(p,tags,['x','y','z'],[5,5,5]);
    const v=p.children.map(k=>k.value);
    check(v.every(measured));
    return v as Vec3;
  }
  check(point(anim,'AxisStart').every(v=>v===0));
  const delta=point(anim,'AxisEnd');
  const start=point(parent,'AxisStart');
  const stroke=point(parent,'AxisEnd').map((v,i)=>v-start[i]);
  // Компенсация направлена против хода ящика. Оставшийся ход должен
  // оставаться положительным и строго меньше полного.
  const ratio=-delta.reduce((d,v,i)=>d+v*stroke[i],0)/stroke.reduce((d,v)=>d+v*v,0);
  check(ratio>0&&ratio<1&&delta.every((v,i)=>Math.abs(v+stroke[i]*ratio)<=1e-8));
  return delta;
}

// Декодер FurnList уже проверил допустимые поля, размеры и каждое отверстие.
// Проверяем именно форму записи, которую производит монтирующий инструмент.
function record(entry:B3dCatalogEntry,tags:ApprovalImportTags){
  const n=entry.node;
  const optional=(k:string)=>child(n,k)?[k]:[];
  const ints=['Color','RotTriIndex','RotHoleIndex','RotEdgeIndex'];
  const names=['Name','FastID','DatumMode',...optional('ParamType'),'ParamOffset',...optional('Color'),
    'MinX','MinY','MinZ','MaxX','MaxY','MaxZ',...optional('Symmetrize'),...optional('Holes'),
    ...optional('TriData'),...optional('Edges'),...optional('RotTriIndex'),...optional('RotHoleIndex'),'RotEdgeIndex'];
  const types=new Map([['Name',6],['FastID',4],['DatumMode',3],['ParamType',3],['Symmetrize',2],['Holes',0],
    ['TriData',7],['Edges',7]]);
  fields(n,tags,names,names.map(k=>{
    if(!ints.includes(k))return types.get(k)??5;
    const v=Number(value(n,k));
    return v>=0&&v<=255?3:4;
  }));
  const holes=child(n,'Holes')?.children??[];
  // У тела без каналов оси хранятся на других экземплярах 3001.
  // Сама сетка и её индексы будут проверены при декодировании геометрии.
  check(holes.length?child(n,'RotHoleIndex'):entry.hasMesh);
  for(const hole of holes)
    fields(hole,tags,['X','Y','Z','DirX','DirY','DirZ','Radius','Depth','DrillMode'],[5,5,5,5,5,5,5,5,3]);
}

export function mountMarker(n:NativeNode){
  const t=value(n,'Type');
  return (t===1005||t===4001)&&nativeProperties(n).has('PERO_MOUNT_ID');
}

// Идём только вперёд по прямым потомкам данной ветви. Номер из FurnList
// или другой установки не может назначить цвет соседней сетке.
function finishes(raw:string,nodes:NativeNode[],parts:number[][],target:WeakMap<NativeNode,Appearance>){
  // На каждое тело приходится не больше 100 символов названия (до 200
  // при экранировании), UID, RGB и признак точности. Лишнее отсечём до JSON.
  check(raw.length<=18+256*parts.length);
  let packet:unknown;
  try{packet=JSON.parse(raw);}catch{return badNative('повреждена запись отделки фурнитуры.');}
  check(packet&&typeof packet==='object'&&'v'in packet&&packet.v===1&&'items'in packet);
  const {items}=packet;
  check(Array.isArray(items)&&items.length>0&&items.length<=parts.length);
  let index=0;
  for(const item of items){
    check(Array.isArray(item)&&item.length===4);
    const [uid,name,color,quality]=item;
    check(Number.isSafeInteger(uid)&&typeof name==='string'&&name.length>0&&name.length<=100&&
      name.trim()===name&&!/[\p{C}\p{Zl}\p{Zp}]/u.test(name)&&
      typeof color==='string'&&/^#[0-9A-F]{6}$/u.test(color)&&
      (quality==='estimated'||quality==='specified'));
    while(index<parts.length&&parts[index][0]!==uid)index++;
    // Пятый элемент паспорта вычислен из реальной TriData сетки 10000
    // либо записи 3001. Содержимое самой сетки проверяется при декодировании.
    check(index<parts.length&&parts[index][4]===1);
    target.set(nodes[index],{name,color,quality});
    index++;
  }
  check(raw===JSON.stringify({v:1,items}));
}

// Отдельная схема узла. У прежних образцов направляющих состав ветвей
// и перечень ролей остаются фиксированными.
export class MountBranches {
  readonly leaves=new WeakSet<NativeNode>();
  readonly meshes=new WeakMap<NativeNode,B3dCatalogEntry>();
  readonly appearances=new WeakMap<NativeNode,Appearance>();
  readonly intermediate=new WeakSet<NativeNode>();
  readonly fasteners=new Set<number>();
  private kits=new Map<string,Kit>();
  animations=0;
  constructor(private readonly ids:Set<number>,private readonly catalog:(key:number)=>B3dCatalogEntry){}

  private register(n:NativeNode,tags:ApprovalImportTags){
    const id=value(n,'ID');
    check(n.name==='Obj'&&typeof id==='number'&&Number.isSafeInteger(id)&&id>255&&!this.ids.has(id)&&label(value(n,'Name')));
    this.ids.add(id);
    const t=child(n,'Trans');
    fields(t,tags,transform,[5,5,5,5,5,5,5]);
    check(t.children.every(c=>measured(c.value)));
    nativeFrame(n);
    return id;
  }

  private part(n:NativeNode,parent:number,tags:ApprovalImportTags){
    const id=this.register(n,tags);
    const type=value(n,'Type');
    const base=['Type','Name','ID','Trans','Params'];
    const types=[4,6,4,0,0];
    fields(child(n,'Params'),tags,[],[]);
    this.leaves.add(n);
    if(type===10000){
      fields(n,tags,[...base,'Mat','TriData','Edges'],[...types,6,7,7]);
      check(label(value(n,'Mat')));
      return [id,type,0,0,1];
    }
    if(type===8100){
      fields(n,tags,['Type','Name','ID','Color','Trans','Params','Contour'],[4,6,4,3,0,0,7]);
      check(value(n,'Color')===0);
      contour(n);
      return [id,type,0,0,0];
    }
    check(type===3001);
    fields(n,tags,[...base,'FastID','SalonType'],[...types,4,3]);
    const key=readFastenerCatalogReference(n,parent);
    const entry=this.catalog(key);
    check(entry.name===value(n,'Name'));
    if(!this.fasteners.has(key))record(entry,tags);
    this.fasteners.add(key);
    if(entry.hasMesh)this.meshes.set(n,entry);
    return [id,type,key,child(entry.node,'Holes')?.children.length??0,Number(entry.hasMesh)];
  }

  take(n:NativeNode,parent:NativeNode,tags:ApprovalImportTags){
    if(!mountMarker(n))return false;
    const type=value(n,'Type');
    check((type===4001||type===1005)&&type===value(parent,'Type'));
    const id=this.register(n,tags);
    const {origin,rotation}=nativeFrame(n);
    check(origin.every(v=>v===0)&&rotation.every((v,i)=>v===Number(i===3)));
    const delta=travel(n,parent,tags);
    const moving=delta?['Anim']:[];
    const assembly=type===1005?['JointLength']:[];
    fields(n,tags,['Type','Name','ID','Trans','Params',...moving,...assembly,'Objs'],
      [4,6,4,0,0,...moving.map(()=>0),...assembly.map(()=>5),0]);
    if(type===1005)check(value(n,'JointLength')===0);
    const params=child(n,'Params');
    fields(params,tags,['User'],[0]);
    const user=child(params,'User');
    const names=user?.children.length===extended.length?extended:keys;
    fields(user,tags,names.map(()=>'Var'),names.map(()=>0));
    const [instance,maker,article,spec,appearance]=user.children.map((row,i)=>{
      fields(row,tags,['Name','Value'],[6,6]);
      const text=value(row,'Value');
      check(value(row,'Name')===names[i]&&label(text));
      return text;
    });
    const kit=this.kits.get(instance)??{maker,article,rows:[]};
    check(kit.maker===maker&&kit.article===article);
    const nodes=child(n,'Objs')!.children;
    const parts=nodes.map(c=>this.part(c,type,tags));
    check(parts.length);
    if(appearance!==undefined)finishes(appearance,nodes,parts,this.appearances);
    if(delta){
      check(type===1005&&parts.some(p=>p[4]));
      this.intermediate.add(n);
      this.animations++;
    }
    kit.rows.push({id,host:Number(value(parent,'ID')),parts,delta,spec});
    this.kits.set(instance,kit);
    return true;
  }

  verify(){
    for(const [instance,kit] of this.kits){
      const groups=kit.rows.map(r=>r.id).sort((a,b)=>a-b);
      check(instance===String(groups[0]));
      // Собираем паспорт по реально прочитанным полям. JSON из файла не
      // исполняем и не используем как источник координат или движения.
      for(const {host,parts,delta,spec} of kit.rows)
        check(spec===JSON.stringify({v:1,groups,host,parts,delta}));
    }
    return this.kits.size;
  }
}
