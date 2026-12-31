import type {HardwareMotionReview} from '../kernel/hardware-motion.js';
import {MotionQueue} from '../server/geometry-queue.js';
import type {Workspace} from './workspace.js';
import type {viewTools} from './view-tool.js';

type Selection=ReturnType<typeof viewTools>['select'];
type Query={ids?:string[];offset?:number;limit?:number;sha256?:string;source?:'assembly'|'sketch'|'calculation'};

export function hardwarePage(report:HardwareMotionReview,selected:Set<string>,offset:number,limit:number,moving:boolean){
  const priority={travel:0,closed:1,mechanism:2,seat:3};
  const order=(f:HardwareMotionReview['findings'][number])=>f.beforeDrilling?4:priority[f.kind];
  const all=report.findings.filter(row=>(moving||row.fraction===0&&row.motionId===undefined)&&
    (!selected.size||row.partIds.some(id=>selected.has(id)))).sort((a,b)=>order(a)-order(b));
  const findings=all.slice(offset,offset+limit);
  const keys=new Set(findings.flatMap(item=>item.partIds));
  const parts=report.parts.filter(p=>keys.has(p.id));
  const next=offset+limit<all.length?offset+limit:undefined;
  return {...report,parts,findings,next,total:all.length,
    obstacles:all.filter(f=>!f.beforeDrilling&&(f.kind==='travel'||f.kind==='closed')).length};
}

// Вся серия измерений одного диалога использует ту же выдачу, что и render_view.
// Панели и заготовки проверены при построении. Отдельно считаются пары,
// содержащие покупную деталь, включая принадлежность к неподвижной опоре.
export function assemblyReview(space:Workspace,select:Selection){
  let queue:MotionQueue|undefined;
  return async(moving:boolean,query:Query,signal?:AbortSignal)=>{
    signal?.throwIfAborted();
    const {ids,offset=0,limit=12,source,sha256}=query;
    const base=(keys?:string[])=>moving?space.motion({ids:keys,offset,limit}):space.review({ids:keys,offset,limit});
    const snapshot=space.current;
    if(!snapshot)return base(ids);
    const {file,artifact,facts}=select(snapshot,source,sha256);
    if(!file)return {...base(ids),...facts};
    const panels=new Map([...artifact.scene.panels,...artifact.scene.solids??[]].map(p=>[p.id,p.sourcePartId]));
    const pieces=new Set(artifact.scene.previewParts?.map(p=>p.id));
    const native=new Set<string>(),program=new Set<string>();
    const originals=new Map([...panels].flatMap(([key,id])=>id?[[id,key] as const]:[]));
    for(const id of ids??[]){
      if(originals.has(id)){
        native.add(originals.get(id)!);
        program.add(id);
      }else if(panels.has(id)||pieces.has(id)){
        native.add(id);
        const parent=panels.get(id);
        if(parent)program.add(parent);
      }else throw Error('Уточните ID детали в показанной сборке.');
    }
    const structure=native.size&&!program.size?{id:snapshot.id,coverage:'checked' as const,examined:0,
      notes:[],parts:[],findings:[],total:0,next:undefined}:base([...program]);
    const measured=await (queue??=new MotionQueue()).get(file,signal);
    signal?.throwIfAborted();
    const latest=space.current;
    if(latest?.id!==snapshot.id||select(latest,source,file.sha256).hash!==file.sha256)
      throw Error('Во время проверки изменилась редакция. Повторите измерение.');
    const hardware=hardwarePage(measured,native,offset,limit,moving);
    const normal=structure.coverage==='checked'&&hardware.coverage==='checked';
    const none=structure.coverage==='unavailable'&&hardware.coverage==='unavailable';
    return {...structure,...facts,hardware,coverage:normal?'checked':none?'unavailable':'partial',
      panelCoverage:structure.coverage,...(source==='calculation'&&{calculation:true}),
      next:structure.next??hardware.next};
  };
}
