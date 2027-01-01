import {isDeepStrictEqual} from 'node:util';
import type {SessionArchive,TrialFile} from '../agent/archive.js';
import {mountHistory} from '../agent/finish-history.js';
import type {Entry,SessionKey} from '../agent/journal.js';
import {readProviderIssue} from '../provider/issue.js';

type Event=Entry['event'];
export function providerPause(e:Event){
  return e.kind==='end'&&e.status==='failed'&&e.providerPaused===true&&!e.discardPending&&
    e.ref===undefined&&e.revisionId===undefined&&e.hasAssembly===undefined&&!!readProviderIssue(e.issue);
}

function layer(file:TrialFile){
  return 'hardware'in file?['hardware','mount_hardware']:'joints'in file?['joints','join_panels']:['runners','assess_runner'];
}

// Сама запись об отказе не подтверждает выдачу. Проверяем последнюю рабочую точку,
// успешный вызов до неё и сохранённый результат ровно этого инструмента.
async function checkpoint(archive:SessionArchive,scope:SessionKey,events:Entry[],trial:TrialFile){
  const end=events.at(-1)!.event;
  const point=events.filter(r=>r.event.kind==='checkpoint').at(-1);
  const [stage,tool]=layer(trial);
  if(!point||point.seq!==end.recoverySeq||point.event.revisionId!==trial.revisionId||
    point.event.stage!==stage||typeof point.event.ref!=='string'||point.event.ref===end.recoveryRef)return false;
  const calls=events.filter(({event:e,seq})=>e.kind==='progress'&&seq<point.seq&&
    e.activity&&typeof e.activity==='object'&&'type'in e.activity&&e.activity.type==='tool_end'&&
    'tool'in e.activity&&e.activity.tool===tool&&'id'in e.activity&&e.activity.id===trial.callId&&
    'ok'in e.activity&&e.activity.ok===true);
  if(calls.length!==1)return false;
  const data=await archive.load(scope,point.event.ref).catch(()=>undefined);
  return data?.snapshot?.id===trial.revisionId&&isDeepStrictEqual(data.trial,trial);
}

async function resumed(archive:SessionArchive,scope:SessionKey,log:Entry[],initial:Entry,target:Entry,trial:TrialFile){
  let previous=initial.event;
  let active:string|undefined;
  const inputs=new Map<unknown,Event>();
  for(const {seq,event:e} of log){
    if(seq<=initial.seq)continue;
    if(seq>target.seq||e.discardPending||e.kind==='stop'||e.kind==='checkpoint')return false;
    if(e.kind==='input'&&!e.join){
      if(inputs.has(e.id))return false;
      inputs.set(e.id,e);
    }
    if(e.kind==='start'){
      const input=inputs.get(e.id);
      if(active||e.cancelled||typeof e.jobId!=='string'||!input||input.baseRevisionId!==undefined||
        input.baseJobId!==undefined)return false;
      if(previous.status==='failed'){
        if(input.resumeJobId!==previous.jobId||input.mode!=='now')return false;
      }else if(input.resumeJobId!==undefined)return false;
      if(seq===target.seq)return e.jobId===target.event.jobId;
      active=e.jobId;
    }
    if(e.kind!=='end')continue;
    if(!active||active!==e.jobId||e.heldJobId!==initial.event.jobId||e.assemblyCleared||e.mountPending)return false;
    const paused=providerPause(e);
    if(paused?e.recoverySeq!==initial.event.recoverySeq||e.recoveryRevisionId!==trial.revisionId:
      e.status!=='questions'||e.revisionId!==trial.revisionId)return false;
    const ref=paused?e.recoveryRef:e.ref;
    if(typeof ref!=='string')return false;
    const data=await archive.load(scope,ref).catch(()=>undefined);
    if(data?.snapshot?.id!==trial.revisionId||!isDeepStrictEqual(data.trial,trial))return false;
    active=undefined;
    previous=e;
    inputs.clear();
  }
  return false;
}

// При продолжении без правок файл должен быть тем же. Для дооснащения
// подтверждение унаследованной части дополнительно проверяет inheritCalls.
export async function assemblySource(archive:SessionArchive,scope:SessionKey,log:Entry[],job:string,
  target:Entry,file:TrialFile,mode:'held'|'carried'){
  const events=log.filter(r=>r.seq<target.seq&&r.event.jobId===job);
  const last=events.at(-1),end=last?.event;
  if(!last||end?.kind!=='end'||end.discardPending)return;
  const paused=providerPause(end);
  if(end.status==='completed'){
    if(mode!=='carried')return;
  }else if((!paused&&end.status!=='questions')||end.heldJobId!==job||events[0]?.event.kind!=='start')return;
  const ref=paused?end.recoveryRef:end.ref;
  if(typeof ref!=='string'||(paused?end.recoveryRevisionId:end.revisionId)!==file.revisionId)return;
  const source=await archive.load(scope,ref).catch(()=>undefined);
  const prior=source?.trial;
  if(!prior||prior.revisionId!==file.revisionId||prior.sourceSha!==file.sourceSha||
      mode==='held'&&!isDeepStrictEqual(prior,file))return;
  if(paused){
    if(events.slice(1,-1).some(({event:e})=>e.kind!=='progress'&&e.kind!=='checkpoint')||
      !await checkpoint(archive,scope,events,prior))return;
    const [,tool]=layer(prior);
    if(!mountHistory(source.history).some(m=>m.role==='toolResult'&&m.toolName===tool&&
      m.toolCallId===prior.callId&&!m.isError))return;
    if(!await resumed(archive,scope,log,last,target,prior))return;
  }
  return {events,trial:prior};
}
