import type { EventRow, Input, Revision } from './types.js';

type Envelope={content:string;body:string};
// После потери HTTP-ответа новый статус задания не должен менять повторяемую команду.
export function prepareSend(request:{input:Input;mode:'now'|'queue';profile:string;resumeJobId?:string},
  base:()=>string|undefined,previous?:Envelope):Envelope{
  const {resumeJobId:_,...original}=request;
  const content=JSON.stringify(original);
  if(previous?.content===content)return previous;
  return {content,body:JSON.stringify({id:crypto.randomUUID(),...request,baseRevisionId:base()})};
}

export function mergeUpdates(previous:EventRow[],rows:EventRow[]){
  let cursor=previous.at(-1)?.seq??0;
  const fresh:EventRow[]=[];
  for(const entry of rows){
    if(entry.seq<=cursor)continue;
    if(entry.seq!==cursor+1)throw new Error('В истории не хватает событий. Повторяем загрузку.');
    cursor=entry.seq;
    fresh.push(entry);
  }
  return fresh.length?[...previous,...fresh]:previous;
}

export function parentToSend(versions:Revision[],selected?:string,events:EventRow[]=[]){
  if(selected && !versions.some(v=>v.id===selected))throw new Error('Выберите доступную редакцию.');
  const current=events.slice().reverse().find(e=>e.kind==='start');
  const end=events.slice().reverse().find(e=>e.kind==='end' && e.jobId===current?.jobId);
  if(current && (!end || end.status==='questions')){
    const input=events.find(e=>e.kind==='input' && e.id===current.id);
    if(input?.baseRevisionId===selected)return;
  }
  return selected===versions.at(-1)?.id?undefined:selected;
}
