import {lstat,readdir} from 'node:fs/promises';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {checkDirectory,verifiedFile} from '../../apps/api/src/web/catalog-files.js';
import {framePoint} from '../../packages/web-model/src/frames.js';
import type {Vec3} from '../../packages/web-model/src/spec.js';
import {z} from 'zod';

const digest=z.string().regex(/^[a-f0-9]{64}$/u);
const count=z.number().int().positive().max(512);
const coordinate=z.number().finite().min(-4000).max(4000);
const vector=z.tuple([coordinate,coordinate,coordinate]);
const length=z.number().finite().min(0.1).max(200);
const mode=z.union([z.literal(1),z.literal(2)]);
const anchor=z.enum(['start','center','end']);
const label=z.string().max(96).regex(/^[a-zа-яё0-9]+(?:[ /,×._-][a-zа-яё0-9]+)*(?:\r[a-zа-яё0-9]+(?:[./_-][a-zа-яё0-9]+)*)?$/iu);
const entryId=z.string().regex(/^F[1-9]\d{0,5}$/u);
const schemeId=z.string().regex(/^J[1-9]\d{0,5}$/u);
const hole=z.object({
  X:coordinate,Y:coordinate,Z:coordinate,DirX:coordinate,DirY:coordinate,DirZ:coordinate,
  Radius:length.max(30),Depth:length,DrillMode:mode,
}).strict();
const record=z.object({
  Name:label,DatumMode:z.union([z.literal(2),z.literal(3)]),ParamType:z.union([mode,z.literal(3)]),ParamOffset:length,
  MinX:coordinate,MinY:coordinate,MinZ:coordinate,MaxX:coordinate,MaxY:coordinate,MaxZ:coordinate,
  RotHoleIndex:z.literal(-1),RotEdgeIndex:z.literal(-1),Holes:z.array(hole).min(2).max(3),
}).strict();
const drill=z.object({
  panel:z.enum(['A','B']),entry:vector,direction:vector,diameter:length.max(60),depth:length,drillMode:mode,
}).strict();
const mount=z.object({
  catalog:entryId,anchor,origin:vector,rotation:z.tuple([coordinate,coordinate,coordinate,coordinate]),
  drills:z.array(drill).min(2).max(3),
}).strict();
const summary=z.object({
  faceMm:length.min(2).max(50),edgeMm:length.min(2).max(50),cupOnPositiveY:z.boolean(),owners:count,axes:count,
}).strict();
const jointKit=z.object({
  version:z.literal(1),kind:z.literal('pero-face-edge-joints'),units:z.literal('mm'),
  releaseAllowed:z.literal(false),containsHardwareMeshes:z.literal(false),
  frame:z.object({
    origin:z.literal('startAtEdgeMidThickness'),X:z.literal('faceToEdge'),Y:z.literal('edgeOuterNormalOnCupSide'),
    Z:z.literal('XcrossY'),quaternion:z.literal('xyzw'),
    anchors:z.object({start:z.literal(0),center:z.literal(0.5),end:z.literal(1)}).strict(),
  }).strict(),
  catalog:z.array(z.object({id:entryId,record}).strict()).min(1).max(512),
  schemes:z.array(z.object({id:schemeId,scheme:summary.extend({mounts:z.array(mount).min(1).max(128)})}).strict()).min(1).max(512),
}).strict();
const schemeCard=summary.extend({id:schemeId});
const limit=1024*1024;
const jointIndex=z.object({
  version:z.literal(1),kind:z.literal('pero-face-edge-joints-index'),file:z.literal('joints.json'),
  releaseAllowed:z.literal(false),bytes:z.number().int().positive().max(limit),sha256:digest,
  catalogEntries:count,schemes:z.array(schemeCard).min(1).max(512),
}).strict();

export type JointKit=z.infer<typeof jointKit>;
export type JointRecord=z.infer<typeof record>;
export type JointMount=z.infer<typeof mount>;
export type JointDrill=z.infer<typeof drill>;
export type JointScheme=JointKit['schemes'][number]['scheme'];
type Hardware={
  name:string;article:string|null;
  placements:readonly {anchor:JointMount['anchor'];offsetMm:number}[];
  bores:readonly Omit<JointDrill,'entry'|'direction'>[];
};
export type JointCard=z.infer<typeof schemeCard>&{hardware:readonly Hardware[]};
export type JointCatalog={templates:readonly JointCard[];recheck:()=>Promise<void>};

const unavailable=()=>Error('Не удалось проверить закрытый каталог крепежа.');
const webRoots=['../../apps/frontend/dist','../../apps/frontend/public','../../apps/web/dist','../../apps/web/public']
  .map(dir=>fileURLToPath(new URL(dir,import.meta.url)));
const kits=new WeakMap<JointCatalog,JointKit>();
function ensure(ok:unknown):asserts ok {if(!ok)throw unavailable();}

function decode(bytes:Buffer):unknown{
  const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  // JSON.parse молча заменяет предыдущее значение повторного ключа.
  // Считаем ключи объектов до и после разбора, включая экранированные имена.
  let keys=0;
  const obj:unknown=JSON.parse(text,(_,v:unknown)=>{
    if(v&&typeof v==='object'&&!Array.isArray(v))keys+=Object.keys(v).length;
    return v;
  });
  for(const token of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/gu))if(token[1])keys--;
  ensure(keys===0);
  return obj;
}

// Проверяем согласованность двух представлений в образце до выдачи карточки.
// Это точность сверки файла, допустимые погрешности сверления здесь не задаются.
const near=(a:number,b:number)=>Math.abs(a-b)<1e-7;
const same=(a:Vec3,b:Vec3)=>a.every((x,i)=>near(x,b[i]));
function verifyMount(m:JointMount,r:JointRecord,s:JointScheme){
  const cam=r.ParamType===2,screw=r.ParamType===1;
  ensure(r.DatumMode===(cam?2:3)&&near(r.ParamOffset,screw?s.faceMm:s.edgeMm));
  ensure(near(Math.hypot(...m.rotation),1)&&r.Holes.length===(cam?3:2)&&m.drills.length===r.Holes.length);
  const min=[r.MinX,r.MinY,r.MinZ],max=[r.MaxX,r.MaxY,r.MaxZ];
  const z=m.origin[2];
  const radius=Math.max(...r.Holes.map(h=>h.Radius));
  if(m.anchor==='start')ensure(z>=radius);
  if(m.anchor==='end')ensure(-z>=radius);
  for(const [i,h] of r.Holes.entries()){
    const start:Vec3=[h.X,h.Y,h.Z],axis:Vec3=[h.DirX,h.DirY,h.DirZ];
    ensure(near(Math.hypot(...axis),1));
    for(let j=0;j<3;j++){
      const end=start[j]+h.Depth*axis[j];
      const spread=h.Radius*Math.sqrt(Math.max(0,1-axis[j]**2));
      ensure(Math.min(start[j],end)-spread>=min[j]-1e-7&&Math.max(start[j],end)+spread<=max[j]+1e-7);
    }
    const d=m.drills[i];
    ensure(same(framePoint(m,start),d.entry)&&same(framePoint({origin:[0,0,0],rotation:m.rotation},axis),d.direction)&&
      near(d.diameter,2*h.Radius)&&near(d.depth,h.Depth)&&d.drillMode===h.DrillMode);

    // Формат версии 1 описывает стык пласти A с торцом B. Ось Z идёт вдоль стыка.
    const cup=cam&&i===1;
    const face=screw?i===0:i===m.drills.length-1;
    const through=screw&&face;
    const entry:Vec3=cup?[m.drills[0].depth,s.edgeMm/2,z]:[through?-s.faceMm:0,0,z];
    const direction:Vec3=cup?[0,-1,0]:[face&&!through?-1:1,0,0];
    ensure(d.panel===(face?'A':'B')&&d.drillMode===(through?1:2)&&same(d.entry,entry)&&same(d.direction,direction));
    if(cup)ensure(h.Depth>s.edgeMm/2&&h.Depth<s.edgeMm&&h.Radius<entry[0]);
    else if(through)ensure(near(h.Depth,s.faceMm));
    else if(face)ensure(h.Depth<s.faceMm);
    else ensure(2*h.Radius<s.edgeMm);
  }
  return radius;
}

function cards(index:z.infer<typeof jointIndex>,kit:JointKit):readonly JointCard[]{
  const records=new Map(kit.catalog.map(c=>[c.id,c.record]));
  ensure(records.size===kit.catalog.length&&records.size===index.catalogEntries);
  const schemes=new Map(kit.schemes.map(c=>[c.id,c.scheme]));
  ensure(schemes.size===kit.schemes.length&&schemes.size===index.schemes.length);
  const used=new Set<string>();
  const templates=index.schemes.map(head=>{
    const s=schemes.get(head.id);
    ensure(s&&s.faceMm===head.faceMm&&s.edgeMm===head.edgeMm&&s.cupOnPositiveY===head.cupOnPositiveY&&
      s.owners===head.owners&&s.owners===s.mounts.length&&s.axes===head.axes&&
      s.axes===s.mounts.reduce((sum,m)=>sum+m.drills.length,0));
    schemes.delete(head.id);
    const groups=new Map<string,JointMount[]>();
    const slots:{anchor:string;z:number;radius:number}[]=[];
    for(const m of s.mounts){
      const r=records.get(m.catalog);
      ensure(r);
      const radius=verifyMount(m,r,s);
      // Взаимное положение разных якорей зависит от длины конкретного соединения.
      const z=m.origin[2];
      ensure(slots.every(p=>p.anchor!==m.anchor||Math.abs(p.z-z)>=p.radius+radius));
      slots.push({anchor:m.anchor,z,radius});
      if(!groups.has(m.catalog))groups.set(m.catalog,[]);
      groups.get(m.catalog)!.push(m);
      used.add(m.catalog);
    }
    ensure(s.cupOnPositiveY===Array.from(groups.keys()).some(id=>records.get(id)!.ParamType===2));
    const hardware=Array.from(groups,([id,mounts])=>{
      const [name,article=null]=records.get(id)!.Name.split('\r');
      const placements=mounts.map(m=>Object.freeze({anchor:m.anchor,offsetMm:m.origin[2]}));
      const bores=mounts[0].drills.map(({panel,diameter,depth,drillMode})=>Object.freeze({panel,diameter,depth,drillMode}));
      return Object.freeze({name,article,placements:Object.freeze(placements),bores:Object.freeze(bores)});
    });
    return Object.freeze({...head,hardware:Object.freeze(hardware)});
  });
  ensure(used.size===records.size);
  return Object.freeze(templates);
}

export async function loadJointCatalog(root:string,indexSha256:string):Promise<JointCatalog>{
  try{
    ensure(isAbsolute(root)&&root===root.trim()&&dirname(resolve(root))!==resolve(root)&&
      !/^[\\/]{2}|[\x00-\x1f]|[\\/]\.{1,2}(?:[\\/]|$)/u.test(root));
    if(process.platform==='win32')
      ensure(/^[a-z]:[\\/]/iu.test(root)&&!/[:*?"<>|]|[ .](?:[\\/]|$)/u.test(root.slice(2)));
    digest.parse(indexSha256);
    const dir=resolve(root);
    const paths=['index.json','joints.json'].map(name=>join(dir,name));
    async function checkRoot(){
      await checkDirectory(dir,webRoots);
      const names=await readdir(dir);
      ensure(names.length===2&&names.includes('index.json')&&names.includes('joints.json'));
      // В Windows конфиденциальность обеспечивается ACL родительского каталога.
      if(process.platform!=='win32')for(const p of [dir,...paths])ensure(((await lstat(p)).mode&0o077)===0);
    }
    await checkRoot();
    const first=await verifiedFile(paths[0],indexSha256,64*1024);
    const index=jointIndex.parse(decode(first.bytes));
    const second=await verifiedFile(paths[1],index.sha256,index.bytes);
    ensure(second.bytes.length===index.bytes);
    const kit=jointKit.parse(decode(second.bytes));
    const templates=cards(index,kit);
    async function recheck(){
      try{
        await checkRoot();
        await first.recheck();
        await second.recheck();
        await verifiedFile(paths[0],indexSha256,64*1024);
        await verifiedFile(paths[1],index.sha256,index.bytes);
      }catch{throw unavailable();}
    }
    await recheck();
    const catalog=Object.freeze({templates,recheck});
    kits.set(catalog,kit);
    return catalog;
  }catch{throw unavailable();}
}

// Единственная точка получения полной карты. Контекст агента видит только компактные карточки.
export async function readJointKit(catalog:JointCatalog):Promise<JointKit>{
  const kit=kits.get(catalog);
  ensure(kit);
  await catalog.recheck();
  return structuredClone(kit);
}
