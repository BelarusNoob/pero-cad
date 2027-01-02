import type { Pool, PoolClient } from 'pg';
import type { Library } from '../library/tools.js';
import type { Reference } from '../library/references.js';
import type { AssignedProvider, Profile, SecretResolver } from '../provider/types.js';
import { createProvider } from '../provider/agent.js';
import { createKernel, type KernelProfile, type prepareKernel } from '../kernel/runtime/program.js';
import { UsageLedger } from '../usage/ledger.js';
import { DesignSession } from './session.js';
import { reconcileInterrupted } from './recover.js';
import { SessionArchive } from './archive.js';
import { SessionJournal, type SessionKey } from './journal.js';
import { Workspace } from './workspace.js';
import { downloadFile } from '../kernel/delivery.js';

type ChargeEvent={
  kind?:unknown;
  id?:unknown;
  jobId?:unknown;
  status?:unknown;
  revisionId?:unknown;
  baseRevisionId?:unknown;
};

/** До ответа на вопросы оплаченная работа относится к изделию. Привязка появляется при выдаче редакции. */
export function revisionCharges(entries:readonly ChargeEvent[]){
  const result=new Map<string,string>();
  const pending:string[]=[];
  const forks=new Set<string>();
  for(const entry of entries){
    if(entry.kind==='input' && typeof entry.id==='string' && entry.baseRevisionId)forks.add(entry.id);
    // Вкладка может подготовить ответвление до того, как предыдущий ход закончил задавать вопросы.
    if(entry.kind==='start' && typeof entry.id==='string' && forks.has(entry.id))pending.length=0;
    if(entry.kind!=='end' || typeof entry.jobId!=='string')continue;
    if(entry.status==='questions'){
      pending.push(entry.jobId);
      continue;
    }
    if(entry.status==='completed' && typeof entry.revisionId==='string'){
      for(const job of pending)result.set(job,entry.revisionId);
      result.set(entry.jobId,entry.revisionId);
    }
    pending.length=0;
  }
  return result;
}

export type StudioStorage={
  pool:Pool;
  privateArchive:string;
  exporter:string;
};

export type StudioBackend=StudioStorage & {
  kernel:KernelProfile | ReturnType<typeof prepareKernel>;
  mayRun?:(scope:SessionKey,userId:string)=>Promise<boolean>;
  library?:Library;
  references?:readonly Reference[];
} & ({providerFor:(workspaceId:string,userId:string,id:string)=>AssignedProvider} | {
  resolveProfile:(workspaceId:string,userId:string,id:string)=>Profile;
  resolver:SecretResolver;
  tariffAtCall?:(now:Date)=>NonNullable<Profile['tariff']>;
  fetchImpl?:typeof fetch;
});

function delivery(session:DesignSession,exporter:string){
  return async (revision:string,signal?:AbortSignal)=>{
    if(!revision)throw new Error('Выберите редакцию изделия.');
    const {snapshot}=await session.restore(revision);
    if(!snapshot)throw new Error('У редакции нет сохранённой модели.');
    return downloadFile(snapshot,exporter,signal);
  };
}

/** Веб-процесс работает только с журналом и файлами. Настройки ВМ и провайдера здесь не используются. */
export function openStoredItem(scope:SessionKey,storage:StudioStorage,client?:PoolClient) {
  const session=new DesignSession(scope,{
    journal:new SessionJournal(client??storage.pool),archive:new SessionArchive(storage.privateArchive),
  });
  const commands:Omit<DesignSession,'work'|'interruptLostWorker'>=session;
  return {session:commands,download:delivery(session,storage.exporter)};
}

/** Отдельный работник использует для журнала то же соединение, на котором удерживается блокировка. */
export function openItem(scope:SessionKey,backend:StudioBackend,client?:PoolClient){
  const key={...scope};
  const ledger=new UsageLedger(backend.pool);
  const journal=new SessionJournal(client??backend.pool);
  const archive=new SessionArchive(backend.privateArchive);
  const session=new DesignSession(key,{
    journal,archive,library:backend.library,references:backend.references,mayRun:backend.mayRun,
    workspace:previous=>new Workspace(
      'calculate' in backend.kernel ? backend.kernel.calculate : createKernel(backend.kernel),
      backend.exporter,previous),
    provider:job=>createProvider({
      ledger,...('providerFor' in backend?backend.providerFor(key.workspaceId,job.userId,job.profile):{
        resolver:backend.resolver,fetchImpl:backend.fetchImpl,tariffAtCall:backend.tariffAtCall,
        profile:backend.resolveProfile(key.workspaceId,job.userId,job.profile),
      }),
      task:{...key,userId:job.userId,jobId:job.jobId,operation:job.operation,role:'designer',revisionId:null},
    }),
  });
  async function reconcile(){
    const events=await journal.read(key);
    await reconcileInterrupted(ledger,key,events);
    const links=revisionCharges(events.map(row=>row.event));
    const missing=new Set((await ledger.list(key.workspaceId,{itemId:key.itemId}))
      .filter(attempt=>attempt.revisionId===null).map(attempt=>attempt.jobId));
    for(const [job,revision] of links)if(missing.has(job))
      await ledger.linkRevision(key.workspaceId,job,key.itemId,revision);
  }
  // Повторная сверка после сбоя не требует повторения запроса или перерасчёта.
  async function work(signal?:AbortSignal){
    try {await session.work(signal);}
    finally {await reconcile();}
  }
  return {session,work,reconcile,download:delivery(session,backend.exporter)};
}
