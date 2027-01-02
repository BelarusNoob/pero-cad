import {memo,useImperativeHandle,useLayoutEffect,useMemo,useRef,useState,type Ref} from 'react';
import {ArrowDown} from 'lucide-react';
import type {ChatProps} from '../../live/types';
import type {conversation} from '../../live/ChatThread';
import {Message,type MessageProps} from './Message';
import {branchMessages} from './History';
import {IconButton} from '../ui';
import './Thread.css';

type Props=Pick<MessageProps,'view'|'answers'|'change'|'firstVersion'|'apply'>&{
  chat:ChatProps & {fresh?:boolean};
  thread:ReturnType<typeof conversation>;waiting?:number;toLatest:Ref<()=>void>;
};

export function readingAbove(view:Pick<HTMLElement,'scrollTop'|'scrollHeight'|'clientHeight'>){
  return view.scrollHeight-view.scrollTop-view.clientHeight>64;
}

export function sameThread(a:Props,b:Props){
  const x:ChatProps=a.chat,y:ChatProps=b.chat;
  return a.thread===b.thread&&a.waiting===b.waiting&&a.answers===b.answers&&a.change===b.change&&a.view===b.view&&
    a.toLatest===b.toLatest&&a.firstVersion===b.firstVersion&&x.itemId===y.itemId&&x.version===y.version&&x.revisions===y.revisions&&
    !!x.recovery===!!y.recovery&&x.assemblyJobId===y.assemblyJobId&&x.inspection===y.inspection&&
    x.findings===y.findings&&x.onPreview===y.onPreview&&x.onRevision===y.onRevision&&x.onView===y.onView&&
    x.partLabel===y.partLabel&&x.imageUrl===y.imageUrl&&(a.waiting===undefined||x.sending===y.sending&&a.apply===b.apply);
}

export const Thread=memo(function Thread({chat,thread,waiting,firstVersion,answers,change,apply,view,toLatest}:Props){
  const {messages,versions,runnerInspections}=thread;
  const scroll=useRef<HTMLDivElement>(null);
  const [away,setAway]=useState(false);
  const entry=chat.events.at(-1);
  const seen=useRef<number|undefined>(chat.fresh?0:undefined);
  // Не запускаем вход для всей истории при её загрузке, возврате к ветке
  // или обновлении текста уже начатого ответа.
  useLayoutEffect(()=>{
    const previous=seen.current;
    if(!entry)return;
    seen.current=entry.seq;
    if(previous===undefined||previous>=entry.seq||away||!scroll.current?.clientHeight||
      matchMedia('(prefers-reduced-motion: reduce)').matches)return;
    let tail=scroll.current.firstElementChild?.lastElementChild;
    while(tail){
      const row=tail;
      tail=tail.previousElementSibling;
      if(!(row instanceof HTMLElement)||!row.dataset.seq)continue;
      if(Number(row.dataset.seq)<=previous)break;
      row.classList.add('thread-in');
      const done=(event:AnimationEvent)=>{
        if(event.target!==row)return;
        row.classList.remove('thread-in');
        row.removeEventListener('animationend',done);
        row.removeEventListener('animationcancel',done);
      };
      row.addEventListener('animationend',done);
      row.addEventListener('animationcancel',done);
    }
  },[entry,away]);
  const selected=chat.version?chat.revisions?.[chat.version-1]?.id:undefined;
  const branch=useMemo(()=>chat.revisions?branchMessages(messages,chat.revisions,selected):messages,
    [messages,chat.revisions,selected]);
  // Несколько ответов могут менять фурнитуру в одной и той же геометрии.
  const variants=useMemo(()=>{
    const counts=new Map<string,number>();
    for(const e of chat.events)if(e.kind==='end'&&e.status==='completed'&&e.hasAssembly&&e.revisionId)
      counts.set(e.revisionId,(counts.get(e.revisionId)??0)+1);
    return counts;
  },[chat.events]);
  function latest(){
    const node=scroll.current;
    if(node){node.scrollTop=node.scrollHeight;setAway(false);}
  }
  useImperativeHandle(toLatest,()=>latest,[]);
  // Уведомление о модели и клавиатура уменьшают место под ленту. Держим её
  // у конца только если пользователь не читает историю и не отвечает на вопрос.
  useLayoutEffect(()=>{
    const node=scroll.current;
    if(!node||away||waiting!==undefined)return;
    const resize=new ResizeObserver(()=>{if(node.clientHeight)node.scrollTop=node.scrollHeight;});
    resize.observe(node);
    return ()=>resize.disconnect();
  },[away,waiting]);
  useLayoutEffect(()=>{if(selected)latest();},[selected]);
  useLayoutEffect(()=>{
    if(away)return;
    const node=scroll.current;
    const prompt=node?.querySelector<HTMLElement>('.lc-ask');
    if(node&&prompt)node.scrollTop=prompt.offsetTop-8;
    else latest();
  },[entry?.seq,chat.findings?.artifact]);
  return <>
    <div ref={scroll} className="lc-messages" role="log" aria-label="История обсуждения" aria-live="off"
      onScroll={e=>setAway(readingAbove(e.currentTarget))}>
      <div className="thread-inner">
        {branch.map(m=>{
          const end=m.kind==='reply'?m.end:undefined;
          return <Message key={m.seq} m={m} chat={chat} versions={versions} firstVersion={firstVersion}
            multiple={!!end?.revisionId&&(variants.get(end.revisionId)??0)>1}
            inspectionSeq={m.kind==='reply'?runnerInspections.get(m.measurementJobId??m.jobId):undefined}
            interactive={!!end&&waiting===end.seq} view={view} answers={answers} change={change} apply={apply}/>;
        })}
        {!chat.recovery&&branch.length!==messages.length&&<details className="thread-versions" key={selected}>
          <summary>Другие версии</summary>
          {chat.revisions?.map((row,i)=>row.id!==selected&&<button type="button" key={row.id}
            onClick={()=>chat.onRevision(row.id)}>Версия {i+1}</button>)}
        </details>}
      </div>
    </div>
    {away&&<IconButton className="lc-latest" label="К последнему сообщению" icon={<ArrowDown size={16}/>} onClick={latest}/>}
  </>;
},sameThread);
