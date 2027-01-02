import {memo,useEffect,useImperativeHandle,useLayoutEffect,useRef,useState,type Ref} from 'react';
import {ArrowUp,Plus,Square,X} from 'lucide-react';
import {Mark} from '../ui';
import type {ChatProps,ImageData,Input,Pin} from '../../live/types';
import {displayText} from '../../live/ChatText';
import {Mention} from './Mention';
import {Start} from './Start';
import './Composer.css';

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

type Answers=NonNullable<Input['answers']>;
export function composeInput(body:string,pins:Pin[],notes:Record<string,string>,images:ImageData[],answers:Answers):Input|undefined{
  const input:Input={};
  if(body.trim())input.text=body;
  if(answers.length)input.answers=answers;
  if(images.length)input.images=images;
  if(pins.length){
    if(!input.text&&pins.some(pin=>!notes[pinKey(pin)]?.trim()))return;
    input.notes=pins.map(pin=>({
      revisionId:pin.revisionId,partId:pin.partId,text:notes[pinKey(pin)]?.trim()?notes[pinKey(pin)]:body,
    }));
  }
  return input.text||input.images||input.notes||input.answers?input:undefined;
}

export type ComposerControls={submit:(resume?:string)=>void;attach:(files:File[])=>void};
export type ComposerProps=Pick<ChatProps,'pins'|'onRemovePin'|'onSend'|'onStop'|'active'|'sending'>&{
  controls:Ref<ComposerControls>;model?:string;action:string;placeholder:string;
  empty:boolean;blocked:boolean;waiting:boolean;stopping:boolean;queue:boolean;
  answers:Answers;missingPin:boolean;incomplete:boolean;
  onSent:()=>void;onPreview:(url:string)=>void;onReady:(ready:boolean)=>void;
};

export function sameComposer(a:ComposerProps,b:ComposerProps){
  return a.controls===b.controls&&a.model===b.model&&a.action===b.action&&a.placeholder===b.placeholder&&
    a.empty===b.empty&&a.active===b.active&&a.sending===b.sending&&a.blocked===b.blocked&&
    a.waiting===b.waiting&&a.stopping===b.stopping&&a.queue===b.queue&&a.pins===b.pins&&
    a.missingPin===b.missingPin&&a.incomplete===b.incomplete&&a.answers===b.answers&&
    a.onRemovePin===b.onRemovePin&&a.onSend===b.onSend&&a.onStop===b.onStop&&
    a.onSent===b.onSent&&a.onPreview===b.onPreview&&a.onReady===b.onReady;
}

export const Composer=memo(function Composer({controls,model,action,placeholder,empty,active,sending,blocked,
  waiting,stopping,queue,pins,missingPin,incomplete,answers,onRemovePin,onSend,onStop,onSent,onPreview,onReady}:ComposerProps){
  const [body,setBody]=useState('');
  const [notes,setNotes]=useState<Record<string,string>>({});
  const [uploads,setUploads]=useState<{image:ImageData;bytes:number}[]>([]);
  const [pending,setPending]=useState(false);
  const [error,setError]=useState('');
  const file=useRef<HTMLInputElement>(null);
  const compose=useRef<HTMLTextAreaElement>(null);
  const processing=useRef(false);
  const input=composeInput(body,pins,notes,uploads.map(f=>f.image),answers);
  const ready=!pending&&!sending&&!stopping&&!blocked&&!waiting&&!incomplete&&!missingPin;
  const canSend=ready&&!!input;
  const canApply=ready&&(!pins.length||!!input);
  useLayoutEffect(()=>onReady(canApply),[canApply,onReady]);
  useImperativeHandle(controls,()=>({submit:resume=>void send(resume),attach:files=>void attach(files)}));
  useLayoutEffect(()=>{
    const el=compose.current;
    if(el){el.style.height='auto';el.style.height=Math.min(el.scrollHeight,122)+'px';}
  },[body]);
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

  async function send(resume?:string){
    const payload=input??(resume&&!pins.length?{text:resume}:undefined);
    if(processing.current||!ready||!payload)return;
    processing.current=true;
    try{
      await onSend(payload,queue?'queue':'now');
      setUploads([]);setBody('');setError('');setNotes({});
      onSent();
      compose.current?.focus();
    }catch{
      // При отказе сохраняем черновик. Повтор с тем же номером обрабатывает хранилище.
    }finally{processing.current=false;}
  }
  return (
  <Start empty={empty} model={model}>
  <form className="lc-compose" onSubmit={e=>{e.preventDefault();void send();}}>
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
            disabled={sending} onClick={()=>onRemovePin(pin)}><X/></button>
        </div>;
      })}
    </div>}
    {uploads.length>0 && <div className="lc-uploads">
      {uploads.map(({image},i)=><div key={i}>
        <button type="button" onClick={()=>onPreview(source(image))}><img src={source(image)} alt={'Фото '+(i+1)}/></button>
        <button type="button" aria-label={'Убрать фото '+(i+1)} disabled={sending} onClick={()=>setUploads(list=>list.filter((_,k)=>k!==i))}><X size={14}/></button>
      </div>)}
    </div>}
    {error && <div role="alert" className="lc-error">{error}
      <button type="button" aria-label="Закрыть сообщение" onClick={()=>setError('')}><X size={15}/></button>
    </div>}
    {pending && <small role="status">Загружаю изображения…</small>}
    <textarea aria-label="Сообщение агенту" ref={compose} rows={1} disabled={sending||blocked}
      value={body} onChange={e=>setBody(e.target.value)}
      placeholder={placeholder}
      onPaste={e=>{
        const files=Array.from(e.clipboardData.files);
        if(files.length){e.preventDefault();void attach(files);}
      }}
      onKeyDown={e=>{
        if(e.key==='Enter' && !e.shiftKey && !e.nativeEvent.isComposing){
          e.preventDefault();void send();
        }
      }}/>
    <div className="lc-inputbar">
      <input type="file" hidden ref={file} multiple accept={formats.join(',')}
        onChange={e=>{void attach(Array.from(e.target.files??[]));e.target.value='';}}/>
      <button className="icon" type="button" aria-label="Прикрепить фото" title="Прикрепить фото"
        disabled={sending || pending || blocked} onClick={()=>file.current?.click()}><Plus/></button>
      {!empty&&<span className="lc-profile" title={model}>{model}</span>}
      {active && !waiting && <>
        <button className="lc-stop" type="button" aria-label="Остановить" title="Остановить"
          disabled={stopping||sending} onClick={onStop}><Square fill="currentColor" size={12}/></button>
      </>}
      <button className="lc-send" type="submit" disabled={!canSend} aria-label={action} title={action}>
        {sending?<Mark size={20} mode="analyze"/>:<ArrowUp size={19}/>}
      </button>
    </div>
  </form>
  </Start>
  );
},sameComposer);
