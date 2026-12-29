import { createHash } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { z } from 'zod';

// Закрытый формат v1. Числовые кортежи храним без округления и потери полей.
// У группы parent — локальный номер, at — позиция во всём исходном индексе.
const index = z.number().int().safe().nonnegative();
const number = z.number().finite();
const optionalNumber = number.nullable();
const xyz = z.tuple([number,number,number]);
const refs = z.array(index);
const key = z.string().regex(/^[a-f0-9]{20}$/);
const card = z.string().regex(/^[a-f0-9]{24}$/);
const strings = z.array(z.string());
const node = z.object({
  row:index, group:index, card, scope:index, family:index, evidence:index,
  dims:z.tuple([number,number,number,number]).nullable(),
  stock:index, materials:index, roles:index, hints:index, box:z.boolean(),
}).strict();
const manifest = z.object({
  version:z.literal(1),
  dict:z.object({labels:strings,family:strings,role:strings,stock:strings,fit:strings,scope:strings,
    evidence:strings,hint:strings}).strict(),
  rows:z.array(z.object({key,offset:index,length:index,check:z.string().regex(/^[a-f0-9]{64}$/)}).strict()),
  nodes:z.array(node), pairs:z.array(z.tuple([index,index])),
}).strict();

const panel = z.tuple([index,index,index,number,index,index,xyz,xyz]).rest(number);
const axis = z.tuple([number,number,number]).rest(z.union([number,xyz]));
const fitting = z.tuple([index,index,z.array(axis)]).rest(number);
const motion = z.tuple([index,xyz.nullable(),xyz.nullable(),optionalNumber,optionalNumber,optionalNumber,refs,refs]);
const group = z.object({
  at:index, parent:index.nullable(), p:refs, f:refs, internal:index,
  box:z.array(optionalNumber).nullable(), n:z.array(number), r:number, m:z.array(motion),
}).strict();
const edge = z.tuple([index,index,number,number,index,optionalNumber,optionalNumber]);
const b3d = z.object({
  key,panels:z.array(panel),objects:z.array(fitting),motion:z.array(motion),
  panelMarks:refs,edges:z.array(z.array(edge)),groups:z.array(group).min(1),
}).strict();
const sketch = z.object({
  key,components:z.array(z.tuple([xyz.nullable(),index,index,index])),
  placements:z.array(z.tuple([index.nullable(),index,z.boolean(),z.array(number).length(16)])),
  catalog:z.array(z.tuple([card,index,xyz])),
}).strict();
const model = z.union([sketch,b3d]);

const text = z.string().nullable();
const label = z.object({
  edge:z.boolean(), base:text,brand:text,decor:text,structure:text,designation:text,
  paint:text,matching:text,sheet:text,tags:strings,
}).strict();
const edgeMaterial = z.tuple([index,number,number,index,index,optionalNumber,optionalNumber]);
const layer = z.tuple([index,optionalNumber,optionalNumber,optionalNumber,optionalNumber]);
const appearance = z.array(z.union([number,z.boolean(),z.null()])).length(10).nullable();
// Модель, панель, материал, толщина, роль, текстура, угол, сторона, цвет,
// кромки, узлы, слои, свойства покрытия, поворот, признаки, число вариантов.
const assignment = z.tuple([index,index,index,number,index,optionalNumber,optionalNumber,optionalNumber,
  optionalNumber,z.array(edgeMaterial),refs,z.array(layer),appearance,z.array(number).length(4),index,index]);
const materials = z.object({
  version:z.literal(1), roles:strings, types:strings, families:refs,
  codebook:z.array(label), assignments:z.array(assignment),
}).strict();

export type LibraryNode = z.infer<typeof node>;
export type B3dModel = z.infer<typeof b3d>;
export type SketchModel = z.infer<typeof sketch>;
export type Assignment = z.infer<typeof assignment>;
export type MaterialCode = z.infer<typeof label>;
export type LibraryRecord = {
  key:string; model:B3dModel|SketchModel; nodes:LibraryNode[]; assignments:Assignment[];
};
type Library = {dict:Record<string,string[]>; records:LibraryRecord[]; codebook:MaterialCode[]};
type Paths = {index:string; models:string; materials:string};

function check(value:unknown):asserts value {
  if(!value)throw new Error('Нарушена целостность базы.');
}

function validRefs(ids:number[],count:number) {
  return ids.every(i=>i<count) && new Set(ids).size===ids.length;
}

function checkModel(row:number,record:LibraryRecord,{dict,codebook}:Library) {
  const {model,nodes,assignments}=record;
  if('components' in model){
    const count=model.components.length;
    check(!nodes.length && !assignments.length);
    for(const [parent,target] of model.placements)check((parent===null || parent<count) && target<count);
    for(const [,family] of model.catalog)check(family<dict.family.length);
    return;
  }
  const {groups,panels,objects,edges,panelMarks}=model;
  check(nodes.length===groups.length && assignments.length===panels.length);
  check(panelMarks.length===panels.length && edges.length===panels.length);
  const root=groups[0];
  check(root.internal===panels.length && root.f.length===objects.length && same(root.m,model.motion));
  // В корне номера движения непосредственно соответствуют массивам деталей.
  check(root.p.every((id,i)=>id===i) && root.f.every((id,i)=>id===i));
  const membership=panels.map(()=>[] as number[]);
  const fittings=groups.map(g=>new Set(g.f));
  for(const [i,g] of groups.entries()){
    const n=nodes[i];
    check(n && n.row===row && n.group===i && n.scope<dict.scope.length && n.family<dict.family.length &&
      n.evidence<dict.evidence.length && n.box===(g.box!==null));
    check(i===0 ? g.parent===null : g.parent!==null && g.parent<i);
    check(g.internal===g.n[1] && g.internal<=g.p.length);
    check(validRefs(g.p,panels.length) && validRefs(g.f,objects.length));
    // Соседние панели нужны как опоры для узла, но не становятся его собственными.
    if(g.parent!==null){
      const parent=groups[g.parent].at;
      check(g.p.slice(0,g.internal).every(id=>membership[id].includes(parent)));
      const owner=fittings[g.parent];
      check(g.f.every(id=>owner.has(id)));
    }
    let roles=0, stock=0, marks=0;
    for(const id of g.p.slice(0,g.internal)){
      const p=panels[id];
      membership[id].push(g.at);
      roles|=1<<p[0]; stock|=1<<p[1]; marks|=panelMarks[id];
    }
    check(n.roles===roles && n.stock===stock && n.materials===marks);
    for(const m of g.m)check(validRefs(m[6],g.p.length) && validRefs(m[7],g.f.length));
  }
  for(const [, , axes] of objects){
    for(const a of axes){
      check(a.length===3 || a.length>=7);
      check(a.slice(3,6).every(Number.isFinite));
      for(const id of a.slice(7)) check(typeof id==='number' && Number.isSafeInteger(id) && id>=0 && id<panels.length);
    }
  }
  for(const [i,p] of panels.entries()){
    check(p[0]<dict.role.length && p[1]<dict.stock.length && p[4]===edges[i].length);
    const a=assignments[i];
    check(a && a[0]===row && a[1]===i && codebook[a[2]]?.edge===false);
    check(a[3]===p[3] && a[4]===p[0] && a[14]===p[2] && same(a[10],membership[i]));
    check(a[9].length===edges[i].length);
    for(const [k,[id,t,w,contour,segment,allowance,cut]] of a[9].entries()){
      const edge=edges[i][k];
      check(codebook[id]?.edge && same([contour,segment,t,w,edge[4],allowance,cut],edge));
    }
    for(const [id] of a[11])check(codebook[id]?.edge===false);
  }
}

const utf8=new TextDecoder('utf-8',{fatal:true});
async function json(path:string):Promise<unknown>{
  return JSON.parse(utf8.decode(await readFile(path)));
}

async function load(paths:Paths):Promise<Library> {
  const idx=manifest.parse(await json(paths.index));
  const mat=materials.parse(await json(paths.materials));
  check(same(idx.dict.role,mat.roles) && same(idx.dict.family,mat.types));
  check(same(idx.nodes.map(n=>n.family),mat.families));
  const records:LibraryRecord[]=[];
  const keys=new Set<string>();
  const file=await open(paths.models,'r');
  try{
    const stat=await file.stat();
    check(stat.isFile());
    let pos=0;
    for(const entry of idx.rows){
      check(entry.offset===pos && entry.length>1 && pos+entry.length<=stat.size && !keys.has(entry.key));
      keys.add(entry.key);
      const bytes=Buffer.alloc(entry.length);
      for(let offset=0;offset<bytes.length;){
        const {bytesRead}=await file.read(bytes,offset,bytes.length-offset,pos+offset);
        check(bytesRead>0);
        offset+=bytesRead;
      }
      check(bytes.indexOf(10)===bytes.length-1 && createHash('sha256').update(bytes).digest('hex')===entry.check);
      const value=model.parse(JSON.parse(utf8.decode(bytes)));
      check(value.key===entry.key);
      records.push({key:entry.key,model:value,nodes:[],assignments:[]});
      pos+=entry.length;
    }
    check(pos===stat.size);
  } finally {await file.close();}

  for(const [at,n] of idx.nodes.entries()){
    const record=records[n.row];
    check(record && 'groups' in record.model && record.model.groups[n.group]?.at===at);
    record.nodes[n.group]=n;
  }
  for(const a of mat.assignments){
    const record=records[a[0]];
    check(record && 'panels' in record.model && a[1]<record.model.panels.length && !record.assignments[a[1]]);
    record.assignments[a[1]]=a;
  }
  for(const [b,s] of idx.pairs){
    check(records[b] && 'panels' in records[b].model && records[s] && 'components' in records[s].model);
  }
  const library={dict:idx.dict,codebook:mat.codebook,records};
  for(const [i,record] of records.entries())checkModel(i,record,library);
  return library;
}

/** Прочитать и сверить полный закрытый набор до разделения на рабочие и контрольные записи. */
export async function readRecords(paths:Paths):Promise<Library> {
  try {return await load(paths);}
  catch {throw new Error('Не удалось проверить записи инженерной базы.');}
}
