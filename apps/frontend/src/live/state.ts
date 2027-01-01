import type { EventRow, Input, Revision } from './types.js';
import type {ScreenContext} from '../../../../studio/agent/screen-types.js';

type Envelope={id:string;content:string;body:string;baseRevisionId?:string;baseJobId?:string;resumeJobId?:string};
type Source={baseRevisionId:string;baseJobId:string};
// После потери HTTP-ответа новый статус задания не должен менять повторяемую команду.
export function prepareSend(request:{input:Input;mode:'now'|'queue';profile:string;resumeJobId?:string},
  base:()=>string|Source|undefined,previous?:Envelope,capture?:()=>ScreenContext|undefined):Envelope{
  const {resumeJobId:_,...original}=request;
  const content=JSON.stringify(original);
  if(previous?.content===content)return previous;
  const screen=capture?.();
  const source=screen?.source==='working'?undefined:base();
  const link=typeof source==='string'?{baseRevisionId:source}:source;
  const id=crypto.randomUUID();
  const payload={id,...request,...link,screen};
  let body=JSON.stringify(payload);
  const maxBytes=64*1024*1024;
  if(screen?.frame?.jpeg && new Blob([body]).size>maxBytes){
    const {jpeg:_,...frame}=screen.frame;
    body=JSON.stringify({...payload,screen:{...screen,frame}});
  }
  if(body.length>maxBytes/3 && new Blob([body]).size>maxBytes)
    throw Error('Сообщение с вложениями превышает 64 МиБ. Уменьшите изображения и повторите отправку.');
  return {id,content,...link,body,...(request.resumeJobId&&{resumeJobId:request.resumeJobId})};
}

type FollowRoute={itemId:string;userId?:string;revisionId?:string;jobId?:string};

// Состояние вкладки не входит в ссылку. При перезагрузке продолжаем только
// конкретное сообщение этого пользователя, даже если на странице уже есть
// параметры ранее открытой редакции и варианта сборки.
export function followMarker(route:FollowRoute,events:EventRow[],following:boolean|string){
  if(!following)return null;
  const last=events.slice().reverse().find(e=>e.kind==='start'||e.kind==='end'||e.kind==='stop');
  const messageId=typeof following==='string'?following:last?.kind==='start'?last.id:undefined;
  return messageId?{studioFollow:{...route,messageId}}:null;
}
export function recoverFollow(state:unknown,route:FollowRoute,events:EventRow[]){
  const marker=(state as ReturnType<typeof followMarker>|undefined)?.studioFollow;
  if(!marker||marker.itemId!==route.itemId||marker.userId!==route.userId||
     marker.revisionId!==route.revisionId||marker.jobId!==route.jobId)return;
  return events.find(e=>e.kind==='input'&&e.id===marker.messageId)?.id;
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

export function parentToSend(versions:Revision[],selected?:string,events:EventRow[]=[],manualSketch=false){
  if(selected && !versions.some(v=>v.id===selected))throw new Error('Выберите доступную редакцию.');
  const current=events.slice().reverse().find(e=>e.kind==='start');
  const end=events.slice().reverse().find(e=>e.kind==='end' && e.jobId===current?.jobId);
  if(current && (!end || end.status==='questions'||end.status==='unknown')){
    const input=events.find(e=>e.kind==='input' && e.id===current.id);
    if(input?.baseRevisionId===selected&&!input?.baseJobId)return;
    if(!input?.baseRevisionId&&selected===versions.at(-1)?.id)return;
  }
  return !manualSketch&&selected===versions.at(-1)?.id?undefined:selected;
}
