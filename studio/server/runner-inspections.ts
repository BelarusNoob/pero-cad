import type {SessionArchive,TrialFile} from '../agent/archive.js';
import type {Entry,SessionKey} from '../agent/journal.js';
import {fittedRunner,inspectedSites} from '../agent/runner-proof.js';

// Редакцию, выданную до подключения карт замеров, можно осмотреть позже.
// В журнале нужен завершённый ответ по этой выдаче без нового монтажа.
// Возвращаем первый подтверждённый замер. Ничего не дописываем в старый
// архив, не создаём права на скачивание и не переносим данные по revisionId.
export async function laterRunnerInspection(archive:Pick<SessionArchive,'load'>,scope:SessionKey,
  log:readonly Entry[],jobId:string,file:TrialFile){
  if(!fittedRunner(file))return;
  let issued=false;
  const calls=new Map<string,Set<string>>();
  for(const {event:e} of log){
    if(!issued){
      issued=e.kind==='end'&&e.jobId===jobId&&e.status==='completed'&&e.revisionId===file.revisionId;
      continue;
    }
    const job=e.jobId;
    if(typeof job!=='string'||job===jobId)continue;
    if(e.kind==='start'){
      calls.set(job,new Set());
      continue;
    }
    const ids=calls.get(job);
    if(!ids)continue;
    if(e.kind==='progress'){
      const a=e.activity as Record<string,unknown>|undefined;
      if(a?.type==='tool_end'&&a.tool==='inspect_runner_mounts'&&a.ok===true&&typeof a.id==='string'&&a.id)ids.add(a.id);
    }
    if(e.kind!=='end')continue;
    calls.delete(job);
    if(!ids.size||e.status!=='completed'||e.revisionId!==file.revisionId||e.carriedJobId!==jobId||
       e.hasAssembly||e.mountPending||e.assemblyCleared||typeof e.ref!=='string')continue;
    const data=await archive.load(scope,e.ref).catch(()=>undefined);
    if(!data?.snapshot||data.trial||data.snapshot.id!==file.revisionId||data.snapshot.artifact.hashes.b3d!==file.sourceSha)continue;
    for(const id of ids){
      const sites=inspectedSites(data.history,id,file);
      if(sites)return sites;
    }
  }
}
