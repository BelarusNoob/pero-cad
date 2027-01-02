import {useEffect,useRef,useState} from 'react';
import {Check,Eye} from 'lucide-react';
import type {ChatProps,Question} from '../../live/types';
import {displayText} from '../../live/ChatText';
import {Button,Kbd} from '../ui';
import './Questions.css';

const views={front:'Фасад',top:'Вид сверху',corner:'Общий вид',side:'Вид сбоку'};
const delegate='Пусть PERO выберет';
type Choice={kind:'option';index:number}|{kind:'custom';text:string}|{kind:'delegate'};
export type Answers=Partial<Record<number,Choice>>;

export function chooseAnswer(values:Answers,index:number,choice:Choice|undefined){
  const next={...values};
  if(choice)next[index]=choice;
  else delete next[index];
  return next;
}

export function delegateAll(list:Question[]):Answers{
  return Object.fromEntries(list.map((_,i)=>[i,{kind:'delegate'}]));
}

// В публичный контракт попадают только исходный вопрос и текст ответа.
export function answerList(list:Question[],values:Answers){
  return list.flatMap(({question,options},i)=>{
    const choice=values[i];
    const answer=choice?.kind==='option'?options?.[choice.index]:choice?.kind==='delegate'?delegate:choice?.text;
    return answer?.trim()?[{question,answer}]:[];
  });
}

export function digitIndex(key:string,count:number,editing:boolean,modified:boolean){
  if(!editing&&!modified&&/^[1-9]$/.test(key)&&Number(key)<=count)return Number(key)-1;
}

type Props=Pick<ChatProps,'imageUrl'|'onView'|'sending'>&{
  list:Question[];interactive:boolean;values:Answers;change:(values:Answers)=>void;
  imageId?:string;view:(url:string)=>void;apply?:()=>void;
};
export function Questions(props:Props){
  if(!props.list.length)return null;
  if(!props.interactive)return <details className="lc-previous">
    <summary>Вопросы агента</summary>
    {props.list.map((q,i)=><p key={i}>{displayText(q.question)}</p>)}
  </details>;
  return <ActiveQuestions {...props}/>;
}

function ActiveQuestions({list,values,change,imageId,view,imageUrl,onView,sending,apply}:Props){
  const [index,setIndex]=useState(0);
  const [beforeAll,setBeforeAll]=useState<Answers>();
  const root=useRef<HTMLElement>(null);
  const editor=useRef<HTMLTextAreaElement>(null);
  const q=list[index],choice=values[index];
  const options=q.options??[];
  const labels=[...options,'Свой ответ',delegate];
  const chosen=choice?.kind==='option'?choice.index:choice?.kind==='custom'?options.length:
    choice?.kind==='delegate'?options.length+1:-1;
  const source=imageId&&q.imageIndex!==undefined?imageUrl(imageId,q.imageIndex):undefined;
  const complete=answerList(list,values).length===list.length;
  const answered=!!choice&&(choice.kind!=='custom'||!!choice.text.trim());
  const last=index===list.length-1;
  function edit(value:Choice|undefined){
    setBeforeAll(undefined);
    change(chooseAnswer(values,index,value));
  }
  function choose(n:number){
    if(n===chosen)edit(undefined);
    else if(n===options.length)edit({kind:'custom',text:''});
    else if(n===options.length+1)edit({kind:'delegate'});
    else edit({kind:'option',index:n});
  }
  function navigate(i:number){
    setIndex(i);
    root.current?.scrollIntoView({block:'nearest'});
  }
  useEffect(()=>{
    if(choice?.kind==='custom')editor.current?.focus();
  },[index,choice?.kind]);
  useEffect(()=>{
    function keydown(event:KeyboardEvent){
      if(event.defaultPrevented||sending||event.isComposing||event.repeat||!root.current?.getClientRects().length||
        document.querySelector('dialog[open],[role="dialog"]'))return;
      const editing=event.target instanceof Element&&!!event.target.closest('input,textarea,select,[contenteditable],[role="textbox"],[role="combobox"]');
      const n=digitIndex(event.key,labels.length,editing,event.ctrlKey||event.metaKey||event.altKey||event.shiftKey);
      if(n!==undefined){event.preventDefault();choose(n);}
    }
    window.addEventListener('keydown',keydown);
    return ()=>window.removeEventListener('keydown',keydown);
  });
  return <section className="lc-ask" aria-label="Вопросы агента" ref={root}>
    <header aria-live="polite">
      <h3>{displayText(q.question)}</h3>
      {list.length>1&&<span>{index+1}/{list.length}</span>}
    </header>
    {(source||q.view)&&<div className="lc-pictures">
      {source&&<button type="button" onClick={()=>view(source)}><img alt="Открыть изображение к вопросу" src={source}/></button>}
      {q.view&&<button className="lc-base" type="button" onClick={()=>onView(q.view!)}><Eye size={14}/>{views[q.view]}</button>}
    </div>}
    <div className="question-list">
      {labels.map((text,i)=><button type="button" key={i} className="question-choice"
        disabled={sending} aria-pressed={i===chosen} onClick={()=>choose(i)}>
        <span>{displayText(text)}</span>
        {(i===chosen||i<9)&&<span aria-hidden="true"><Kbd>{i===chosen?<Check size={14}/>:i+1}</Kbd></span>}
      </button>)}
    </div>
    {choice?.kind==='custom'&&<textarea ref={editor} rows={2} placeholder="Свой ответ" aria-label={'Ответ на вопрос '+(index+1)}
      disabled={sending} value={choice.text} onChange={event=>edit({kind:'custom',text:event.target.value})}/>}
    {(choice||list.length>1)&&<footer>
      {index>0&&<Button size="sm" disabled={sending} onClick={()=>navigate(index-1)}>Назад</Button>}
      {choice&&<Button size="sm" disabled={sending} onClick={()=>{
        if(beforeAll){change(beforeAll);setBeforeAll(undefined);navigate(0);}
        else edit(undefined);
      }}>Отмена</Button>}
      {list.length>1&&!beforeAll&&<Button size="sm" disabled={sending} onClick={()=>{
        setBeforeAll(values);change(delegateAll(list));navigate(list.length-1);
      }}>Доверить все ответы PERO</Button>}
      {!last&&choice&&<Button className="question-next" size="sm" variant="primary" disabled={!answered||sending}
        onClick={()=>navigate(index+1)}>Далее</Button>}
      {last&&complete&&<Button className="question-next" size="sm" variant="primary"
        disabled={sending||!apply} onClick={apply}>Применить</Button>}
    </footer>}
  </section>;
}
