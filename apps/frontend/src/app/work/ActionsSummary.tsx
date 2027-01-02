import {Check,ChevronRight,Clock3,LoaderCircle,TriangleAlert} from 'lucide-react';
import type {Reply} from '../../live/ChatThread';
import {displayText} from '../../live/ChatText';

export function ActionsSummary({reply}:{reply:Reply}){
  const current=reply.steps.at(-1);
  const title=reply.stopping?'Останавливаю работу':current&&current.ok===undefined?
    current.label:current?'Проверяю результат':'Изучаю задание';
  const actions=[...new Set(reply.steps.map(step=>displayText(step.label)))];
  return <>
    {!reply.end&&<div role="status" className="lc-working"><LoaderCircle size={16}/>{displayText(title)}</div>}
    {actions.length>0&&<details className="lc-actions">
      <summary><span>{actions.slice(0,2).join(', ')}{actions.length>2?' и ещё '+(actions.length-2):''}</span>
        <ChevronRight size={14} aria-hidden="true"/></summary>
      {reply.steps.map(({label,ok,durationMs},i)=><div key={i}>
        {ok?<Check size={14} aria-label="Выполнено"/>:ok===false||reply.end?
          <TriangleAlert size={14} aria-label="Выполнение не подтверждено"/>:<Clock3 size={14} aria-label="В работе"/>}
        <span>{displayText(label)}{ok===false?' (не выполнено)':''}</span>
        {durationMs!==undefined&&durationMs>=1000&&<time>{Math.round(durationMs/1000)} с</time>}
      </div>)}
    </details>}
  </>;
}
