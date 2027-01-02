import type { Activity, EventRow } from './types';

type Action = { id?:string; tool?:string; label: string; ok?: boolean; durationMs?: number };
export type Reply = {
  kind: 'reply';
  seq: number;
  jobId: string;
  steps: Action[];
  text: string;
  stopping: boolean;
  runnerMeasurements?: boolean;
  jointAssembly?:boolean;
  measurementJobId?:string;
  end?: EventRow;
  imageId?: string;
};
type Message = Reply | {kind:'user';seq:number;event:EventRow; queued:boolean};

// Уточнение принадлежит текущему ходу, а запрос из очереди показываем
// непосредственно перед его ответом. Фото в очереди не подменяет активный эскиз.
export function conversation(events: EventRow[]) {
  const versions = new Map<string,number>();
  const revisionImages = new Map<string, string | undefined>();
  const started = new Set(events.filter(e => e.kind === 'start').map(e => e.id));
  const jobs = new Map<string, Reply>();
  const assessed = new Set<string>();
  const joined = new Set<string>();
  const inspections=new Map<string,boolean>();
  const issued=new Map<string,string>();
  const runnerInspections=new Map<string,number>();
  const deferred = new Map<string,EventRow>();
  const queued: Message[] = [];
  const messages: Message[] = [];
  let imageId: string | undefined;
  let previousImageId: string | undefined;
  let waiting: number | undefined;
  function showUser(event:EventRow) {
    if(event.input?.images?.length) imageId=event.id;
    messages.push({kind:'user',seq:event.seq,event,queued:false});
    waiting=undefined;
  }
  for(const event of events) {
    const {seq,jobId}=event;
    if(event.kind==='input'){
      if(event.id && started.has(event.id))deferred.set(event.id,event);
      else if(event.mode==='queue' || ((event.baseRevisionId || event.join===null) && jobs.size))
        queued.push({kind:'user',seq,event,queued:true});
      else showUser(event);
      continue;
    }
    if(!jobId)continue;
    if(event.kind==='start'){
      inspections.set(jobId,false);
      const input=event.id?deferred.get(event.id):undefined;
      // Базовая редакция выбирается в момент начала работы. Новое фото
      // пользователя, если оно есть, затем заменит унаследованное.
      previousImageId=imageId;
      if(input?.baseRevisionId)imageId=revisionImages.get(input.baseRevisionId);
      if(input)showUser(input);
      waiting=undefined;
    }
    let reply=jobs.get(jobId);
    if(!reply){
      reply={kind:'reply',seq,jobId,steps:[],text:'',stopping:false};
      jobs.set(jobId,reply);
    }
    switch(event.kind){
      case 'progress':
        if(event.activity?.type==='tool_end'&&event.activity.tool==='inspect_runner_mounts'&&
           event.activity.id&&event.activity.ok===true&&inspections.has(jobId))inspections.set(jobId,true);
        if(event.activity?.type==='tool_end' && event.activity.tool==='assess_runner' && event.activity.ok)assessed.add(jobId);
        if(event.activity?.type==='tool_end' && (event.activity.tool==='join_panels'||event.activity.tool==='mount_hardware') && event.activity.ok)joined.add(jobId);
        record(reply,event.activity);
        break;
      case 'stop':
        reply.stopping=true;
        inspections.delete(jobId);
        break;
      case 'end':
        if(event.discardPending){
          for(const row of queued)if(row.kind==='user')messages.push({...row,queued:false});
          queued.length=0;
        }
        if(assessed.delete(jobId) && event.status==='completed' && event.revisionId)reply.runnerMeasurements=true;
        // После уточнения сборка может быть выдана без нового вызова монтажа.
        if((joined.delete(jobId)||event.hasAssembly&&!reply.runnerMeasurements) &&
          event.status==='completed' && event.revisionId)reply.jointAssembly=true;
        // У повторного осмотра нет нового файла. Сама беседа сохраняет свой
        // jobId, а отчёт и выбор 3D принадлежат конкретной прежней выдаче.
        if(event.status==='completed'&&event.revisionId&&!event.assemblyCleared&&!event.mountPending){
          const source=event.assemblyJobId;
          if(!source&&(event.hasAssembly||event.hasAssembly===undefined&&(reply.runnerMeasurements||reply.jointAssembly)))
            issued.set(jobId,event.revisionId);
          if(inspections.get(jobId)&&!event.hasAssembly&&source&&source!==jobId&&issued.get(source)===event.revisionId){
            reply.measurementJobId=source;
            reply.jointAssembly=true;
            runnerInspections.set(source,seq);
          }
        }
        inspections.delete(jobId);
        reply.end=event;
        reply.imageId=imageId;
        messages.push(reply);
        jobs.delete(jobId);
        if(event.status==='questions')waiting=seq;
        if(event.status==='cancelled')imageId=previousImageId;
        if(event.status==='completed' && event.revisionId && !versions.has(event.revisionId)){
          // Вопросы и обсуждение уже созданной сборки не меняют её исходное фото.
          versions.set(event.revisionId,versions.size+1);
          revisionImages.set(event.revisionId,imageId);
        }
        break;
    }
  }
  messages.push(...jobs.values(),...queued);
  return {messages,versions,waiting,activeImageId:imageId,runnerInspections};
}

function record(reply: Reply, activity?: Activity) {
  switch(activity?.type) {
    case 'turn':
      reply.text = '';
      break;
    case 'text':
      reply.text += activity.delta ?? '';
      break;
    case 'tool_start':
      reply.steps.push({id:activity.id,tool:activity.tool,label:activity.label || 'Работа с моделью'});
      break;
    case 'tool_end': {
      // Сверки монтажа завершаются внутри правки отделки.
      // В старом журнале вызовы без идентификатора шли по одному.
      for(let i=reply.steps.length-1;i>=0;i--){
        const step=reply.steps[i];
        if(step.ok!==undefined||step.id!==activity.id)continue;
        step.ok=!!activity.ok;
        step.durationMs=activity.durationMs;
        break;
      }
      break;
    }
  }
}
