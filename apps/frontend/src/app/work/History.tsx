import {useMemo} from 'react';
import {Check,ChevronDown,Clock3,Columns2,X} from 'lucide-react';
import type {CanvasProps,EventRow,Revision} from '../../live/types';
import type {conversation} from '../../live/ChatThread';
import {displayText} from '../../live/ChatText';
import {IconButton} from '../ui';

const day=new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'long'});
const clock=new Intl.DateTimeFormat('ru-RU',{hour:'2-digit',minute:'2-digit'});
export function versionDate(revision:Revision,entry?:EventRow) {
  if(entry?.kind!=='end'||entry.seq!==revision.seq||entry.jobId!==revision.jobId||entry.revisionId!==revision.id)return;
  const time=Date.parse(entry.at);
  if(Number.isFinite(time))return day.format(time)+', '+clock.format(time);
}
export function changeLabel(entry:EventRow){
  const line=entry.answer?.trim().split('\n').find(s=>s.trim());
  if(!line||/b3d|скачив|скачать|выдач/iu.test(line))return;
  return displayText(line).replace(/[*#`]+/g,'').trim();
}

type Messages=ReturnType<typeof conversation>['messages'];
// Номера версий назначены всему журналу. Отбор для чтения не меняет ни журнал, ни номера.
export function branchMessages(messages:Messages,revisions:Revision[],selected?:string){
  if(!selected||!revisions.length)return messages;
  const byId=new Map(revisions.map(r=>[r.id,r]));
  const ancestors=new Set<string>();
  let id:string|null=selected;
  while(id){
    const row=byId.get(id);
    if(!row||ancestors.has(id))return messages;
    ancestors.add(id);
    id=row.parentId;
  }
  if(ancestors.size===revisions.length)return messages;
  const shown:Messages=[],pending:Messages=[];
  for(const message of messages){
    pending.push(message);
    const end=message.kind==='reply'?message.end:undefined;
    if(end?.status!=='completed'||!end.revisionId)continue;
    if(ancestors.has(end.revisionId))shown.push(...pending);
    pending.length=0;
  }
  // Неподтверждённые команды, новые вопросы и очередь ещё не связаны с результатом.
  return shown.concat(pending);
}

export type HistoryProps=Pick<CanvasProps,'revisions'|'revisionId'|'events'|'onRevision'>;
export function History({revisions,revisionId,events,onRevision,active,toggle,compare}:HistoryProps&{
  active:boolean;toggle:()=>void;compare?:()=>void;
}){
  const history=useMemo(()=>{
    const ends=new Map(events?.filter(e=>e.kind==='end').map(e=>[e.seq,e]));
    const numbers=new Map(revisions.map((r,i)=>[r.id,i+1]));
    return revisions.map((r,i)=>{
      const end=ends.get(r.seq),date=versionDate(r,end);
      return {id:r.id,label:'Версия '+(i+1),date,change:date&&end?changeLabel(end):undefined,
        parent:r.parentId?numbers.get(r.parentId):undefined};
    }).reverse();
  },[revisions,events]);
  const current=history.find(v=>v.id===revisionId);
  const label=current?.label??'Версии';
  return <div className="scene-versions" data-menu="">
    <button className="scene-current" type="button" aria-expanded={active} onClick={toggle}
      aria-label={label} aria-description={current?.date} title={current?.date??label}>
      <Clock3 size={16}/>
      {current?.date&&<span className="scene-date">{current.date}</span>}
      <span className={current?.date?'scene-number':undefined}>{label}</span>
      <ChevronDown size={14}/>
    </button>
    {active&&<div className="lc-menu lc-editions" role="group" aria-label="История версий">
      <header><h2>История версий</h2><IconButton label="Закрыть историю" icon={<X size={15}/>} onClick={toggle}/></header>
      {history.map(v=><button type="button" key={v.id} aria-pressed={v.id===revisionId}
        onClick={()=>{toggle();if(v.id!==revisionId)onRevision(v.id)}}>
        <span><strong>{v.date??v.label}</strong>{v.date&&<small>{v.label}</small>}
          <small>{v.parent?'На основе версии '+v.parent:'Исходная модель'}</small>
          {v.change&&<small className="history-change" title={v.change}>{v.change}</small>}
        </span>
        {v.id===revisionId&&<Check size={16}/>}
      </button>)}
      {compare&&<button type="button" className="lc-compare" onClick={compare}><Columns2 size={16}/>Сравнить версии</button>}
      <p>Если изменить раннюю версию, последующие сохранятся.</p>
    </div>}
  </div>;
}
