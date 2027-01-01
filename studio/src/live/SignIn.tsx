import {useRef, useState, type FormEvent} from 'react';
import {ArrowRight, LoaderCircle} from 'lucide-react';
import {Brand} from '../App';
import {enterStudio} from './invitation';
import './sign-in.css';

export function SignIn({notice,onSuccess}:{notice:string;onSuccess:()=>Promise<void>}){
  const input=useRef<HTMLInputElement>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  async function submit(event:FormEvent){
    event.preventDefault();
    if(busy||!input.current)return;
    const value=input.current.value;
    input.current.value='';
    setError('');setBusy(true);
    try{
      await enterStudio(value);
      await onSuccess();
    }catch(e){
      setError(e instanceof Error?e.message:'Не удалось войти. Повторите попытку.');
      input.current?.focus();
    }finally{setBusy(false);}
  }
  return <main className="studio-enter">
    <div>
      <form aria-labelledby="enter-title" onSubmit={submit} autoComplete="off">
        <a className="enter-logo" href={globalThis.location?.pathname||'/'} aria-label="PERO CAD, на главную">
          <Brand/>PERO <span>CAD</span>
        </a>
        <h1 id="enter-title">Вход в студию</h1>
        <p>Используйте личное приглашение в PERO CAD.</p>
        <label htmlFor="enter-code">Код приглашения</label>
        <input ref={input} id="enter-code" type="password" autoComplete="off" autoCapitalize="off"
          spellCheck={false} readOnly={busy} aria-invalid={!!error} aria-describedby={error||notice?'enter-message':undefined}/>
        {(error||notice)&&<div id="enter-message" role="alert">{error||notice}</div>}
        <button type="submit" disabled={busy}>{busy?<><LoaderCircle className="lc-spin" size={17}/>Проверяем код…</>:<>Войти<ArrowRight size={17}/></>}</button>
      </form>
    </div>
  </main>;
}
