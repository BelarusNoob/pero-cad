import {acceptCheckpoint,type Checkpoint,type WorkingView} from './assembly.js';
import type {EventRow,CaptureView,Input,RecoveryPhase} from './types.js';
import type {ScreenContext} from '../../../../studio/agent/screen-types.js';
import {prepareSend} from './state.js';

type Origin={revisionId:string;jobId?:string};
export type Recovery={
  phase:RecoveryPhase;jobId:string;turnSeq:number;messageId?:string;
  checkpoint?:Checkpoint;held?:Checkpoint;origin?:Origin;
};

// Пауза относится к конкретному ходу. Только подтверждённое продолжение
// наследует его рабочий вид. Очередь и самостоятельная новая ветка его не получают.
export function recoveryFor(events:EventRow[],pausedJobId:string|undefined,active:boolean):Recovery|undefined{
  if(!active&&!pausedJobId)return;
  const inputs=new Map<string,EventRow>();
  const points=new Map<number,Checkpoint>();
  let origin:Origin|undefined,visible:Origin|undefined,flow:Recovery|undefined;
  let run:string|undefined;
  for(const entry of events){
    const {id,jobId,revisionId,seq,stage}=entry;
    if(entry.kind==='input'&&id){
      inputs.set(id,entry);
      if(flow?.phase==='paused'&&entry.resumeJobId===flow.jobId&&entry.mode==='now'&&
        !entry.join&&!entry.baseJobId&&!entry.baseRevisionId){
        flow={...flow,phase:'waiting',messageId:id};
      }
    }else if(entry.kind==='start'){
      const input=id?inputs.get(id):undefined;
      const prior=flow?.phase==='waiting'&&flow.messageId===id?flow:undefined;
      run=input?jobId:undefined;
      origin=input?.baseRevisionId?{revisionId:input.baseRevisionId,jobId:input.baseJobId}:prior?.origin??visible;
      points.clear();
      if(prior?.checkpoint)points.set(prior.checkpoint.checkpointSeq,prior.checkpoint);
      flow=prior&&run?{...prior,phase:'active',jobId:run,turnSeq:seq,held:prior.checkpoint}:undefined;
    }else if(entry.kind==='checkpoint'&&run&&jobId===run&&revisionId&&stage&&
      ['shape','runners','joints','hardware'].includes(stage)){
      const point={jobId,revisionId,stage,checkpointSeq:seq};
      points.set(seq,point);
      if(flow?.phase==='active')flow={...flow,checkpoint:point};
    }else if(entry.kind==='stop'&&jobId===run){
      flow=undefined;
      run=undefined;
    }else if(entry.kind==='end'){
      if(entry.discardPending)visible=flow?.origin??visible;
      else if(entry.status==='completed'&&revisionId)
        visible={revisionId,jobId:entry.hasAssembly?jobId:entry.assemblyJobId};
      else if(entry.status==='questions')visible=entry.assemblyJobId&&revisionId?
        {revisionId,jobId:entry.assemblyJobId}:origin??visible;
      flow=undefined;
      if(jobId&&entry.status==='failed'&&entry.providerPaused===true&&!entry.discardPending){
        // Последним мог отображаться незаконченный монтаж. Устойчивый этап
        // задаёт журнал, только из этого хода или из унаследованной точки.
        const checkpoint=entry.recoverySeq===undefined?undefined:points.get(entry.recoverySeq);
        const valid=run===jobId&&!entry.recoveryBlocked&&(entry.recoverySeq===undefined||!!checkpoint);
        flow={phase:valid?'paused':'blocked',jobId,turnSeq:seq,origin,checkpoint:valid?checkpoint:undefined};
      }
      run=undefined;
    }
  }
  if(!flow)return;
  if(pausedJobId){
    if(flow.jobId!==pausedJobId)return {phase:'blocked',jobId:pausedJobId,turnSeq:flow.turnSeq};
    if(flow.phase!=='paused')return {phase:'blocked',jobId:pausedJobId,turnSeq:flow.turnSeq,origin:flow.origin};
    // POST уже подтверждён, но следующий опрос ещё не принёс input/start.
    return active?{...flow,phase:'waiting'}:flow;
  }
  return flow.phase==='waiting'||flow.phase==='active'?flow:undefined;
}

export function recoveryScreen(flow:Recovery|undefined,working?:WorkingView,capture?:CaptureView):ScreenContext|undefined{
  if(!flow?.checkpoint||!acceptCheckpoint(working,flow.checkpoint))return;
  return {source:'working',jobId:working.jobId,revisionId:working.revisionId,checkpointSeq:working.checkpointSeq,
    turnSeq:flow.turnSeq,sha256:working.sha256,frame:capture?.(working)};
}

export function resumeRequest(events:EventRow[],pausedJobId:string,input:Input,profile:string,
  options:{working?:WorkingView;capture?:CaptureView;previous?:ReturnType<typeof prepareSend>}={}){
  const flow=recoveryFor(events,pausedJobId,false);
  if(flow?.phase!=='paused')throw Error('Состояние задания изменилось. Обновите изделие.');
  const saved=options.previous;
  const previous=saved?.resumeJobId===pausedJobId&&!saved.baseRevisionId&&!saved.baseJobId?saved:undefined;
  return prepareSend({input,mode:'now',profile,resumeJobId:pausedJobId},()=>undefined,previous,
    ()=>recoveryScreen(flow,options.working,options.capture));
}
