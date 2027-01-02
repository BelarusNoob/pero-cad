import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {Box,Clock3,SquarePen,X} from 'lucide-react';
import type {ItemSummary} from '../../live/types';
import type {Detail} from '../data/work';
import {itemsEndpoint,request,RequestError,errorText} from '../data/client';
import {availableItems} from '../shell/route';
import {versionDate} from '../work/History';
import {Button,IconButton,ListRow,Notice,Page,SearchField,Status} from '../ui';
import './Items.css';

export function visibleItems(items:ItemSummary[],filter:string){
  const needle=filter.trim().toLocaleLowerCase('ru-RU');
  return needle?items.filter(i=>i.title.toLocaleLowerCase('ru-RU').includes(needle)):items;
}

type Props={
  items:ItemSummary[];admin?:boolean;currentId?:string;filter:string;
  onFilter:(filter:string)=>void;onChoose:(id:string,revision?:string)=>void;
  onClose:()=>void;onCreate:()=>void;onDenied?:(status:number)=>void;
};
const day=new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'long',year:'numeric',hour:'2-digit',minute:'2-digit'});
const path=(id:string)=>itemsEndpoint+'/'+encodeURIComponent(id);

function Preview({item}:{item:ItemSummary}){
  const [unavailable,setUnavailable]=useState(false);
  return item.revisionId&&!unavailable?
    <img loading="lazy" alt="" src={path(item.id)+'/revisions/'+encodeURIComponent(item.revisionId)+'/thumbnail'}
      onError={()=>setUnavailable(true)}/>:<Box size={18}/>;
}

function ItemVersions({id,onChoose,onDenied}:Pick<Props,'onChoose'|'onDenied'>&{id:string}){
  const [versions,setVersions]=useState<{id:string;number:number;date?:string}[]>();
  const [error,setError]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    const {signal}=controller;
    void request<Detail>(path(id)+'?after=0',{signal,cache:'no-store'}).then(data=>{
      if(signal.aborted)return;
      const ends=new Map(data.events.filter(e=>e.kind==='end').map(e=>[e.seq,e]));
      setVersions(data.revisions.map((r,i)=>({id:r.id,number:i+1,date:versionDate(r,ends.get(r.seq))})).reverse());
    }).catch(e=>{
      if(signal.aborted)return;
      if(e instanceof RequestError&&[401,403,404].includes(e.status))onDenied?.(e.status);
      setError(errorText(e));
    });
    return ()=>controller.abort();
  },[id,onDenied]);
  return <div className="items-versions" role="group" aria-label="История версий">
    {error?<Status tone="bad">{error}</Status>:!versions?<Status tone="progress">Открываем историю…</Status>:
      !versions.length?<Status>Ещё нет сохранённых версий.</Status>:
      versions.map(v=><button type="button" key={v.id} onClick={()=>onChoose(id,v.id)}>
        Версия {v.number}{v.date&&<span>{v.date}</span>}
      </button>)}
  </div>;
}

export function Items({items,admin=false,currentId,filter,onFilter,onChoose,onClose,onCreate,onDenied}:Props){
  const panel=useRef<HTMLDialogElement>(null);
  const [history,setHistory]=useState<string>();
  const allowed=availableItems(items,admin);
  const shown=visibleItems(allowed,filter);
  useLayoutEffect(()=>{
    const dialog=panel.current!;
    const opener=document.activeElement instanceof HTMLElement?document.activeElement:null;
    dialog.showModal();
    dialog.querySelector<HTMLInputElement>('input[type=search]')?.focus();
    return ()=>{dialog.close();opener?.focus({preventScroll:true});};
  },[]);
  return <dialog className="items-page" ref={panel} aria-label="Мои изделия"
    onCancel={e=>{e.preventDefault();onClose();}} onClick={e=>{if(e.target===panel.current)onClose();}}>
    <Page title="Мои изделия" meta={<IconButton label="Закрыть список" icon={<X size={18}/>} onClick={onClose}/>}>
      <div className="items-actions">
        <SearchField value={filter} onChange={value=>{setHistory(undefined);onFilter(value);}} label="Поиск по изделиям" placeholder="Поиск по изделиям"/>
        <Button variant="primary" icon={<SquarePen size={16}/>} onClick={()=>onCreate()}>Новое изделие</Button>
      </div>
      <Notice title="Проекты" reason="Сервер пока не хранит принадлежность изделий к проектам. Можно работать с отдельными изделиями."/>
      <section aria-label="История изделий">
        {shown.map(item=>{
          const date=new Date(item.updatedAt);
          return <div key={item.id}>
            <ListRow className="items-row" selected={currentId===item.id} onClick={()=>onChoose(item.id)}
              icon={<Preview key={item.revisionId} item={item}/>} title={<span title={item.title}>{item.title}</span>}
              caption={<>{Number.isFinite(date.getTime())&&<time dateTime={item.updatedAt}>{day.format(date)}</time>}
                {admin&&item.access!=='owner'&&<span>Изделие сотрудника</span>}</>}
              trailing={item.revisionId&&<IconButton label={'История версий «'+item.title+'»'}
                icon={<Clock3 size={17}/>} expanded={history===item.id}
                onClick={()=>setHistory(history===item.id?undefined:item.id)}/>}/>
            {history===item.id&&<ItemVersions id={item.id} onChoose={onChoose} onDenied={onDenied}/>}
          </div>;
        })}
        {!shown.length&&<p role="status">{allowed.length?'Ничего не найдено':'Здесь появятся созданные изделия.'}</p>}
      </section>
    </Page>
  </dialog>;
}
