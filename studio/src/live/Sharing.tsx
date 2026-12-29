import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Search, UsersRound, X } from 'lucide-react';
import { listAccess, updateAccess, visibleMembers, type Member, type Role } from './SharingData';
import './sharing.css';

type Props = {itemId:string; title:string; onClose:()=>void};
type Edit = {member:Member; role:Role};

function handle(id:string) {
  return id.replace(/^employee:/u,'');
}

function memberLabel({name,userId}:Member) {
  const account=handle(userId);
  return account===name?name:name+' ('+account+')';
}

function AccessPanel({itemId,title,onClose}:Props) {
  const panel=useRef<HTMLDialogElement>(null);
  const saving=useRef<AbortController|null>(null);
  const [members,setMembers]=useState<Member[]>();
  const [pending,setPending]=useState<Edit>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [query,setQuery]=useState('');
  const [attempt,setAttempt]=useState(0);

  useEffect(()=>{
    const dialog=panel.current!;
    dialog.showModal();
    return ()=>{saving.current?.abort(); dialog.close();};
  },[]);

  useEffect(()=>{
    const controller=new AbortController();
    const {signal}=controller;
    listAccess(itemId,signal).then(data=>{
      if(!signal.aborted)setMembers(data);
    }).catch(()=>{
      if(!signal.aborted)setError('Не удалось получить список сотрудников.');
    });
    return ()=>controller.abort();
  },[itemId,attempt]);

  async function apply() {
    if(!members || !pending || saving.current)return;
    const controller=new AbortController();
    saving.current=controller;
    const {member,role}=pending;
    setBusy(true);
    try{
      const data=await updateAccess(itemId,members,member.userId,role,controller.signal);
      if(controller.signal.aborted)return;
      setMembers(data);
      setNotice(role===null?'Доступ отозван.':'Права сохранены.');
    }catch{
      // Ответ мог потеряться после успешной записи. Сверяемся с сервером до следующего действия.
      if(!controller.signal.aborted){
        setMembers(undefined);
        setError('Не удалось подтвердить изменение. Обновите список, чтобы проверить права.');
      }
    }finally{
      if(!controller.signal.aborted){
        saving.current=null;
        setPending(undefined);
        setBusy(false);
      }
    }
  }

  const people=members && visibleMembers(members,query);
  const action=!pending ? '' : pending.role===null ? 'Отозвать доступ'
    : pending.member.role===null ? 'Дать доступ' : 'Сохранить';
  const description=pending?.role==='editor' ? 'Сможет просматривать и изменять изделие.'
    : pending?.role==='viewer' ? 'Сможет только просматривать изделие.'
    : 'Больше не сможет открыть изделие.';

  return <dialog ref={panel} className="studio-sharing" aria-labelledby="share-heading" aria-describedby="share-title"
    onCancel={e=>{e.preventDefault();onClose();}}
    onClick={e=>{if(e.target===panel.current)onClose();}}>
    <div className="share-body">
      <header>
        <div>
          <h2 id="share-heading">Доступ к изделию</h2>
          <p id="share-title" title={title}>{title}</p>
        </div>
        <button className="icon" aria-label="Закрыть настройки доступа" onClick={onClose}><X size={17}/></button>
      </header>
      {error ? <div className="share-empty" role="alert">
        <p>{error}</p>
        <button className="share-primary" onClick={()=>{setError('');setAttempt(x=>x+1);}}>Обновить список</button>
      </div> : !members ? <p className="share-empty" role="status">Загружаем список сотрудников…</p>
        : !members.length ? <div className="share-empty" role="status">
          <UsersRound size={28}/><strong>Пока нет коллег для выбора</strong>
          <p>Здесь появятся сотрудники PERO с личным приглашением.</p>
        </div> : <>
          <label className="share-search">
            <Search size={16}/>
            <input type="search" aria-label="Поиск сотрудника" placeholder="Поиск сотрудника"
              value={query} disabled={busy || !!pending} onChange={e=>{setQuery(e.target.value); setNotice('');}}/>
          </label>
          <ul aria-label="Сотрудники PERO">
            {people?.map(member=>{
              const {userId,name,role}=member;
              const selected=pending?.member.userId===userId;
              const displayId=handle(userId);
              const label=memberLabel(member);
              return <li key={userId} className={selected?'share-changed':''}>
                <span className="share-avatar" aria-hidden="true">{Array.from(name.trim())[0]?.toLocaleUpperCase('ru-RU')}</span>
                <div className="share-identity">
                  <strong title={name}>{name}</strong>
                  {displayId!==name && <small title={displayId}>{displayId}</small>}
                </div>
                <div className="share-access">
                  <select aria-label={'Доступ для '+label}
                    value={(selected?pending.role:role)??'none'} disabled={busy || !!pending&&!selected}
                    onChange={e=>{
                      const value=e.target.value;
                      const next=value==='viewer' || value==='editor'?value:null;
                      setPending(next===role?undefined:{member,role:next});
                      setNotice('');
                    }}>
                    <option value="none">Нет доступа</option>
                    <option value="viewer">Просмотр</option>
                    <option value="editor">Изменение</option>
                  </select>
                  <ChevronDown size={14} aria-hidden="true"/>
                </div>
              </li>;
            })}
            {!people?.length && <li className="share-not-found">Сотрудник не найден</li>}
          </ul>
          <footer>
            {pending ? <>
              <div aria-live="polite">
                <strong title={memberLabel(pending.member)}>{memberLabel(pending.member)}</strong>
                <p>{description}</p>
              </div>
              <div className="share-actions">
                <button disabled={busy} onClick={()=>setPending(undefined)}>Отмена</button>
                <button className="share-primary" disabled={busy} onClick={()=>void apply()}>
                  {busy?'Сохраняем…':action}
                </button>
              </div>
            </> : <p role="status" className="share-status">
              {notice?<><Check size={16}/>{notice}</>:'Выберите права для нужного сотрудника.'}
            </p>}
          </footer>
        </>}
    </div>
  </dialog>;
}

export function Sharing(props:Props) {
  return <AccessPanel key={props.itemId} {...props}/>;
}
