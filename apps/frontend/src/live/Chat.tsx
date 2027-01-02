import {useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {ArrowUp,LoaderCircle,Plus,Square,X} from 'lucide-react';
import {Start} from '../app/work/Start';
import {Thread} from '../app/work/Thread';
import {answerList,type Answers} from '../app/work/Questions';
import {Mention,resolveMention,useMentions} from '../app/work/Mention';
import {WorkState,StopDialog,stopTarget} from '../app/work/WorkState';
import type {ChatProps,EventRow,ImageData,Input,Pin} from './types';
import {conversation} from './ChatThread';
import {displayText} from './ChatText';
import './chat.css';

const emptyAnswers:Answers={};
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
  const [body,setBody]=useState('');
  const [notes,setNotes]=useState<Record<string,string>>({});
  const [uploads,setUploads]=useState<{image:ImageData;bytes:number}[]>([]);
  const [pending,setPending]=useState(false);
  const [error,setError]=useState('');
  const [preview,setPreview]=useState('');
  const [drag,setDrag]=useState(false);
  const latest=useRef<(()=>void)|null>(null);
  const dialog=useRef<HTMLDialogElement>(null);
  const file=useRef<HTMLInputElement>(null);
  const compose=useRef<HTMLTextAreaElement>(null);
  const applyAnswers=useCallback(()=>compose.current?.form?.requestSubmit(),[]);
  const processing=useRef(false);
  const questions=events.find(e=>e.seq===waiting)?.questions;
  const stopping=messages.some(m=>m.kind==='reply' && !m.end && m.stopping);
  const ready=!pending && !sending && !stopping && !blocked && recovery?.phase!=='waiting';
  const hasText=!!body.trim();
  const mentions=useMentions();
  const missingPin=mentions&&pins.some(pin=>!resolveMention(mentions.index,mentions.revisionId,pin));
  const list=questions?answerList(questions,answers):[];
  const incomplete=questions&&Object.keys(answers).length>0&&list.length!==questions.length;
  const canSend=ready && !incomplete && !missingPin && (pins.length?pins.every(p=>notes[pinKey(p)]?.trim()||hasText):
    hasText || uploads.length>0 || list.length>0);
  const entry=events.at(-1);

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
      latest.current?.();compose.current?.focus();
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
      <Thread chat={chat} thread={thread} firstVersion={firstVersion} waiting={waiting} answers={answers}
        change={changeAnswer} apply={canSend?applyAnswers:undefined} view={setPreview} toLatest={latest}/>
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
              <div className="pin-fields">
                <Mention target={pin} label={pin.name} disabled={sending}/>
                <input value={notes[key]??''} disabled={sending} placeholder="Пометка к детали"
                  aria-label={'Пометка к детали '+displayText(pin.name)} onChange={e=>setNotes(prev=>({...prev,[key]:e.target.value}))}/>
              </div>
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
