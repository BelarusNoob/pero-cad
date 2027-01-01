import {lstat,readdir} from 'node:fs/promises';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import {checkDirectory,verifiedFile} from '../../apps/api/src/web/catalog-files.js';
import {catalogEdges10} from '../../packages/web-model/src/b3d-mount-edges.js';
import {readCatalogBody,requireBodyVolume} from '../../packages/web-model/src/b3d-catalog-body.js';
import {readFastenerCatalogEntry} from '../../packages/web-model/src/b3d-fastener-catalog.js';
import {readB3dCatalogMeshGeometry,readB3dMeshGeometry,type B3dMeshBudget} from '../../packages/web-model/src/b3d-triangle-mesh.js';
import {nativeContour,type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import {framePoint,identity} from '../../packages/web-model/src/frames.js';
import type {Frame,Vec3} from '../../packages/web-model/src/spec.js';
import {clipProfile,verifyClipProfile} from '../kernel/clip-sites.js';
import {railProfile,verifyRailProfile} from '../kernel/rail-sites.js';

const digest=z.string().regex(/^[a-f0-9]{64}$/u);
const id=z.string().min(1).max(96).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
const mm=z.number().finite().min(-1e6).max(1e6);
const size=mm.positive();
const byte=z.number().int().min(0).max(255);
const vector=z.tuple([mm,mm,mm]);
const rotation=z.tuple([mm,mm,mm,mm]).refine(q=>Math.abs(Math.hypot(...q)-1)<1e-8);
const label=z.string().min(1).max(256).refine(s=>s.trim()===s&&!/[\p{C}\p{Zl}\p{Zp}]/u.test(s));
export const hardwareAppearance=z.object({
  name:label.refine(s=>s.length<=100),
  color:z.string().regex(/^#[0-9A-F]{6}$/u),
  quality:z.enum(['estimated','specified']),
}).strict();
export type HardwareAppearance=z.infer<typeof hardwareAppearance>;
const appearance=hardwareAppearance.optional();
const payload=z.string().min(4);
const hole=z.object({
  X:mm,Y:mm,Z:mm,DirX:mm,DirY:mm,DirZ:mm,Radius:size,Depth:size,DrillMode:z.union([z.literal(1),z.literal(2)]),
}).strict();
const indexValue=z.number().int().min(-1).max(0x7fff_ffff);
const record=z.object({
  Name:z.string().min(1).max(256).refine(s=>s.split('\r').length<=2&&s.split('\r').every(v=>label.safeParse(v).success)),
  DatumMode:byte,ParamType:byte.optional(),ParamOffset:mm,Color:z.number().int().min(0).max(0xffffff).optional(),
  MinX:mm,MinY:mm,MinZ:mm,MaxX:mm,MaxY:mm,MaxZ:mm,Symmetrize:z.literal(false).optional(),
  Holes:z.array(hole).max(1024),TriData:payload.optional(),Edges:payload.optional(),
  RotTriIndex:indexValue.optional(),RotHoleIndex:indexValue,RotEdgeIndex:indexValue,
}).strict();
const base={name:label,anchor:z.enum(['surface','left','right']),bind:z.enum(['host','fixed','moving']),
  origin:vector,rotation,travelMm:size.optional()};
const role=z.enum(['host','leftSupport','rightSupport','backSupport','leftSide','rightSide','bottom','rear','front','facade']);
const part=z.discriminatedUnion('type',[
  z.object({...base,type:z.literal(3001),record,targets:z.array(role),appearance}).strict(),
  z.object({...base,type:z.literal(10000),material:label,triData:payload,edges:payload,appearance}).strict(),
  z.object({...base,type:z.literal(8100),contour:payload}).strict(),
]);
const pivot=z.object({
  doorThicknessMm:size,supportThicknessMm:size,doorEdgeXmm:mm,supportFrontZmm:mm,cupFromEdgeMm:size,
  axisXmm:mm,axisZmm:mm,angleDeg:size.max(360),kinematicsProven:z.literal(false),plateArticle:label.optional(),
}).strict();
export type HardwarePivot=z.infer<typeof pivot>;
export type PivotChannel={target:'host'|'facade';entry:Vec3;direction:Vec3;diameterMm:number;depthMm:number};
const fit=z.union([
  z.object({thicknessMm:size}).strict(),
  z.object({pivot}).strict(),
  z.object({nominalMm:size,physicalDepthMm:size,minWidthExclusiveMm:size,supportThicknessMm:z.array(size).min(1),
    facadeThicknessMm:size,facadeOffsetZMm:mm,baseOffsetYMm:mm,meshMinY:mm,meshMaxY:mm,meshMinZ:mm,
    reservedAboveWallMm:mm.nonnegative(),facadeInsetMm:mm.nonnegative(),
    box:z.object({bottom:z.literal('insetRear'),depthMm:size,travelMm:size,wallMm:size,bottomMm:size,riseMm:mm.nonnegative(),
      gapMm:mm.nonnegative()}).strict(),
  }).strict(),
]);
const definition=z.object({
  id,supersedes:id.optional(),maker:label,article:label,title:label,notes:z.array(label).max(100),
  fit,parts:z.array(part).min(1).max(5000),
}).strict();
export type HardwareDefinition=z.infer<typeof definition>;
export type HardwarePart=HardwareDefinition['parts'][number];
export type HardwareRecord=z.infer<typeof record>;
export type HardwareHole=z.infer<typeof hole>;
// Локальный кадр установки. Z направлена от пласти, Y вверх, начало на оси канала.
const bearing=z.object({
  startMm:mm.nonnegative(),endMm:size,heightMm:size,shoulderMm:mm.nonnegative(),
}).strict().refine(b=>b.shoulderMm<=b.startMm&&b.startMm<b.endMm);
export type BearingProfile=z.infer<typeof bearing>;
const screw=z.object({
  threadMm:size,lengthMm:size,
  variants:z.array(z.object({id,name:label,lengthMm:size}).strict()).max(4096),
}).strict().refine(({lengthMm,variants})=>
  new Set(variants.map(v=>v.id)).size===variants.length&&
  new Set([lengthMm,...variants.map(v=>v.lengthMm)]).size===variants.length+1);
const through=z.discriminatedUnion('mode',[
  z.object({mode:z.literal('body'),diameterMm:size,screw:z.never().optional()}).strict(),
  z.object({mode:z.literal('separate'),diameterMm:size,screw}).strict(),
]).refine(p=>!p.screw||p.screw.threadMm<p.diameterMm);
export type ThroughProfile=z.infer<typeof through>;
const installation=z.object({
  datum:label.optional(),
  bearing:bearing.optional(),
  through:through.optional(),
  clips:clipProfile.optional(),
  rails:railProfile.optional(),
  needs:z.array(z.object({
    title:label,count:z.number().int().positive().safe().optional(),
    samePanel:z.array(id).min(1).max(4096).optional(),note:label.optional(),referenceOnly:z.literal(true).optional(),
  }).strict()).max(100),
}).strict().refine(({datum,bearing,through,clips,rails,needs})=>{
  if(bearing&&through||(clips||rails)&&(bearing||through))return false;
  if(!datum&&!bearing&&!through&&!clips&&!rails&&!needs.length)return false;
  const refs=needs.filter(n=>n.referenceOnly);
  return !refs.length||through?.mode==='separate'&&refs.length===1&&!!refs[0].count&&!refs[0].samePanel;
});
export type HardwareInstallation=z.infer<typeof installation>;
export type HardwareCard=Omit<HardwareDefinition,'parts'>&{
  meshes:number;axes:number;owners:number;travelStagesMm:number[];
  catalogParts?:{name:string;count:number;axes:number;mesh:boolean}[];
  installation?:HardwareInstallation;
  supersededBy?:string;appearances?:HardwareAppearance[];uncoloredMeshes?:number;
  coordinates?:{entry:Vec3;diameterMm:number;depthMm:number}[];
  channels?:PivotChannel[];
  boundsMm?:{min:Vec3;max:Vec3};
};
export type HardwareCatalog={templates:readonly HardwareCard[];recheck:()=>Promise<void>};

const maxBytes=32*1024*1024;
export const hardwareIndexMaxBytes=1024*1024;
const mounting=z.object({
  version:z.literal(1),items:z.array(z.object({id,installation}).strict()).min(1).max(4096),
}).strict();
const index=z.object({
  version:z.literal(1),kind:z.literal('pero-hardware'),releaseAllowed:z.literal(false),
  items:z.array(z.object({id,file:z.string(),bytes:z.number().int().positive().max(maxBytes),sha256:digest,
    installation:installation.optional()}).strict())
    .min(1).max(4096),
}).strict();
const webRoots=['../../apps/frontend/dist','../../apps/web/dist'].map(dir=>fileURLToPath(new URL(dir,import.meta.url)));
const definitions=new WeakMap<HardwareCatalog,Map<string,HardwareDefinition>>();
const unavailable=()=>Error('Не удалось проверить закрытый каталог фурнитуры.');
function ensure(ok:unknown):asserts ok {if(!ok)throw unavailable();}
function freeze<T>(value:T):T{
  if(value&&typeof value==='object'){
    for(const entry of Object.values(value))freeze(entry);
    Object.freeze(value);
  }
  return value;
}

// Структурный разбор до проверки схемы не должен скрывать повторённое поле.
// Подсчёт разделителей идёт за один проход даже в больших строках с сетками.
function decode(bytes:Buffer):unknown{
  const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  let keys=0,quoted=false,depth=0;
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(quoted&&c==='\\'){i++;continue;}
    if(c==='"'){quoted=!quoted;continue;}
    if(quoted)continue;
    if(c===':')keys++;
    if(c==='{'||c==='[')ensure(++depth<=32);
    else if(c==='}'||c===']')depth--;
  }
  const data:unknown=JSON.parse(text,(_,v:unknown)=>{
    if(v&&typeof v==='object'&&!Array.isArray(v))keys-=Object.keys(v).length;
    return v;
  });
  ensure(!keys);
  return data;
}
// Лист читается только при сборке пакета. В работающем каталоге условия
// поступают из индекса с проверенной контрольной суммой.
export function readHardwareInstallations(bytes:Buffer){
  ensure(bytes.length<=hardwareIndexMaxBytes);
  const {items}=mounting.parse(decode(bytes));
  const rows=new Map(items.map(item=>[item.id,item.installation]));
  ensure(rows.size===items.length);
  return rows;
}
function binary(text:string){
  const block=Buffer.from(text,'base64');
  ensure(block.length>=4&&block.toString('base64')===text);
  return block;
}
const scalar=(name:string,value:NativeNode['value']):NativeNode=>({name,value,children:[]});
const node=(name:string,children:NativeNode[]):NativeNode=>({name,value:undefined,children});
const origin:Frame={rotation:identity,origin:[0,0,0]};
const fields=(obj:Record<string,string|number|boolean>)=>Object.entries(obj).map(([k,v])=>scalar(k,v));
export const hardwareMeshBudget=():B3dMeshBudget=>({triangles:800000,edgeSegments:120000,bytes:88*1024*1024});

// Сверяем исходные рёбра до пересчёта их заголовка при записи. Та же проверка
// нужна для прямого монтажа, когда запись передали без загрузчика библиотеки.
export function readHardwareBody(source:HardwareRecord,budget:B3dMeshBudget){
  const {Holes,RotHoleIndex,TriData,Edges,...meta}=record.parse(source);
  ensure(!Holes.length&&RotHoleIndex===-1&&TriData&&Edges);
  const body=node('F1',[scalar('FastID',1),...fields(meta),
    scalar('TriData',binary(TriData)),scalar('Edges',binary(Edges))]);
  return readCatalogBody(readFastenerCatalogEntry(body,1),budget,'10.13');
}

// Используем общий декодер B3D, чтобы не расходиться в трактовке ссылок,
// нумерации отверстий, индексов поворота и рёбер разных версий каталога.
function readRecord(source:HardwareRecord,budget:B3dMeshBudget){
  const {Holes,TriData,Edges,...meta}=source;
  if(!Holes.length)return readHardwareBody(source,budget);
  ensure(Boolean(TriData)===Boolean(Edges));
  const record=node('F1',[
    scalar('FastID',1),...fields(meta),node('Holes',Holes.map(h=>node('Hole',fields(h)))),
    ...(TriData&&Edges?[scalar('TriData',binary(TriData)),scalar('Edges',catalogEdges10(binary(Edges)))]:[]),
  ]);
  const entry=readFastenerCatalogEntry(record,1);
  if(!entry.hasMesh)return;
  const mesh=readB3dCatalogMeshGeometry(record,budget,'10.13');
  ensure(!mesh.edgesUnconfirmed);
  return mesh;
}
function contours(blob:string){
  const block=binary(blob);
  const shapes=nativeContour(node('Obj',[scalar('Contour',block)]),'Contour',4096);
  let size=4;
  for(const s of shapes){
    size+=s.type==='line'?33:s.type==='arc'?50:25;
    if(s.type==='circle')ensure(s.radius>0);
    else{
      ensure(Math.hypot(s.start[0]-s.end[0],s.start[1]-s.end[1])>1e-8);
      if(s.type==='arc')ensure(Math.abs(Math.hypot(s.start[0]-s.center[0],s.start[1]-s.center[1])-
        Math.hypot(s.end[0]-s.center[0],s.end[1]-s.center[1]))<1e-5);
    }
  }
  ensure(block.length===size);
}
// Исполнение может уточнять отделку, но не посадку. Сопоставляем и сырые сетки,
// и записи отверстий вместе с порядком частей, их системами координат и ролями.
function replacements(items:Map<string,HardwareDefinition>){
  const replaced=new Set<string>();
  const geometry=(part:HardwarePart)=>{
    if(part.type===8100)return part;
    const {appearance:_,...original}=part;
    return original;
  };
  for(const item of items.values()){
    if(!item.supersedes)continue;
    const old=items.get(item.supersedes);
    ensure(old&&!replaced.has(old.id)&&'thicknessMm' in item.fit&&
      old.maker===item.maker&&old.article===item.article&&isDeepStrictEqual(old.fit,item.fit)&&
      item.parts.some(p=>p.type!==8100&&p.appearance)&&
      isDeepStrictEqual(old.parts.map(geometry),item.parts.map(geometry)));
    replaced.add(old.id);
  }
  // Идём от актуальных паспортов назад. Развилки уже исключены, поэтому у
  // каждой цепочки один конец. Циклы не попадут в обход и нарушат счётчик.
  const latest=new Map<string,string>();
  for(const item of items.values()){
    if(replaced.has(item.id))continue;
    for(let id=item.supersedes;id;id=items.get(id)!.supersedes)latest.set(id,item.id);
  }
  ensure(latest.size===replaced.size);
  return latest;
}

export function catalogParts(parts:HardwarePart[]){
  if(!parts.some(p=>p.type===3001&&!p.record.Holes.length))return;
  const rows=new Map<string,NonNullable<HardwareCard['catalogParts']>[number]>();
  for(const p of parts){
    if(p.type!==3001)continue;
    // Как и FastID при записи, объединяем по всей карте. Положение экземпляра
    // не меняет артикул, а одно имя не доказывает совпадение двух исполнений.
    const r=p.record,key=JSON.stringify(r),prior=rows.get(key);
    if(prior)prior.count++;
    else rows.set(key,{name:r.Name.replace(/\s+/gu,' '),count:1,axes:r.Holes.length,mesh:!!r.TriData});
  }
  return [...rows.values()];
}

// O — пересечение внутренней плоскости стойки и внутренней пласти двери.
// X направлен в проём, Z вглубь шкафа. Зазоры заданы в этих же осях.
type MountedBody={part:HardwarePart;mesh:ReturnType<typeof readB3dMeshGeometry>};
type Axis=0|1|2;
const pivotNoise=.00005; // Численный шум координат сеток, не припуск на обработку.

function pivotChannel(fit:HardwarePivot,part:HardwarePart,target:z.infer<typeof role>,h:HardwareHole,
  entry:Vec3,direction:Vec3):PivotChannel{
  ensure(target==='host'||target==='facade');
  const door=target==='facade';
  const thickness=door?fit.doorThicknessMm:fit.supportThicknessMm;
  const fromEdge=door?entry[0]-fit.doorEdgeXmm:entry[2]-fit.supportFrontZmm;
  const [x,y,z]=direction;
  ensure(part.bind===(door?'moving':'fixed')&&Math.abs(entry[door?2:0])<1e-6&&
    Math.hypot(x+(door?0:1),y,z+(door?1:0))<1e-7&&fromEdge>h.Radius);
  ensure(h.DrillMode===1?Math.abs(thickness-h.Depth)<1e-6:h.Depth<thickness);
  return {target,entry,direction,diameterMm:h.Radius*2,depthMm:h.Depth};
}

// Оставляем часть треугольника внутри полупространства. Одних вершин
// недостаточно, когда грань проходит сквозь плиту, а концы остаются снаружи.
function clip(points:Vec3[],axis:Axis,boundary:number,sign:number){
  const inside:Vec3[]=[];
  let a=points.at(-1)!;
  for(const b of points){
    const first=(a[axis]-boundary)*sign>=0,second=(b[axis]-boundary)*sign>=0;
    if(first!==second){
      const ratio=(boundary-a[axis])/(b[axis]-a[axis]);
      inside.push(a.map((x,k)=>x+ratio*(b[k]-x)) as Vec3);
    }
    if(second)inside.push(b);
    a=b;
  }
  return inside;
}

function checkPivot(fit:HardwarePivot,channels:PivotChannel[],bodies:MountedBody[],min:Vec3,max:Vec3){
  const eps=pivotNoise;
  ensure(fit.doorEdgeXmm>=0||fit.supportFrontZmm>=0);
  const fixed=channels.filter(c=>c.target==='host'),moving=channels.filter(c=>c.target==='facade');
  const x=fit.doorEdgeXmm+fit.cupFromEdgeMm;
  const seats=moving.filter(c=>Math.hypot(c.entry[0]-x,c.entry[1])<1e-6);
  ensure(fixed.length&&seats.length===1&&seats[0].depthMm<fit.doorThicknessMm);
  const covered=new Set<PivotChannel>();
  let seated=false;
  for(const {part,mesh} of bodies){
    const low:Vec3=[Infinity,Infinity,Infinity],high:Vec3=[-Infinity,-Infinity,-Infinity];
    const door=part.bind==='moving';
    function checkPlate(triangle:Vec3[],normal:Axis,along:Axis,edge:number,thickness:number,bores:PivotChannel[]){
      if(triangle.every(v=>v[normal]>=-eps)||triangle.every(v=>v[along]<=edge+eps))return;
      const cut=clip(clip(clip(triangle,normal,-eps,-1),normal,-thickness+eps,1),along,edge+eps,1);
      if(!cut.length)return;
      // Цилиндр выпуклый. Весь фрагмент грани должен помещаться в одном канале.
      const hole=bores.find(c=>cut.every(p=>-p[normal]<=c.depthMm+eps&&
        Math.hypot(p[along]-c.entry[along],p[1]-c.entry[1])<=c.diameterMm/2+eps));
      ensure(hole);
      if(door&&hole===seats[0])seated=true;
    }
    for(const {positions:p} of mesh.primitives){
      for(let i=0;i<p.length;i+=9){
        const triangle:Vec3[]=[];
        for(let j=i;j<i+9;j+=3){
          const v=framePoint(part,[p[j]*1000,p[j+1]*1000,p[j+2]*1000]);
          for(let k=0;k<3;k++){
            low[k]=Math.min(low[k],v[k]);high[k]=Math.max(high[k],v[k]);
          }
          triangle.push(v);
        }
        checkPlate(triangle,2,0,fit.doorEdgeXmm,fit.doorThicknessMm,moving);
        checkPlate(triangle,0,2,fit.supportFrontZmm,fit.supportThicknessMm,fixed);
      }
    }
    for(let k=0;k<3;k++){
      min[k]=Math.min(min[k],low[k]);max[k]=Math.max(max[k],high[k]);
    }
    for(const c of door?moving:fixed)
      if(c.entry.every((n,k)=>n>=low[k]-eps&&n<=high[k]+eps))covered.add(c);
  }
  ensure(seated&&covered.size===channels.length);
}

// Рабочая образующая должна быть подтверждена и исходными рёбрами, и телом.
// Огранка цилиндра может не иметь вершины вверху. В этом случае её радиус
// восстанавливается по вершинам по обе стороны от линии касания.
function checkBearing(profile:BearingProfile,{part,mesh}:MountedBody,entry:Vec3){
  const {startMm:start,endMm:end,heightMm:height,shoulderMm:shoulder}=profile;
  const eps=pivotNoise;
  ensure(part.type===3001&&Math.hypot(...entry)<1e-6&&end-start>eps);
  const [hole]=part.record.Holes;
  ensure(hole.DrillMode===2);
  const point=(p:Float32Array,i:number)=>framePoint(part,[p[i]*1000,p[i+1]*1000,p[i+2]*1000]);
  function verify(source:'edges'|'mesh'){
    const spans:[number,number][]=[];
    let obstacle=0,inserted=false;
    function inspect(face:Vec3[]){
      if(face.some(p=>p[2]<-eps)){
        inserted=true;
        for(const [x,y,z]of clip(face,2,-eps,-1))
          ensure(z>=-hole.Depth-eps&&Math.hypot(x,y)<=hole.Radius+eps);
      }
      // У откоса самая выступающая точка над полкой может лежать между
      // вершинами. Учитываем её на сечении плоскостью низа полки.
      if(face.some(v=>v[1]>height+eps))
        for(const v of clip(face,1,height+eps,1))obstacle=Math.max(obstacle,v[2]);
      const bearing=source==='edges'?face.every(([x,y])=>Math.abs(x)<eps&&Math.abs(y-height)<eps):
        face.every(([,y])=>Math.abs(y-height)<eps)||
        face.every(([x,y])=>y>0&&Math.abs(Math.hypot(x,y)-height)<eps);
      if(!bearing||face.every(v=>v[2]<=eps))return;
      const middle=clip(clip(face,0,-eps,1),0,eps,-1);
      if(!middle.length)return;
      const zs=middle.map(v=>v[2]);
      const from=Math.max(0,Math.min(...zs)),to=Math.max(...zs);
      if(to>from)spans.push([from,to]);
    }
    if(source==='edges'){
      const e=mesh.edges;
      for(let i=0;i<e.length;i+=6)inspect([point(e,i),point(e,i+3)]);
    }else{
      for(const {positions:p}of mesh.primitives)
        for(let i=0;i<p.length;i+=9)inspect([point(p,i),point(p,i+3),point(p,i+6)]);
    }
    spans.sort((a,b)=>a[0]-b[0]);
    ensure(inserted&&Math.abs(obstacle-shoulder)<eps&&spans.length&&Math.abs(spans[0][0]-start)<eps);
    let covered=start;
    for(const [from,to]of spans){
      ensure(from<=covered+eps);
      covered=Math.max(covered,to);
    }
    ensure(Math.abs(covered-end)<eps);
  }
  verify('edges');
  verify('mesh');
}

// У сквозного канала при смене толщины меняется только дальний конец по −Z.
// Тело остаётся целиком снаружи, на той же пласти. Одной проекции габарита
// недостаточно: между двумя стойками ручки часто есть свободное пространство.
function checkThrough(profile:ThroughProfile,parts:HardwarePart[],body:MountedBody,
  coordinates:NonNullable<HardwareCard['coordinates']>){
  const {part,mesh}=body;
  const separate=profile.mode==='separate',diameter=profile.diameterMm;
  const close=(a:number,b:number)=>Math.abs(a-b)<1e-6;
  ensure(coordinates.length>0&&parts.length===(separate?coordinates.length+1:1));
  for(const p of parts){
    ensure(p.type===3001);
    const r=p.record;
    if(separate&&p===part){ensure(!r.Holes.length);continue;}
    if(separate)ensure(!r.TriData&&r.Holes.length===1&&close(r.MaxZ,0));
    for(const h of r.Holes){
      ensure(h.DrillMode===1&&close(h.Radius*2,diameter)&&close(h.Z,0)&&
        Math.hypot(h.DirX,h.DirY,h.DirZ+1)<1e-7&&close(r.MinZ,h.Z-h.Depth));
    }
  }
  const eps=pivotNoise;
  const axes=coordinates.map(({entry:[x,y]})=>({x,y,contact:false,lip:0,wall:0}));
  for(let i=0;i<axes.length;i++)for(let j=0;j<i;j++)
    ensure(Math.hypot(axes[i].x-axes[j].x,axes[i].y-axes[j].y)>=diameter-eps);
  const radius=(profile.screw?.threadMm??0)/2;
  for(const {positions:p} of mesh.primitives){
    for(let i=0;i<p.length;i+=9){
      const triangle:Vec3[]=[];
      for(let j=i;j<i+9;j+=3){
        const v=framePoint(part,[p[j]*1000,p[j+1]*1000,p[j+2]*1000]);
        ensure(v[2]>=-eps);
        triangle.push(v);
      }
      if(triangle.every(v=>v[2]>eps))continue;
      const flat=triangle.every(v=>v[2]<=eps);
      for(const axis of axes){
        let left=false,right=false;
        for(let j=0;j<3;j++){
          const a=triangle[j],b=triangle[(j+1)%3];
          const x=a[0]-axis.x,y=a[1]-axis.y,u=b[0]-axis.x,v=b[1]-axis.y;
          const cross=x*v-u*y;
          if(cross>0)left=true;
          if(cross<0)right=true;
          if(!separate||a[2]>eps||b[2]>eps||
             Math.abs(Math.hypot(x,y)-radius)>eps||Math.abs(Math.hypot(u,v)-radius)>eps)continue;
          // У винта отдельное гнездо. Сверяем полный обход кромки Ø резьбы
          // на монтажной плоскости и обратный обход со стороны стенок.
          const angle=Math.atan2(cross,x*u+y*v);
          if(flat)axis.lip+=angle;
          else axis.wall+=angle;
        }
        if(flat&&left!==right)axis.contact=true;
      }
    }
  }
  for(const {contact,lip,wall}of axes)
    ensure(separate?!contact&&Math.abs(Math.abs(lip)-2*Math.PI)<1e-5&&Math.abs(lip+wall)<1e-5:contact);
}

// Тот же разбор до и после расчёта. Исходная длина винта относится к образцу,
// её не подменяем толщиной нового фасада.
export function verifyThrough(data:HardwareDefinition,profile:ThroughProfile):void{
  makeCard(definition.parse(data),undefined,{needs:[],through:through.parse(profile)});
}

function makeCard({parts,...item}:HardwareDefinition,supersededBy?:string,installation?:HardwareInstallation):HardwareCard{
  const budget=hardwareMeshBudget();
  const travel=new Set<number>();
  const {fit}=item;
  const coordinates:NonNullable<HardwareCard['coordinates']>=[];
  const channels:PivotChannel[]=[],bodies:MountedBody[]=[];
  const min:Vec3=[Infinity,Infinity,Infinity],max:Vec3=[-Infinity,-Infinity,-Infinity];
  const finishes=new Map<string,HardwareAppearance>();
  let meshes=0,owners=0,axes=0,uncoloredMeshes=0;
  function geometry(p:Exclude<HardwarePart,{type:8100}>,mesh:ReturnType<typeof readB3dMeshGeometry>){
    meshes++;
    if('pivot' in fit||installation?.bearing||installation?.through){
      requireBodyVolume(mesh);
      bodies.push({part:p,mesh});
    }
    if(p.appearance)finishes.set(JSON.stringify(p.appearance),p.appearance);
    else uncoloredMeshes++;
    for(const primitive of mesh.primitives){
      if(primitive.name)ensure(primitive.name.split('\r').every(value=>label.safeParse(value).success));
      // В геометрии просмотрщика координаты сетки заданы в метрах.
      if('thicknessMm' in fit)for(let k=0;k<primitive.positions.length;k+=3){
        const t=primitive.positions;
        const xyz=framePoint(p,[t[k]*1000,t[k+1]*1000,t[k+2]*1000]);
        for(let i=0;i<3;i++){min[i]=Math.min(min[i],xyz[i]);max[i]=Math.max(max[i],xyz[i]);}
      }
    }
  }
  if('box' in fit){
    ensure(fit.meshMaxY>fit.meshMinY&&fit.meshMinZ<0&&fit.physicalDepthMm>=-fit.meshMinZ&&
      new Set(fit.supportThicknessMm).size===fit.supportThicknessMm.length);
  }
  for(const p of parts){
    if('thicknessMm' in fit)ensure(p.anchor==='surface'&&p.bind==='host'&&p.travelMm===undefined);
    else if('pivot' in fit)ensure(p.anchor==='surface'&&p.bind!=='host'&&p.travelMm===undefined);
    else{
      ensure(p.anchor!=='surface'&&p.bind!=='host');
      if(p.travelMm!==undefined){
        ensure(p.bind==='moving'&&p.travelMm<fit.box.travelMm);
        travel.add(p.travelMm);
      }
    }
    if(p.type===8100){
      contours(p.contour);
    }else if(p.type===10000){
      const shape=node('Obj',[scalar('Type',10000),scalar('TriData',binary(p.triData)),scalar('Edges',binary(p.edges))]);
      geometry(p,readB3dMeshGeometry(shape,origin,budget));
    }else{
      const mesh=readRecord(p.record,budget);
      ensure(!p.appearance||mesh);
      if(mesh)geometry(p,mesh);
      if(p.record.Holes.length)owners++;
      axes+=p.targets.length;
      ensure(p.targets.length===p.record.Holes.length);
      for(const [k,h] of p.record.Holes.entries()){
        const target=p.targets[k];
        const entry=framePoint(p,[h.X,h.Y,h.Z]);
        const dir=framePoint({origin:[0,0,0],rotation:p.rotation},[h.DirX,h.DirY,h.DirZ]);
        if('thicknessMm' in fit){
          ensure(target==='host'&&Math.abs(entry[2])<1e-6&&Math.hypot(dir[0],dir[1],dir[2]+1)<1e-7);
          ensure(h.DrillMode===1?Math.abs(fit.thicknessMm-h.Depth)<1e-6:h.Depth<fit.thicknessMm);
          coordinates.push({entry,diameterMm:h.Radius*2,depthMm:h.Depth});
        }else if('pivot' in fit){
          channels.push(pivotChannel(fit.pivot,p,target,h,entry,dir));
        }else{
          ensure(target!=='host');
          const fixed=target==='leftSupport'||target==='rightSupport'||target==='backSupport';
          ensure(p.bind===(fixed?'fixed':'moving'));
        }
      }
    }
  }
  ensure(owners||meshes);
  if('pivot' in fit)checkPivot(fit.pivot,channels,bodies,min,max);
  if(installation?.bearing){
    ensure('thicknessMm' in fit&&parts.length===1&&bodies.length===1&&coordinates.length===1);
    checkBearing(installation.bearing,bodies[0],coordinates[0].entry);
  }
  if(installation?.through){
    ensure('thicknessMm' in fit&&bodies.length===1);
    checkThrough(installation.through,parts,bodies[0],coordinates);
    for(const need of installation.needs)if(need.referenceOnly)ensure(need.count===coordinates.length);
  }
  if(installation?.clips||installation?.rails){
    ensure('box'in fit);
    const definition={...item,parts};
    if(installation.clips)verifyClipProfile(definition,installation.clips);
    if(installation.rails)verifyRailProfile(definition,installation.rails);
  }
  const components=catalogParts(parts);
  return freeze({...item,meshes,owners,axes,travelStagesMm:[...travel].sort((a,b)=>a-b),
    ...(components&&{catalogParts:components}),
    ...(supersededBy&&{supersededBy}),
    ...(installation&&{installation}),
    ...('pivot' in fit&&{channels,boundsMm:{min,max}}),
    ...(finishes.size>0&&{appearances:[...finishes.values()]}),
    ...(uncoloredMeshes>0&&{uncoloredMeshes}),
    ...('thicknessMm'in fit?{coordinates,...(meshes&&{boundsMm:{min,max}})}:{})});
}

export async function loadHardwareCatalog(root:string,indexSha256:string):Promise<HardwareCatalog>{
  try{
    ensure(isAbsolute(root)&&root===root.trim()&&dirname(resolve(root))!==resolve(root)&&
      !/^[\\/]{2}|[\x00-\x1f]|[\\/]\.{1,2}(?:[\\/]|$)/u.test(root));
    if(process.platform==='win32')
      ensure(/^[a-z]:[\\/]/iu.test(root)&&!/[:*?"<>|]|[ .](?:[\\/]|$)/u.test(root.slice(2)));
    digest.parse(indexSha256);
    const dir=resolve(root);
    const files=new Map<string,Awaited<ReturnType<typeof verifiedFile>>>();
    async function checkRoot(){
      await checkDirectory(dir,webRoots);
      if(process.platform!=='win32')ensure(((await lstat(dir)).mode&0o077)===0);
    }
    async function read(name:string,sha:string,limit:number){
      const path=join(dir,name);
      if(process.platform!=='win32')ensure(((await lstat(path)).mode&0o077)===0);
      const file=await verifiedFile(path,sha,limit);
      files.set(name,file);
      return file.bytes;
    }
    await checkRoot();
    const list=index.parse(decode(await read('index.json',indexSha256,hardwareIndexMaxBytes)));
    const data=new Map<string,HardwareDefinition>();
    for(const item of list.items){
      ensure(item.file===item.id+'.json'&&item.id!=='index'&&!data.has(item.id));
      const bytes=await read(item.file,item.sha256,item.bytes);
      ensure(bytes.length===item.bytes);
      const parsed=definition.parse(decode(bytes));
      ensure(parsed.id===item.id);
      data.set(item.id,parsed);
    }
    const latest=replacements(data);
    const templates=list.items.map(({id,installation})=>{
      const source=data.get(id)!;
      if(installation?.through?.screw)
        ensure('thicknessMm' in source.fit&&installation.through.screw.lengthMm>source.fit.thicknessMm);
      const seen=new Set([id]);
      // У пары направляющих несколько опор, единой монтажной панели нет.
      for(const need of installation?.needs??[])for(const candidate of need.samePanel??[]){
        const target=data.get(candidate);
        ensure(!seen.has(candidate)&&target&&'thicknessMm' in source.fit&&'thicknessMm' in target.fit);
        seen.add(candidate);
      }
      return makeCard(source,latest.get(id),installation);
    });
    async function recheck(){
      try{
        await checkRoot();
        const names=await readdir(dir);
        ensure(names.length===files.size&&names.every(n=>files.has(n)));
        for(const [file,saved] of files){
          const path=join(dir,file);
          if(process.platform!=='win32')ensure(((await lstat(path)).mode&0o077)===0);
          await saved.recheck();
        }
      }catch{throw unavailable();}
    }
    await recheck();
    const catalog=Object.freeze({templates:Object.freeze(templates),recheck});
    definitions.set(catalog,data);
    return catalog;
  }catch{throw unavailable();}
}

export async function readHardware(catalog:HardwareCatalog,id:string):Promise<HardwareDefinition>{
  const data=definitions.get(catalog)?.get(id);
  if(!data)throw unavailable();
  await catalog.recheck();
  return structuredClone(data);
}
