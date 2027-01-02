import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpRight, Check, ChevronRight, Clock3, Eye, Layers,
  LoaderCircle, Plus, PenLine, Square, TriangleAlert, X } from 'lucide-react';
import {Start} from '../app/work/Start';
import {Findings} from '../app/work/Findings';
import {WorkState,StopDialog,stopTarget} from '../app/work/WorkState';
import type { ChatProps, EventRow, ImageData, Input, Pin, Question } from './types';
import { conversation, type Reply } from './ChatThread';
import { ChatText, displayText } from './ChatText';
import { RunnerMeasurements } from './RunnerMeasurements';
import { assemblyLabel } from './assembly';
import './chat.css';

const views = { front:'Фасад', top:'Вид сверху', corner:'Общий вид', side:'Вид сбоку' };
const reasons:Record<NonNullable<EventRow['issue']>['kind'],string>={
  authentication:'Сервис ИИ не принял данные для подключения. Попросите администратора проверить доступ.',
  access:'Сервис ИИ отказал студии в доступе к модели.',
  region:'Сервис ИИ недоступен в этом регионе.',
  quota:'Лимит использования сервиса ИИ исчерпан. Обратитесь к администратору.',
  rate:'Сервис ИИ получил слишком много запросов. Подождите немного.',
  context:'Объём данных превысил предел выбранной модели ИИ.',
  output:'Ответ ИИ достиг ограничения по длине и прервался.',
  request:'Сервис ИИ отклонил запрос студии.',
  unavailable:'Сервис ИИ сейчас недоступен.',
  timeout:'Истекло время ожидания ответа ИИ.',
  stream:'Передача ответа ИИ прервалась.',
  network:'Прервалась связь с сервисом ИИ.',
  invalid:'Студия не смогла проверить ответ ИИ.',
  configuration:'Подключение к ИИ не настроено. Попросите администратора проверить настройки.',
  ledger:'Студия не смогла учесть расходы на ИИ. Обратитесь к администратору.',
};

function Failure({end,saved}:{end:EventRow;saved:boolean}){
  if(end.status==='cancelled'){
    const text=end.discardPending?'Очередь отменена.'+(saved?' Сохранённые редакции доступны.':''):
      'Работа остановлена.'+(saved?' Последняя сохранённая редакция доступна.':'');
    return <p className="lc-failure">{text}</p>;
  }
  const unknown=end.status==='unknown';
  const hint=unknown?'Исход запроса неизвестен, повторно он не отправлялся.':
    saved&&!end.providerPaused?'Вы можете продолжить с последней сохранённой редакции.':'';
  // В диагностике нет текста ответа, адреса сервиса и служебных заголовков.
  const {issue}=end,code=issue?.httpStatus;
  if(!issue||typeof issue.kind!=='string'||!Object.hasOwn(reasons,issue.kind)||
     Object.keys(issue).some(k=>k!=='kind'&&k!=='httpStatus')||
     code!==undefined&&(!Number.isInteger(code)||code<400||code>599)){
    const text=unknown?'Связь прервалась.':'Не удалось завершить задание.';
    return <p className="lc-failure">{text}{hint&&' '+hint}</p>;
  }
  return <div role="alert" className="lc-provider-issue">
    <TriangleAlert size={17} aria-hidden="true"/>
    <div>
      <strong>{reasons[issue.kind]}</strong>
      {hint&&<p>{hint}</p>}
      {code!==undefined&&<small>HTTP {code}</small>}
    </div>
  </div>;
}
const pinKey = (pin: Pin) => JSON.stringify([pin.revisionId,pin.partId]);
const formats = ['image/jpeg','image/png','image/webp'];
const source = (image:ImageData) => 'data:'+image.mimeType+';base64,'+image.data;

async function photo(file:File):Promise<ImageData> {
  const data = await new Promise<string>((resolve,reject)=>{
    const reader = new FileReader();
    reader.addEventListener('load',()=>resolve(String(reader.result).split(',')[1]));
    reader.addEventListener('error',()=>reject(reader.error));
    reader.readAsDataURL(file);
  });
  const image = {type:'image',mimeType:file.type,data} as const;
  const preview = new Image();
  preview.src = source(image);
  await preview.decode();
  return image;
}

function Signature() {
  return (
    <svg viewBox="0 0 32 32" width={23} height={23} className="lc-signature" fill="none" aria-hidden="true">
      {Array.from({ length: 8 }, (_, i) => (
        <path key={i} d="M16 16 Q10 11 16 2 Q22 11 16 16" transform={'rotate(' + i * 45 + ' 16 16)'} />
      ))}
    </svg>
  );
}

function Actions({reply}:{reply:Reply}) {
  const count=reply.steps.length;
  const current=reply.steps.at(-1);
  const title=reply.stopping?'Останавливаю работу':current?.ok===undefined && current?
    current.label:current?'Проверяю результат':'Изучаю задание';
  return (
    <>
      {count>0 && <details className="lc-actions">
        <summary><ChevronRight size={14} />Действия агента <span>{count}</span></summary>
        {reply.steps.map(({label,ok,durationMs},i)=><div key={i}>
          {ok ? <Check size={14} /> : ok===false || reply.end ? <TriangleAlert size={14} /> : <Clock3 size={14} />}
          <span>{displayText(label)}{ok===false?' (не выполнено)':''}</span>
          {durationMs!==undefined && durationMs>=1000 && <time>{Math.round(durationMs/1000)} с</time>}
        </div>)}
      </details>}
      {!reply.end && <div role="status" className="lc-working"><LoaderCircle size={15}/>{displayText(title)}</div>}
    </>
  );
}

type PhotoView = (source:string)=>void;

function UserMessage({event,queued,view,chat,versions}:{
  event:EventRow;queued:boolean;view:PhotoView;chat:ChatProps;versions:Map<string,number>;
}) {
  const {input,id,baseRevisionId}=event;
  const base=baseRevisionId && versions.get(baseRevisionId);
  return (
    <article className="lc-user" aria-label="Ваше сообщение">
      {queued && <div className="lc-caption"><Clock3 size={14}/>В очереди</div>}
      {base && <button className="lc-base" disabled={!!chat.recovery} onClick={()=>event.baseJobId&&chat.onPreview
        ?chat.onPreview({revisionId:baseRevisionId!,jobId:event.baseJobId}):chat.onRevision(baseRevisionId!)}>
        {event.baseJobId?'Из сборки редакции':'Из редакции'} {base}<ArrowUpRight size={14}/></button>}
      {input?.images?.length && id ? <div className="lc-pictures">
        {input.images.map(({index})=>{
          const url=chat.imageUrl(id,index);
          return <button type="button" key={index} onClick={()=>view(url)}>
            <img src={url} alt={'Вложение '+(index+1)} loading="lazy" />
          </button>;
        })}
      </div>:null}
      {input?.text && <p>{displayText(input.text)}</p>}
      {input?.answers?.map((row,i)=><div className="lc-citation" key={i}>
        <span>{displayText(row.question)}</span><p>{displayText(row.answer)}</p>
      </div>)}
      {input?.notes?.map((note,i)=>{
        const rev=versions.get(note.revisionId);
        return <div className="lc-citation" key={i}>
          <button disabled={!!chat.recovery} onClick={()=>chat.onRevision(note.revisionId)}>
            <PenLine size={13}/>{displayText(chat.partLabel?.(note.partId,note.revisionId) || 'Пометка к детали')}
            {rev && <small>Ред. {rev}</small>}
          </button>
          {note.text!==input.text && <p>{displayText(note.text)}</p>}
        </div>;
      })}
    </article>
  );
}

type Answers = Record<number,string>;

function Questions({list,interactive,values,change,imageId,view,chat}:{
  list:Question[]; interactive:boolean; values:Answers; change:(n:number,value:string)=>void;
  imageId?:string;view:PhotoView;chat:ChatProps;
}) {
  if(!interactive)return <details className="lc-previous">
    <summary>Вопросы агента</summary>
    {list.map((q,i)=><p key={i}>{displayText(q.question)}</p>)}
  </details>;
  return <section aria-label="Вопросы агента" className="lc-ask">
    <h3>Уточним детали</h3>
    {list.map((q,i)=>{
      const url=imageId && q.imageIndex!==undefined?chat.imageUrl(imageId,q.imageIndex):undefined;
      const value=values[i]??'';
      return <fieldset key={i} disabled={chat.sending}>
        <legend>{list.length>1 && <span>{i+1}.</span>}{displayText(q.question)}</legend>
        {(url || q.view) && <div className="lc-pictures">
          {url && <button type="button" onClick={()=>view(url)}><img src={url} alt="Открыть изображение к вопросу"/></button>}
          {q.view && <button className="lc-base" type="button" onClick={()=>chat.onView(q.view!)}><Eye size={14}/>{views[q.view]}</button>}
        </div>}
        {q.options?.map((option,k)=><button type="button" className="lc-option" key={k}
          aria-pressed={option===value} onClick={()=>change(i,option===value?'':option)}>
          <span aria-hidden="true">{option===value && <Check size={13}/>}</span>{displayText(option)}
        </button>)}
        <textarea rows={1} placeholder="Свой ответ" aria-label={'Ответ на вопрос '+(i+1)}
          value={q.options?.includes(value)?'':value} onChange={e=>change(i,e.target.value)}/>
      </fieldset>;
    })}
    <small>Выберите варианты или напишите ответ в чате.</small>
  </section>;
}

export function Chat(chat:ChatProps & {fresh?:boolean;stage?:EventRow['stage'];onShowModel?:()=>void}) {
  const {events,active,sending,pins,profiles,profile}=chat;
  const selectedProfile=profiles.find(p=>p.id===profile);
  const model=selectedProfile&&displayText(selectedProfile.title);
  const {messages,versions,waiting:pendingQuestions,runnerInspections}=useMemo(()=>conversation(events),[events]);
  const firstVersion=events.find(e=>e.kind==='end'&&e.status==='completed'&&e.revisionId)?.seq;
  // Несколько ответов могут менять фурнитуру в одной и той же геометрии.
  const variants=useMemo(()=>{
    const counts=new Map<string,number>();
    for(const event of events)if(event.kind==='end'&&event.status==='completed'&&event.hasAssembly&&event.revisionId)
      counts.set(event.revisionId,(counts.get(event.revisionId)??0)+1);
    return counts;
  },[events]);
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
  const answers=values.seq===waiting?values.answers:{};
  const [body,setBody]=useState('');
  const [notes,setNotes]=useState<Record<string,string>>({});
  const [uploads,setUploads]=useState<{image:ImageData;bytes:number}[]>([]);
  const [pending,setPending]=useState(false);
  const [error,setError]=useState('');
  const [preview,setPreview]=useState('');
  const [drag,setDrag]=useState(false);
  const [away,setAway]=useState(false);
  const dialog=useRef<HTMLDialogElement>(null);
  const scroll=useRef<HTMLDivElement>(null);
  const file=useRef<HTMLInputElement>(null);
  const compose=useRef<HTMLTextAreaElement>(null);
  const processing=useRef(false);
  const questions=events.find(e=>e.seq===waiting)?.questions;
  const stopping=messages.some(m=>m.kind==='reply' && !m.end && m.stopping);
  const ready=!pending && !sending && !stopping && !blocked && recovery?.phase!=='waiting';
  const hasText=!!body.trim();
  const canSend=ready && (pins.length?pins.every(p=>notes[pinKey(p)]?.trim()||hasText):
    hasText || uploads.length>0 || Object.values(answers).some(v=>v.trim()));
  const entry=events.at(-1);

  function latest(){
    const node=scroll.current;
    if(node){node.scrollTop=node.scrollHeight;setAway(false);}
  }
  useLayoutEffect(()=>{
    if(away)return;
    const node=scroll.current;
    const prompt=node?.querySelector<HTMLElement>('.lc-ask');
    if(node && prompt)node.scrollTop=prompt.offsetTop-8;
    else latest();
  },[entry?.seq,chat.findings?.artifact]);
  useLayoutEffect(()=>{
    const el=compose.current;
    if(el){el.style.height='auto';el.style.height=Math.min(el.scrollHeight,122)+'px';}
  },[body]);
  useEffect(()=>{
    if(preview)dialog.current?.showModal();
  },[preview]);
  useEffect(()=>{
    const selected=new Set(pins.map(pinKey));
    setNotes(prev=>Object.fromEntries(Object.entries(prev).filter(([id])=>selected.has(id))));
  },[pins]);

  async function attach(files:File[]){
    if(!files.length || pending || sending || blocked)return;
    if(files.some(f=>!formats.includes(f.type))){
      setError('Выберите фото в формате JPEG, PNG или WebP.');return;
    }
    const size=uploads.reduce((n,f)=>n+f.bytes,0)+files.reduce((n,f)=>n+f.size,0);
    if(size>46*1024*1024){setError('Суммарный размер фото превышает 46 МБ. Уменьшите изображения или разделите их на несколько сообщений.');return;}
    setPending(true);
    setError('');
    try{
      const addition:typeof uploads=[];
      for(const f of files)addition.push({image:await photo(f),bytes:f.size});
      setUploads(prev=>[...prev,...addition]);
    }catch{setError('Не удалось прочитать изображение. Проверьте файл и попробуйте ещё раз.');}
    finally{setPending(false);}
  }

  async function send(mode:'now'|'queue',action?:string){
    if(processing.current||!canSend&&!(action&&ready&&!pins.length))return;
    processing.current=true;
    const list=questions?.flatMap((q,i)=>answers[i]?.trim()?[{question:q.question,answer:answers[i]}]:[])??[];
    const input:Input={};
    if(hasText)input.text=body;
    else if(action)input.text=action;
    if(list.length)input.answers=list;
    if(pins.length)input.notes=pins.map(pin=>({
      revisionId:pin.revisionId,partId:pin.partId,text:notes[pinKey(pin)]?.trim()?notes[pinKey(pin)]:body,
    }));
    if(uploads.length)input.images=uploads.map(f=>f.image);
    try{
      await chat.onSend(input,queue?'queue':mode);
      setDeferred(undefined);
      setValues({answers:{}});setUploads([]);setBody('');setError('');setNotes({});
      latest();compose.current?.focus();
    }catch{
      // Приложение показывает ошибку и сохраняет идентификатор для повтора.
    }finally{processing.current=false;}
  }
  const action=queuedAssembly?'В очередь для выбранной сборки':queue?'Отправить в очередь':active?'Отправить уточнение':questions?'Отправить ответы':'Отправить';
  const empty=chat.fresh!==false&&!events.length&&!active;
  const failedStart=firstVersion===undefined&&entry?.kind==='end'&&
    (entry.status==='failed'||entry.status==='unknown'||entry.status==='cancelled');
  return (
    <div className={'live-chat'+(empty?' is-start':'')} onDragOver={e=>{
      if(e.dataTransfer.types.includes('Files')){e.preventDefault();if(!blocked)setDrag(true);}
    }} onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node|null))setDrag(false);}}
       onDrop={e=>{e.preventDefault();setDrag(false);void attach(Array.from(e.dataTransfer.files));}}>
      <div ref={scroll} className="lc-messages" role="log" aria-label="История обсуждения" aria-live="off"
        onScroll={e=>{const el=e.currentTarget;setAway(el.scrollHeight-el.scrollTop-el.clientHeight>64);}}>
        {messages.map(m=>{
          if(m.kind==='user')return <UserMessage key={m.seq} chat={chat} versions={versions} event={m.event} view={setPreview} queued={m.queued}/>;
          const end=m.end;
          const failure=end?.status==='failed'||end?.status==='unknown'||end?.status==='cancelled';
          const content=failure?'':end?.answer ?? (!end || end.status==='questions'?m.text:'');
          const rev=end?.revisionId && versions.get(end.revisionId);
          const revisionId=end?.revisionId;
          const jobId=end?.hasAssembly?m.jobId:end?.assemblyJobId;
          const reportJob=m.measurementJobId??m.jobId;
          const target=revisionId&&jobId&&chat.onPreview?{revisionId,jobId}:undefined;
          const variant=target&&(variants.get(target.revisionId)??0)>1?assemblyLabel(events,target):undefined;
          const openVersion=(id:string)=>target?chat.onPreview?.(target):chat.onRevision(id);
          return <article className="lc-reply" key={m.seq} aria-label="Ответ агента">
            <Signature/>
            <Actions reply={m}/>
            {content && <ChatText text={content}/>}
            {(m.runnerMeasurements||m.jointAssembly||end?.hasAssembly) && rev && end?.revisionId && !end.assemblyCleared &&
              <RunnerMeasurements jointAssembly={m.jointAssembly} label={assemblyLabel(events,{revisionId:end.revisionId,jobId:reportJob})}
              inspectionSeq={runnerInspections.get(reportJob)} showing={chat.assemblyJobId===reportJob}
              inspection={chat.assemblyJobId===reportJob?chat.inspection:undefined}
              onPreview={!recovery&&chat.onPreview?(sha256)=>chat.onPreview?.({revisionId:end.revisionId!,jobId:reportJob,sha256}):undefined}
              key={chat.itemId+'/'+reportJob+'/'+end.revisionId} itemId={chat.itemId} jobId={reportJob}
              revisionId={end.revisionId} number={rev} current={!!recovery||(target?target.jobId===chat.assemblyJobId:rev===chat.version)}
              onRevision={openVersion}/>}
            {!failure&&end?.questions && <Questions chat={chat} list={end.questions} interactive={waiting===end.seq}
              imageId={m.imageId} view={setPreview} values={answers}
              change={(index,answer)=>setValues({seq:end.seq,answers:{...answers,[index]:answer}})}/>}
            {failure&&<Failure end={end} saved={firstVersion!==undefined&&firstVersion<end.seq}/>}
            {!recovery && rev && revisionId && end?.status==='completed' && <button type="button" className="lc-version"
              aria-label={variant?'Открыть вариант '+variant+' редакции '+rev:undefined}
              onClick={()=>openVersion(revisionId)}>
              <Layers size={15}/>{variant?'Редакция '+rev+', вариант '+variant:'Редакция '+rev}<ArrowUpRight size={15}/>
            </button>}
            {chat.findings&&chat.findings.seq===end?.seq&&<Findings compact
              artifact={chat.findings.artifact} onInspect={chat.findings.onInspect}/>}
          </article>;
        })}
      </div>
      {away && <button className="lc-latest" title="К последнему сообщению" aria-label="К последнему сообщению" onClick={latest}>
        <ArrowDown size={16}/>
      </button>}
      {chat.paused&&recovery&&recovery.phase!=='waiting'&&<div className="live-paused live-recovery" role="status">
        <strong>{recovery.phase==='blocked'?'Не удалось проверить рабочую модель':
          recovery.checkpoint?'Рабочая модель сохранена':'Можно повторить запрос'}</strong>
        <span>{recovery.phase==='blocked'?'Обновите страницу для повторной проверки.':
          recovery.checkpoint?'Продолжите с этого места или добавьте уточнение в чате.':
          'Повторно отправим исходное задание со всеми вложениями. Можно добавить уточнение.'}</span>
        <div>
          {recovery.phase==='paused'&&<button type="button" className="lc-resume" disabled={!ready||!!pins.length&&!canSend}
            onClick={()=>void send('now',resume)}>{resume}</button>}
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
      <Start empty={empty} model={model}>
      <form className="lc-compose" onSubmit={e=>{e.preventDefault();void send('now');}}>
        {pins.length>0 && <div className="lc-pins" aria-label="Пометки">
          {pins.map(pin=>{
            const key=pinKey(pin);
            return <div key={key}>
              <label>
                <span><PenLine size={13}/>{displayText(pin.name)}</span>
                <input value={notes[key]??''} disabled={sending} placeholder="Пометка к детали"
                  aria-label={'Пометка к детали '+displayText(pin.name)} onChange={e=>setNotes(prev=>({...prev,[key]:e.target.value}))}/>
              </label>
              <button type="button" className="icon" aria-label={'Убрать пометку '+displayText(pin.name)}
                disabled={sending} onClick={()=>chat.onRemovePin(pin)}><X/></button>
            </div>;
          })}
        </div>}
        {uploads.length>0 && <div className="lc-uploads">
          {uploads.map(({image},i)=><div key={i}>
            <button type="button" onClick={()=>setPreview(source(image))}><img src={source(image)} alt={'Фото '+(i+1)}/></button>
            <button type="button" aria-label={'Убрать фото '+(i+1)} disabled={sending} onClick={()=>setUploads(list=>list.filter((_,k)=>k!==i))}><X size={14}/></button>
          </div>)}
        </div>}
        {error && <div role="alert" className="lc-error">{error}
          <button type="button" aria-label="Закрыть сообщение" onClick={()=>setError('')}><X size={15}/></button>
        </div>}
        {pending && <small role="status">Загружаю изображения…</small>}
        <textarea aria-label="Сообщение агенту" ref={compose} rows={1} disabled={sending||blocked}
          value={body} onChange={e=>setBody(e.target.value)}
          placeholder={blocked?'Отправка приостановлена':pins.length?'Общие пожелания к деталям…':recovery?'Добавьте уточнение…':chat.otherAssembly?'Что изменить в выбранной сборке?':
            active?'Добавьте уточнение…':empty?'Опишите мебель или прикрепите изображение':questions?'Дополните ответы…':
              failedStart?'Напишите сообщение…':'Что изменить в изделии?'}
          onPaste={e=>{
            const files=Array.from(e.clipboardData.files);
            if(files.length){e.preventDefault();void attach(files);}
          }}
          onKeyDown={e=>{
            if(e.key==='Enter' && !e.shiftKey && !e.nativeEvent.isComposing){
              e.preventDefault();void send('now');
            }
          }}/>
        <div className="lc-inputbar">
          <input type="file" hidden ref={file} multiple accept={formats.join(',')}
            onChange={e=>{void attach(Array.from(e.target.files??[]));e.target.value='';}}/>
          <button className="icon" type="button" aria-label="Прикрепить фото" title="Прикрепить фото"
            disabled={sending || pending || blocked} onClick={()=>file.current?.click()}><Plus/></button>
          {!empty&&<span className="lc-profile" title={model}>{model}</span>}
          {active && recovery?.phase!=='waiting' && <>
            <button className="lc-stop" type="button" aria-label="Остановить" title="Остановить"
              disabled={stopping||sending} onClick={()=>setConfirm(target)}><Square fill="currentColor" size={12}/></button>
          </>}
          <button className="lc-send" type="submit" disabled={!canSend} aria-label={action} title={action}>
            {sending?<LoaderCircle className="lc-spin" size={17}/>:<ArrowUp size={19}/>}
          </button>
        </div>
      </form>
      </Start>
      {drag && <div className="lc-drop">Отпустите фото здесь</div>}
      <dialog ref={dialog} className="lc-preview" aria-label="Просмотр вложения" onClose={()=>setPreview('')}
        onClick={e=>{if(e.target===e.currentTarget)e.currentTarget.close();}}>
        {preview && <img alt="Вложение в полном размере" src={preview}/>}
        <button className="icon" aria-label="Закрыть изображение" onClick={()=>dialog.current?.close()}><X/></button>
      </dialog>
    </div>
  );
}
