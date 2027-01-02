import {Check,ChevronRight,Clock3,TriangleAlert} from 'lucide-react';
import {Mark,type MarkMode} from '../ui';
import type {Reply} from '../../live/ChatThread';
import {displayText} from '../../live/ChatText';

// Имена инструментов приходят из журнала. Подпись шага может быть локализована.
function activityMode(tool?:string):MarkMode {
  switch(tool){
    case 'inspect_panels': case 'inspect_drawer': case 'inspect_runner_mounts':
      return 'split';
    case 'build_model': case 'finish_panels': case 'join_panels': case 'mount_hardware':
      return 'build';
    case 'review_geometry': case 'measure_contacts': case 'review_motion': case 'assess_runner': case 'measure':
      return 'check';
    default:return 'analyze';
  }
}

function activeStep(steps:Reply['steps']){
  for(let i=steps.length-1;i>=0;i--)if(steps[i].ok===undefined)return steps[i];
}

export function ActionsSummary({reply}:{reply:Reply}){
  const current=activeStep(reply.steps);
  const title=reply.stopping?'Останавливаю работу':current?.label??
    (reply.steps.length?'Обрабатываю результат':'Изучаю задание');
  const actions=[...new Set(reply.steps.map(step=>displayText(step.label)))];
  return <>
    {!reply.end&&<div role="status" className="lc-working">
      <Mark size={23} mode={reply.stopping?'idle':activityMode(current?.tool)}/>{displayText(title)}
    </div>}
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
