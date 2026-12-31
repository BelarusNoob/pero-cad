import type { StudioBackend } from '../agent/service.js';
import { prepareKernel } from '../kernel/runtime/program.js';
import { teamMayRun, type TeamRoster } from './access.js';
import { dispatchOne } from './dispatch.js';

type Settings={
  workspaceId:string;
  backend:StudioBackend;
  prewarm?:boolean;
  signal:AbortSignal;
  onReport?:()=>Promise<void>;
  onError?:(category:'dispatch'|'report')=>void;
} & ({team:TeamRoster;userId?:never}|{team?:never;userId:string});

function pause(ms:number,signal:AbortSignal){
  return new Promise<void>(resolve=>{
    if(signal.aborted)return resolve();
    const timer=setTimeout(done,ms);
    function done(){
      clearTimeout(timer);
      signal.removeEventListener('abort',done);
      resolve();
    }
    signal.addEventListener('abort',done,{once:true});
  });
}

/** Один цикл на исполнителя. Ключи и профиль ВМ передаёт сервер при запуске процесса. */
export async function runStudioWorker(config:Settings):Promise<void>{
  const {workspaceId,backend,team,userId,signal}=config;
  if(!workspaceId.trim() || (!team && !userId?.trim()))throw Error('Не указан исполнитель студии.');
  const secured:StudioBackend={...backend,mayRun:team
    ?teamMayRun(backend.pool,workspaceId,team,backend.mayRun)
    :async(scope,author)=>scope.workspaceId===workspaceId && author===userId &&
      (!backend.mayRun || await backend.mayRun(scope,author))};
  if(signal.aborted)return;
  const local=config.prewarm?prepareKernel(backend.kernel):undefined;
  if(local)secured.kernel=local;
  try{
    await serve(workspaceId,secured,signal,config);
  }finally{
    await local?.close();
  }
}

async function serve(workspaceId:string,secured:StudioBackend,signal:AbortSignal,config:Settings){
  while(!signal.aborted){
    let stage:'dispatch'|'report'='dispatch';
    try{
      const processed=await dispatchOne(workspaceId,secured,signal);
      if(!processed)await pause(500,signal);
      else if(!signal.aborted){
        stage='report';
        await config.onReport?.();
      }
    }catch{
      if(signal.aborted)return;
      // Подробности внутреннего исключения могут содержать адрес хранилища или текст заказа.
      config.onError?.(stage);
      await pause(1000,signal);
    }
  }
}
