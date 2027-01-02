import {useRef, useState, type FormEvent} from 'react';
import {ArrowRight, LoaderCircle} from 'lucide-react';
import {Mark} from '../app/shell/Shell';
import {Button, TextField} from '../app/ui';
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
        <div className="enter-logo"><Mark/>PERO <span>CAD</span></div>
        <h1 id="enter-title">Вход в PERO CAD</h1>
        <p>Вход по почте пока недоступен.<br/>Используйте личный код приглашения.</p>
        <TextField type="email" label="Электронная почта" disabled autoComplete="off"/>
        <TextField type="password" label="Пароль" disabled autoComplete="off"/>
        <label htmlFor="enter-code">Код приглашения</label>
        <input ref={input} id="enter-code" type="password" autoComplete="off" autoCapitalize="off"
          spellCheck={false} readOnly={busy} aria-invalid={!!error} aria-describedby={error||notice?'enter-message':undefined}/>
        {(error||notice)&&<div id="enter-message" role="alert">{error||notice}</div>}
        <Button type="submit" variant="primary" disabled={busy}>{busy?<><LoaderCircle className="lc-spin" size={17}/>Проверяем код…</>:<>Войти<ArrowRight size={17}/></>}</Button>
      </form>
    </div>
  </main>;
}
