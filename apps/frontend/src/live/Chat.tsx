import {useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {X} from 'lucide-react';
import {Composer,type ComposerControls} from '../app/work/Composer';
import {Thread} from '../app/work/Thread';
import {answerList,type Answers} from '../app/work/Questions';
import {resolveMention,useMentions} from '../app/work/Mention';
import {WorkState,StopDialog,stopTarget} from '../app/work/WorkState';
import type {ChatProps,EventRow} from './types';
import {conversation} from './ChatThread';
import {displayText} from './ChatText';
import './chat.css';

const emptyAnswers:Answers={};
export function Chat(chat:ChatProps & {fresh?:boolean;stage?:EventRow['stage'];onShowModel?:()=>void}) {
  const {events,active,sending,pins,profiles,profile}=chat;
  const selectedProfile=profiles.find(p=>p.id===profile);
  const model=selectedProfile&&displayText(selectedProfile.title);
  const thread=useMemo(()=>conversation(events),[events]);
  const {messages,waiting:pendingQuestions}=thread;
  const firstVersion=events.find(e=>e.kind==='end'&&e.status==='completed'&&e.revisionId)?.seq;
  const {recovery}=chat;
  const blocked=recovery?.phase==='blocked';
  const resume=recovery?.checkpoint?'Продолжить':'Повторить запрос';
  const waiting=chat.otherAssembly||recovery?undefined:pendingQuestions;
  const queuedAssembly=active&&!recovery&&chat.otherAssembly;
  const target=stopTarget(events);
  const [confirm,setConfirm]=useState<number>();
  const [deferred,setDeferred]=useState<number>();
  const queue=active&&(!!queuedAssembly||deferred===target);
  const commands=useMemo(()=>messages.flatMap(m=>m.kind==='user'&&m.queued?
    [m.event.input?.text?.trim()||'Сообщение '+m.seq]:[]),[messages]);
  const [values,setValues]=useState<{seq?:number;answers:Answers}>({answers:{}});
  const answers=values.seq===waiting?values.answers:emptyAnswers;
  const changeAnswer=useCallback((seq:number,answers:Answers)=>{
    setValues({seq,answers});
  },[]);
  const [ready,setReady]=useState(true);
  const [preview,setPreview]=useState('');
  const [drag,setDrag]=useState(false);
  const latest=useRef<(()=>void)|null>(null);
  const dialog=useRef<HTMLDialogElement>(null);
  const composer=useRef<ComposerControls>(null);
  const applyAnswers=useCallback(()=>composer.current?.submit(),[]);
  const confirmStop=useCallback(()=>setConfirm(target),[target]);
  const sent=useCallback(()=>{
    setDeferred(undefined);setValues({answers:{}});latest.current?.();
  },[]);
  const questions=events.find(e=>e.seq===waiting)?.questions;
  const stopping=messages.some(m=>m.kind==='reply' && !m.end && m.stopping);
  const mentions=useMentions();
  const missingPin=!!mentions&&pins.some(pin=>!resolveMention(mentions.index,mentions.revisionId,pin));
  const list=useMemo(()=>questions?answerList(questions,answers):[],[questions,answers]);
  const incomplete=!!questions&&Object.keys(answers).length>0&&list.length!==questions.length;
  const entry=events.at(-1);
  useEffect(()=>{
    if(preview)dialog.current?.showModal();
  },[preview]);
  const action=queuedAssembly?'В очередь для выбранной сборки':queue?'Отправить в очередь':active?'Отправить уточнение':questions?'Отправить ответы':'Отправить';
  const empty=chat.fresh!==false&&!events.length&&!active;
  const failedStart=firstVersion===undefined&&entry?.kind==='end'&&
    (entry.status==='failed'||entry.status==='unknown'||entry.status==='cancelled');
  const placeholder=blocked?'Отправка приостановлена':pins.length?'Общие пожелания к деталям…':
    recovery?'Добавьте уточнение…':chat.otherAssembly?'Что изменить в выбранной сборке?':
    active?'Добавьте уточнение…':empty?'Опишите мебель или прикрепите изображение':
    questions?'Дополните ответы…':failedStart?'Напишите сообщение…':'Что изменить в изделии?';
  return (
    <div className={'live-chat'+(empty?' is-start':'')} onDragOver={e=>{
      if(e.dataTransfer.types.includes('Files')){e.preventDefault();if(!blocked)setDrag(true);}
    }} onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node|null))setDrag(false);}}
       onDrop={e=>{e.preventDefault();setDrag(false);composer.current?.attach(Array.from(e.dataTransfer.files));}}>
      <Thread chat={chat} thread={thread} firstVersion={firstVersion} waiting={waiting} answers={answers}
        change={changeAnswer} apply={ready?applyAnswers:undefined} view={setPreview} toLatest={latest}/>
      {chat.paused&&recovery&&recovery.phase!=='waiting'&&<div className="live-paused live-recovery" role="status">
        <strong>{recovery.phase==='blocked'?'Не удалось проверить рабочую модель':
          recovery.checkpoint?'Рабочая модель сохранена':'Можно повторить запрос'}</strong>
        <span>{recovery.phase==='blocked'?'Обновите страницу для повторной проверки.':
          recovery.checkpoint?'Продолжите с этого места или добавьте уточнение в чате.':
          'Повторно отправим исходное задание со всеми вложениями. Можно добавить уточнение.'}</span>
        <div>
          {recovery.phase==='paused'&&<button type="button" className="lc-resume" disabled={!ready||sending}
            onClick={()=>composer.current?.submit(resume)}>{resume}</button>}
          <button type="button" disabled={sending} onClick={()=>setConfirm(target)}>
            {firstVersion===undefined?'Начать заново':'Вернуться к сохранённой'}
          </button>
        </div>
        <small>{firstVersion===undefined?'При новом старте':'При возврате'} очередь запросов будет отменена.</small>
      </div>}
      {chat.paused&&!recovery&&<div className="live-paused" role="status">
        <strong>Работа приостановлена</strong>
        <span>Следующее сообщение возобновит работу с учётом прежних запросов. {firstVersion===undefined?
          'Если начнёте заново, очередь запросов будет отменена.':'Чтобы начать с последней сохранённой редакции, отмените очередь.'}</span>
        <button type="button" disabled={sending} onClick={()=>setConfirm(target)}>
          {firstVersion===undefined?'Начать заново':'Отменить очередь'}
        </button>
      </div>}
      <WorkState active={active&&recovery?.phase!=='waiting'&&!stopping} stage={chat.stage}
        onShowModel={chat.onShowModel} queue={queue} queued={commands.length} locked={sending}
        onQueue={queuedAssembly?undefined:value=>setDeferred(value?target:undefined)}/>
      {confirm===target&&(active||chat.paused)&&!stopping&&<StopDialog discard={!!chat.paused} commands={commands}
        onCancel={()=>setConfirm(undefined)} onConfirm={()=>{setConfirm(undefined);chat.onStop();}}/>}
      <Composer controls={composer} model={model} empty={empty} action={action} placeholder={placeholder}
        active={active} sending={sending} blocked={blocked} waiting={recovery?.phase==='waiting'}
        stopping={stopping} queue={queue} pins={pins} missingPin={missingPin} incomplete={incomplete}
        answers={list} onReady={setReady} onSent={sent} onPreview={setPreview}
        onRemovePin={chat.onRemovePin} onStop={confirmStop} onSend={chat.onSend}/>
      {drag && <div className="lc-drop">Отпустите фото здесь</div>}
      <dialog ref={dialog} className="lc-preview" aria-label="Просмотр вложения" onClose={()=>setPreview('')}
        onClick={e=>{if(e.target===e.currentTarget)e.currentTarget.close();}}>
        {preview && <img alt="Вложение в полном размере" src={preview}/>}
        <button className="icon" aria-label="Закрыть изображение" onClick={()=>dialog.current?.close()}><X/></button>
      </dialog>
    </div>
  );
}
