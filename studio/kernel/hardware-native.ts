import {createHash} from 'node:crypto';
import {catalogPathEdges} from '../../packages/web-model/src/b3d-mount-edges.js';
import {encodeTree,fileView,readTree,type Tags} from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import {nativeChild,nativeValue,type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import {framePoint,identity,multiplyRotation,unitQuaternion} from '../../packages/web-model/src/frames.js';
import type {Frame,Vec3} from '../../packages/web-model/src/spec.js';
import {hardwareAppearance,hardwareMeshBudget,readHardwareBody,type HardwareAppearance,type HardwareDefinition,type HardwarePart}
  from '../library/hardware-catalog.js';
import {readJointLayout,inverse,minus,vector} from './joint-native-layout.js';
import {verifyJointBores,type ExpectedOwner} from './joint-native-audit.js';

type Owner=Extract<HardwarePart,{type:3001}>;
export type HardwarePlacement={
  definition:HardwareDefinition;
  // Имена опор и ролей определяет паспорт. Координаты — мировые в B3D.
  anchors:Readonly<Record<string,Frame>>;
  bindings:Readonly<Record<string,string>>;
};
type Branch={id:number;host:number;delta:Vec3|null;children:NativeNode[];meshIds:number[];
  finishes:[number,string,string,HardwareAppearance['quality']][];
  summary:[number,number,number,number,number][];attach:NativeNode};
const zero:Vec3=[0,0,0];
const relative=(world:Frame,parent:Frame):Frame=>{
  const q=inverse(parent.rotation);
  return {origin:vector(q,minus(world.origin,parent.origin)),rotation:multiplyRotation(q,world.rotation)};
};
const uid=(n:NativeNode)=>Number(nativeValue(n,'ID'));
function ensure(ok:unknown):asserts ok{
  if(!ok)throw Error('Не подтверждена структура узла фурнитуры.');
}

function writer(tags:Tags){
  function node(name:string,tag:number,value?:NativeNode['value'],children:NativeNode[]=[]){
    const n={name,value,children};
    tags.set(n,tag);
    return n;
  }
  const group=(name:string,...items:NativeNode[])=>node(name,0,undefined,items);
  const number=(name:string,x:number)=>node(name,5,x);
  const int=(name:string,x:number)=>node(name,x>=0&&x<=255?3:4,x);
  const text=(name:string,s:string)=>node(name,6,s);
  const binary=(name:string,s:string)=>node(name,7,Buffer.from(s,'base64'));
  const transform=(f:Frame)=>group('Trans',...['X','Y','Z','Rx','Ry','Rz','Rw'].map((k,i)=>number(k,[...f.origin,...f.rotation][i])));
  const point=(k:string,p:Vec3)=>group(k,...['x','y','z'].map((axis,i)=>number(axis,p[i])));
  function record(key:number,r:Owner['record']){
    const fields=[text('Name',r.Name),node('FastID',4,key),int('DatumMode',r.DatumMode)];
    if(r.ParamType!==undefined)fields.push(int('ParamType',r.ParamType));
    fields.push(number('ParamOffset',r.ParamOffset));
    if(r.Color!==undefined)fields.push(int('Color',r.Color));
    for(const k of ['MinX','MinY','MinZ','MaxX','MaxY','MaxZ'] as const)fields.push(number(k,r[k]));
    if(r.Symmetrize===false)fields.push(node('Symmetrize',2,false));
    if(r.Holes.length)fields.push(group('Holes',...r.Holes.map(h=>group('Hole',
      ...(['X','Y','Z','DirX','DirY','DirZ','Radius','Depth'] as const).map(k=>number(k,h[k])),
      int('DrillMode',h.DrillMode)))));
    if(r.TriData)fields.push(binary('TriData',r.TriData));
    if(r.Edges)fields.push(node('Edges',7,catalogPathEdges(Buffer.from(r.Edges,'base64'),r.Holes.length?undefined:r.RotEdgeIndex)));
    if(r.RotTriIndex!==undefined)fields.push(int('RotTriIndex',r.RotTriIndex));
    if(r.Holes.length)fields.push(int('RotHoleIndex',r.RotHoleIndex));
    fields.push(int('RotEdgeIndex',r.RotEdgeIndex));
    return group('F'+key,...fields);
  }
  function leaf(id:number,part:HardwarePart,frame:Frame,fastId:number){
    const name=part.type===3001?part.record.Name:part.name;
    const fields=[node('Type',4,part.type),text('Name',name),node('ID',4,id)];
    if(part.type===8100)fields.push(int('Color',0));
    fields.push(transform(frame),group('Params'));
    if(part.type===3001)fields.push(node('FastID',4,fastId),int('SalonType',0));
    if(part.type===8100)fields.push(binary('Contour',part.contour));
    if(part.type===10000)fields.push(text('Mat',part.material),binary('TriData',part.triData),binary('Edges',part.edges));
    return group('Obj',...fields);
  }
  function branch(b:Branch,groups:number[],d:HardwareDefinition){
    const kind=Number(nativeValue(b.attach,'Type'));
    ensure(kind===1005||kind===4001);
    const props={PERO_MOUNT_ID:String(groups[0]),PERO_MOUNT_MAKER:d.maker,PERO_MOUNT_ARTICLE:d.article,
      PERO_MOUNT_SPEC:JSON.stringify({v:1,groups,host:b.host,parts:b.summary,delta:b.delta}),
      ...(b.finishes.length>0&&{PERO_MOUNT_APPEARANCE:JSON.stringify({v:1,items:b.finishes})})};
    const user=group('User',...Object.entries(props).map(([k,v])=>group('Var',text('Name',k),text('Value',v))));
    const row=[node('Type',4,kind),text('Name','Примерка '+d.maker+' '+d.article),node('ID',4,b.id),
      transform({origin:zero,rotation:identity}),group('Params',user)];
    if(b.delta){
      ensure(kind===1005&&b.meshIds.length);
      row.push(group('Anim',int('AnimType',2),point('AxisStart',zero),point('AxisEnd',b.delta)));
    }
    if(kind===1005)row.push(number('JointLength',0));
    return group('Obj',...row,group('Objs',...b.children));
  }
  return {branch,leaf,record};
}

function verify(a:NativeNode,b:NativeNode,left:Tags,right:Tags){
  ensure(a.name===b.name&&left.get(a)===right.get(b)&&a.children.length===b.children.length&&
    (Buffer.isBuffer(a.value)?Buffer.isBuffer(b.value)&&a.value.equals(b.value):Object.is(a.value,b.value)));
  a.children.forEach((v,i)=>verify(v,b.children[i],left,right));
}

// Указан абсолютный ход промежуточного звена. Anim хранит компенсацию
// относительно подвижного родителя. Ось читаем из него же.
function travel(node:NativeNode,mm?:number):Vec3|null{
  if(mm===undefined)return null;
  const anim=nativeChild(node,'Anim');
  ensure(anim&&nativeValue(anim,'AnimType')===2);
  const position=(name:string)=>['x','y','z'].map(k=>Number(nativeValue(nativeChild(anim,name),k))) as Vec3;
  const axis=minus(position('AxisEnd'),position('AxisStart'));
  const total=Math.hypot(...axis);
  ensure(mm>0&&mm<total);
  return axis.map(x=>x*(mm/total-1)) as Vec3;
}

/** Добавляет только новые ветви и каталожные записи к проверенной сборке студии. */
export function installHardware(base:Buffer,placements:readonly HardwarePlacement[]){
  ensure(placements.length>0);
  const tree=readTree(fileView(base));
  const model=nativeChild(tree.document,'Model')!,list=nativeChild(tree.document,'FurnList')!;
  const layout=readJointLayout(model,list);
  const {record,leaf,branch}=writer(tree.tags);
  const keys=new Map<string,number>(),expected=new Map<number,ExpectedOwner>();
  const budget=hardwareMeshBudget();
  let next=layout.max,meshes=0,bytes=0;
  function allocate(){ensure(next<0x7fff_ffff);return ++next;}
  const installations=placements.map(({definition,anchors,bindings},index)=>{
    const groups=new Map<string,Branch>();
    const panel=(name:string)=>{
      ensure(Object.hasOwn(bindings,name));
      const p=layout.panels.get(bindings[name]);
      ensure(p);
      return p;
    };
    for(const part of definition.parts){
      const hostPanel=panel(part.bind);
      const host=hostPanel.motion??hostPanel.module;
      const delta=travel(host.node,part.travelMm);
      const ref=JSON.stringify([uid(host.node),delta]);
      let b=groups.get(ref);
      if(!b){
        b={id:allocate(),host:uid(host.node),attach:host.node,children:[],meshIds:[],delta,summary:[],finishes:[]};
        groups.set(ref,b);
      }
      ensure(Object.hasOwn(anchors,part.anchor));
      const anchor=anchors[part.anchor];
      const world:Frame={origin:framePoint(anchor,part.origin),
        rotation:unitQuaternion(multiplyRotation(anchor.rotation,part.rotation),'Фурнитура')};
      ensure(world.origin.every(x=>Number.isFinite(x)&&Math.abs(x)<=1e6));
      const frame=relative(world,host.world);
      const id=allocate();
      let fastId=0,count=0;
      if(part.type===3001){
        const r=part.record;
        const hash=createHash('sha256').update(JSON.stringify(r)).digest('hex');
        fastId=keys.get(hash)??0;
        if(!fastId){
          if(!r.Holes.length)readHardwareBody(r,budget);
          fastId=allocate();
          keys.set(hash,fastId);
          list.children.push(record(fastId,r));
          bytes+=(r.TriData?.length??0)+(r.Edges?.length??0);
        }
        count=r.Holes.length;
        ensure(count===part.targets.length&&(!count||!delta));
        const holes=r.Holes.map((h,k)=>{
          const target=panel(part.targets[k]);
          ensure(hostPanel.motion===target.motion);
          return {entry:framePoint(world,[h.X,h.Y,h.Z]),direction:vector(world.rotation,[h.DirX,h.DirY,h.DirZ]),
            depth:h.Depth,diameter:2*h.Radius,mode:h.DrillMode,sourceId:bindings[part.targets[k]]};
        });
        if(count)expected.set(id,{index,fastId,holes});
      }
      if(part.type===10000)bytes+=part.triData.length+part.edges.length;
      if(part.type===8100)bytes+=part.contour.length;
      ensure(bytes<128*1024*1024);
      const visible=part.type===10000||part.type===3001&&!!part.record.TriData;
      if(visible){b.meshIds.push(id);meshes++;}
      // Общий FastID хранит геометрию. Отделка относится к конкретному
      // экземпляру в этой ветви и следует порядку её дочерних сеток.
      if('appearance' in part&&part.appearance!==undefined){
        const checked=hardwareAppearance.safeParse(part.appearance);
        ensure(visible&&checked.success);
        const {name,color,quality}=checked.data;
        b.finishes.push([id,name,color,quality]);
      }
      b.summary.push([id,part.type,fastId,count,visible?1:0]);
      b.children.push(leaf(id,part,frame,fastId));
    }
    const ids=Array.from(groups.values(),g=>g.id);
    ensure(ids.length>0);
    return Array.from(groups.values(),b=>{
      nativeChild(b.attach,'Objs')!.children.push(branch(b,ids,definition));
      return {id:b.id,host:b.host,delta:b.delta,meshIds:b.meshIds};
    });
  });
  const b3d=encodeTree(tree);
  const decoded=readTree(b3d);
  verify(tree.header,decoded.header,tree.tags,decoded.tags);
  verify(tree.document,decoded.document,tree.tags,decoded.tags);
  const axes=expected.size?verifyJointBores(b3d,expected):0;
  return {b3d,meshes,owners:expected.size,axes,installations,expected};
}
