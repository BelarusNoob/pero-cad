import { randomUUID } from 'node:crypto';
import { checkCopies, type Copy } from '../library/transfer.js';
import { ImportPartError, type makeArtifact } from '../kernel/artifact.js';
import { deliverArtifact } from '../kernel/delivery.js';
import type {GeometryReview} from '../kernel/geometry-review.js';
import {geometryFor,reviewSummary} from './geometry.js';
import {inspectDrawer,type DrawerSelection} from './drawer.js';
import type { createKernel, Program } from '../kernel/runtime/program.js';
import { KernelBuildError } from '../kernel/runtime/result.js';

type Kernel = ReturnType<typeof createKernel>;
export type Snapshot = {
  id: string;
  parentId: string | null;
  program: Program;
  copies?: Copy[];
  result: Awaited<ReturnType<Kernel>>;
  artifact: Awaited<ReturnType<typeof makeArtifact>> & {geometryReview?:GeometryReview};
};

export class WorkspaceError extends Error {
  constructor(
    readonly code: KernelBuildError['code'] | 'export' | 'missing' | 'conflict',
    message: string, readonly line?: number,
  ) {
    super(line ? 'Строка ' + line + '. ' + message : message);
    this.name='WorkspaceError';
  }
}

// structuredClone сам по себе меняет Buffer на Uint8Array.
function copy(snapshot: Snapshot): Snapshot {
  const {artifact:{b3d,glb,...details},...state}=snapshot;
  return {...structuredClone(state),artifact:{...structuredClone(details),b3d:Buffer.from(b3d),glb:Buffer.from(glb)}};
}

type Bounds = Snapshot['artifact']['scene']['bounds'];

function dimensions({min,max}: Bounds) {
  const [width,height,depth] = max.map((value,i)=>value-min[i]);
  return {width,height,depth};
}

// Сводка рассчитана по результату обратного чтения файла, включая выступающие детали.
// Проверка движения и полная проверка конструкции выполняются отдельно.
function summary({id,parentId,result,artifact}: Snapshot) {
  const {parts,slides}=artifact.readback;
  const bounds=structuredClone(parts[0].bounds);
  for(const part of parts) {
    for(let i=0;i<3;i++) {
      bounds.min[i]=Math.min(bounds.min[i],part.bounds.min[i]);
      bounds.max[i]=Math.max(bounds.max[i],part.bounds.max[i]);
    }
  }
  return {
    id,parentId,name:result.scene.name,units:'mm',bounds,dimensionsMm:dimensions(bounds),
    partCount:parts.length,partIds:parts.map(p=>p.id),slides,rotations:artifact.readback.rotations??[],issues:artifact.issues,
    geometryReview:reviewSummary(artifact),
  };
}

export class Workspace {
  #head?: Snapshot;
  #busy=false;

  constructor(
    private readonly kernel: Kernel, private readonly exporterPath: string,
    initial?: Snapshot, private readonly exporter:typeof makeArtifact=deliverArtifact,
  ) {
    if(initial) this.#head=copy(initial);
  }

  get current() { return this.#head && copy(this.#head); }

  async build(input: Partial<Program> & {base?:string;copies?:Copy[]}, signal?:AbortSignal): Promise<Snapshot> {
    signal?.throwIfAborted();
    const previous=this.#head;
    if(this.#busy || (input.base!==undefined && input.base!==previous?.id))
      throw new WorkspaceError('conflict','Проверьте текущую редакцию перед изменением.');
    const source=input.source===undefined ? previous?.program.source : input.source;
    if(!source?.trim()) throw new WorkspaceError('missing','Передайте программу построения изделия.');
    const program={source,params:structuredClone(input.params===undefined ? previous?.program.params ?? {} : input.params)};
    const copies=structuredClone(input.copies??previous?.copies);
    if(copies?.length){
      program.params.copies=copies.flatMap(c=>c.parts);
    }else if(input.copies && previous?.copies?.length && input.params===undefined)delete program.params.copies;
    this.#busy=true;
    let exporting: Snapshot['result']['scene'] | undefined;
    try {
      const result=await this.kernel(program,signal);
      signal?.throwIfAborted();
      exporting=result.scene;
      const artifact=await this.exporter(result.scene,this.exporterPath,signal);
      signal?.throwIfAborted();
      const next={id:randomUUID(),parentId:previous?.id ?? null,program,result,artifact,copies};
      if(copies?.length){
        try {artifact.issues.push(...checkCopies(copies,next));}
        catch(error) {
          throw new WorkspaceError('export',error instanceof Error?error.message:'Нарушена привязка узла.');
        }
        artifact.issues=[...new Set([...artifact.issues,...copies.flatMap(c=>c.issues)])];
      }
      const snapshot=copy(next);
      this.#head=next;
      return snapshot;
    } catch(error) {
      signal?.throwIfAborted();
      if(error instanceof WorkspaceError)throw error;
      if(exporting) throw new WorkspaceError('export', ImportPartError.diagnostic(error,exporting)
        ?? 'Не удалось записать и проверить B3D по заданной геометрии.');
      if(error instanceof KernelBuildError) throw new WorkspaceError(error.code,error.message,error.line);
      throw new WorkspaceError('runtime','Не удалось завершить изолированный расчёт.');
    } finally { this.#busy=false; }
  }

  inspect() {
    return this.#head ? structuredClone(summary(this.#head)) : {id:null,partCount:0,partIds:[]};
  }

  private selection(ids?:string[]){
    if(!this.#head)throw new WorkspaceError('missing','Сначала постройте модель.');
    const {id,artifact,result:{scene}}=this.#head;
    const source=new Map([...scene.panels,...scene.solids??[]].map(p=>[p.id,p]));
    const selected=new Set(ids);
    if(ids?.some(key=>!source.has(key)))throw new WorkspaceError('missing','Проверьте идентификаторы деталей текущей редакции.');
    const include=(keys:string[])=>!selected.size||keys.some(key=>selected.has(key));
    function describe(involved:Set<string>){
      return artifact.readback.parts.filter(p=>involved.has(p.id)).map(p=>({
        id:p.id,name:source.get(p.id)?.name,bounds:p.bounds,
      }));
    }
    return {id,review:geometryFor(artifact),include,describe};
  }

  drawer(selection:DrawerSelection){
    if(!this.#head)throw new WorkspaceError('missing','Сначала постройте модель.');
    return inspectDrawer(this.#head,selection);
  }

  motion({ids,offset=0,limit=12}:{ids?:string[];offset?:number;limit?:number}={}){
    const {id,review,include,describe}=this.selection(ids);
    const report=review.motion;
    if(!report)throw new WorkspaceError('missing','Для этой редакции нет данных проверки движения.');
    const matches=report.findings.filter(row=>include(row.partIds));
    const findings=matches.slice(offset,offset+limit);
    const relevant=new Set(findings.map(f=>f.motionId));
    const parts=describe(new Set(findings.flatMap(f=>f.partIds)));
    const motions=report.motions.filter(m=>relevant.has(m.id));
    return structuredClone({id,coverage:report.coverage,notes:report.notes,examined:report.examined,
      total:matches.length,findings,motions,parts,next:offset+limit<matches.length?offset+limit:undefined});
  }

  contacts({ids,axis,offset=0,limit=12}:{ids?:string[];axis?:'x'|'y'|'z';offset?:number;limit?:number}={}){
    const {id,review,include,describe}=this.selection(ids);
    const report=review.contacts;
    if(!report)throw new WorkspaceError('missing','Для этой редакции измерения примыканий недоступны.');
    const matches=report.pairs.filter(p=>(!axis||axis===p.axis)&&include(p.partIds));
    // Сначала показываем детали с разрывом, затем стыки. Ограничиваем их суммарное
    // число, чтобы крупная изолированная группа не повторялась с каждой страницей.
    const separate=axis?[]:[
      ...report.unconnected.map(id=>({id})),
      ...(report.islands??[]).flatMap((group,i)=>group.map(id=>({id,group:i+1}))),
    ].filter(entry=>include([entry.id]));
    const total=separate.length+matches.length;
    const detached=separate.slice(offset,offset+limit);
    const start=Math.max(offset-separate.length,0);
    const pairs=matches.slice(start,start+limit-detached.length);
    const involved=new Set([...detached.map(row=>row.id),...pairs.flatMap(p=>p.partIds)]);
    return structuredClone({id,coverage:report.coverage,notes:report.notes,examined:report.examined,
      total,pairs,detached,parts:describe(involved),
      next:offset+limit<total?offset+limit:undefined});
  }

  review({ids,offset=0,limit=12}:{ids?:string[];offset?:number;limit?:number}={}){
    const {id,review:{findings,coverage:status,notes,examined},include,describe}=this.selection(ids);
    const coverage={coverage:status,notes,examined};
    const matches=findings.filter(f=>include(f.partIds));
    const page=matches.slice(offset,offset+limit);
    const parts=describe(new Set(page.flatMap(f=>f.partIds)));
    return structuredClone({id,...coverage,total:matches.length,findings:page,parts,
      next:offset+page.length<matches.length?offset+page.length:undefined});
  }

  measure(ids?: string[]) {
    if(!this.#head) throw new WorkspaceError('missing','Сначала постройте модель.');
    const {result:{scene},artifact}=this.#head;
    const source=new Map([...scene.panels,...scene.solids ?? []].map(part=>[part.id,part]));
    const selected=new Set(ids);
    if(ids?.some(id=>!source.has(id))) throw new WorkspaceError('missing','Проверьте идентификаторы деталей текущей редакции.');
    const parts=artifact.readback.parts.filter(p=>!selected.size || selected.has(p.id)).map(p=>{
      const item=source.get(p.id)!;
      const {name,moduleId,materialId,groupId}=item;
      return {
        id:p.id,name,moduleId,groupId,materialId,bounds:p.bounds,dimensionsMm:dimensions(p.bounds),
        thickness:p.thickness,cuts:p.cuts,edges:p.edges,
        grain:'plane'in item?item.grain:undefined,
        bend:p.bend && {center:p.bend.center,outerRadius:p.bend.outerRadius,arcDegrees:p.bend.arcDegrees},
        turned:p.turned && {axis:p.turned.axis,origin:p.turned.origin,outerRadius:p.turned.outerRadius},
      };
    });
    return structuredClone({...summary(this.#head),materials:scene.materials,parts});
  }
}
