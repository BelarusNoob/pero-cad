import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Download, RefreshCw, X } from 'lucide-react';
import { Button, ButtonLink, IconButton, SelectField, TextField } from '../app/ui';
import './expenses.css';

type Props={onClose:()=>void;onOpen:(itemId:string,revisionId?:string)=>void};
type Count=number|string|null;
type Totals={
  attempts:number;unknownAmounts:number;unknownUsage:number;started:number;
  tokens:{input:Count;output:Count};
  currencies:{currency:string|null;knownAmount:string|null}[];
};
type Model={provider:string;key:string};
type Item={key:string;title:string;available:boolean};
type Report={
  total:Totals;
  options:{users:string[];models:Model[];items:Item[]};
  byUser:(Totals & {key:string})[];
  byModel:(Totals & Model)[];
  byItem:(Totals & Omit<Item,'key'> & {key:string|null})[];
  byRevision:(Totals & {key:string|null;itemId:string|null;title:string;number:number|null;available:boolean})[];
};

const groups={byItem:'Изделия',byRevision:'Редакции',byUser:'Сотрудники',byModel:'Модели'};
type Group=keyof typeof groups;
const initial={from:'',to:'',userId:'',model:'',itemId:''};
const count=(n:Count)=>n===null?'Нет данных':BigInt(n).toLocaleString('ru-RU');
const account=(s:string)=>s.replace(/^employee:/u,'');
const modelId=(m:Model)=>JSON.stringify([m.provider,m.key]);

function params(f:typeof initial){
  const q=new URLSearchParams();
  if(f.from)q.set('from',new Date(f.from+'T00:00').toISOString());
  if(f.to){
    // Конечный день включён полностью по местному времени, даже при смене часового пояса.
    const end=new Date(f.to+'T00:00');
    end.setDate(end.getDate()+1);
    q.set('until',end.toISOString());
  }
  if(f.itemId)q.set('itemId',f.itemId);
  if(f.userId)q.set('userId',f.userId);
  if(f.model){
    const [provider,model]=JSON.parse(f.model);
    q.set('provider',provider);
    q.set('model',model);
  }
  return q.size?'?'+q.toString():'';
}

function Cost({data}:{data:Totals}){
  const entries=data.currencies.filter(c=>c.knownAmount!==null);
  return entries.length?entries.map(c=><span key={c.currency}>{c.knownAmount?.replace('.',',')} {c.currency}</span>):'Нет данных';
}

function Gaps({data:d}:{data:Totals}){
  return <>
    {d.unknownAmounts>0&&<small>Без стоимости {count(d.unknownAmounts)}</small>}
    {d.unknownUsage>0&&<small>Без счётчиков {count(d.unknownUsage)}</small>}
    {d.started>0&&<small>Не завершено {count(d.started)}</small>}
  </>;
}

function Details({data,group,open}:{data:Report;group:Group;open:Props['onOpen']}){
  function name(row:Report[Group][number]){
    if('title' in row){
      const id='itemId' in row?row.itemId:row.key;
      const revision='itemId' in row?row.key:null;
      const subtitle='itemId' in row
        ? row.number?'Редакция '+row.number:revision?'Архивная редакция '+revision.slice(0,8):'Без редакции'
        : id?.slice(0,8);
      const text=<span>{row.title}{subtitle&&<small>{subtitle}</small>}</span>;
      if(id&&row.available)return <button onClick={()=>open(id,revision??undefined)}>{text}<ArrowUpRight size={14}/></button>;
      return text;
    }
    if('provider' in row)return <>{row.key}<small>{row.provider}</small></>;
    return account(row.key);
  }
  return <div className="xp-details">
    <table aria-label={'Расходы по группам. '+groups[group]}>
      <thead><tr><th>{groups[group]}</th><th>Вызовы</th><th>Вход</th><th>Выход</th><th>Стоимость</th></tr></thead>
      <tbody>{data[group].map(row=><tr key={JSON.stringify([row.key,'itemId' in row?row.itemId:'provider' in row?row.provider:null])}>
        <th scope="row">{name(row)}<Gaps data={row}/></th>
        <td data-label="Вызовы">{count(row.attempts)}</td>
        <td data-label="Вход">{count(row.tokens.input)}</td>
        <td data-label="Выход">{count(row.tokens.output)}</td>
        <td data-label="Стоимость"><Cost data={row}/></td>
      </tr>)}</tbody>
    </table>
  </div>;
}

export function Expenses({onClose,onOpen}:Props){
  const panel=useRef<HTMLDialogElement>(null);
  const [filters,setFilters]=useState(initial);
  const [group,setGroup]=useState<Group>('byItem');
  const [data,setData]=useState<Report>();
  const [attempt,setAttempt]=useState(0);
  const [busy,setBusy]=useState(true);
  const [error,setError]=useState('');
  const invalid=!!filters.from&&!!filters.to&&filters.from>filters.to;
  const query=params(filters);
  useEffect(()=>{
    const dialog=panel.current!;
    dialog.showModal();
    return ()=>dialog.close();
  },[]);
  useEffect(()=>{
    if(invalid)return;
    const controller=new AbortController();
    const {signal}=controller;
    setError('');setBusy(true);
    fetch('studio-api/expenses'+query,{signal}).then(async response=>{
      if(!response.ok)throw new Error();
      const report=await response.json() as Report;
      if(!signal.aborted)setData(report);
    }).catch(()=>{
      if(!signal.aborted){setData(undefined);setError('Не удалось получить расходы. Обновите отчёт.');}
    }).finally(()=>{if(!signal.aborted)setBusy(false);});
    return ()=>controller.abort();
  },[query,invalid,attempt]);
  const change=(name:keyof typeof initial)=>(e:{target:{value:string}})=>{
    const value=e.target.value;
    setFilters({...filters,[name]:value});
  };
  const options=data?.options;
  const ready=!invalid&&!busy&&!error&&data&&data.total.attempts>0;
  const selectedModel=filters.model&&JSON.parse(filters.model);
  return <dialog className="studio-expenses" ref={panel} aria-labelledby="xp-title" onCancel={onClose}
    onClick={e=>{if(e.target===panel.current)onClose();}}>
    <div>
      <header>
        <h2 id="xp-title">Расходы на ИИ</h2>
        {ready&&<ButtonLink size="sm" href={'studio-api/expenses.csv'+query} download title="Скачать расходы за выбранный период" icon={<Download size={15}/>}>CSV</ButtonLink>}
        <IconButton icon={<RefreshCw size={16}/>} label="Обновить отчёт" onClick={()=>setAttempt(n=>n+1)} disabled={busy&&!invalid}/>
        <IconButton icon={<X size={19}/>} label="Закрыть расходы" onClick={onClose}/>
      </header>
      <div className="xp-filters">
        <TextField type="date" label="Начало периода" value={filters.from} onChange={change('from')}/>
        <TextField type="date" label="Конец периода" value={filters.to} onChange={change('to')}/>
        <SelectField label="Сотрудник" value={filters.userId} onChange={change('userId')}>
          <option value="">Все сотрудники</option>
          {filters.userId&&!options?.users.includes(filters.userId)&&<option value={filters.userId}>{account(filters.userId)}</option>}
          {options?.users.map(id=><option key={id} value={id}>{account(id)}</option>)}
        </SelectField>
        <SelectField label="Модель" value={filters.model} onChange={change('model')}>
          <option value="">Все модели</option>
          {selectedModel&&!options?.models.some(m=>modelId(m)===filters.model)&&<option value={filters.model}>{selectedModel[1]} ({selectedModel[0]})</option>}
          {options?.models.map(m=><option key={modelId(m)} value={modelId(m)}>{m.key} ({m.provider})</option>)}
        </SelectField>
        <SelectField label="Изделие" value={filters.itemId} onChange={change('itemId')}>
          <option value="">Все изделия</option>
          {filters.itemId&&!options?.items.some(i=>i.key===filters.itemId)&&<option value={filters.itemId}>Изделие {filters.itemId.slice(0,8)}</option>}
          {options?.items.map(i=><option key={i.key} value={i.key}>{i.title} ({i.key.slice(0,8)})</option>)}
        </SelectField>
        <Button variant="ghost" size="sm" onClick={()=>setFilters(initial)} disabled={!query}>Сбросить</Button>
      </div>
      {invalid?<p role="alert">Укажите дату начала не позднее даты окончания.</p>
        :busy?<p role="status">Считаем расходы…</p>
        :error?<p role="alert">{error}</p>
        :!ready||!data?<p role="status">По выбранным условиям нет вызовов ИИ.</p>
        :<>
          <dl>
            <div><dt>Стоимость по тарифам</dt><dd><Cost data={data.total}/></dd></div>
            <div><dt>Входные токены</dt><dd>{count(data.total.tokens.input)}</dd></div>
            <div><dt>Выходные токены</dt><dd>{count(data.total.tokens.output)}</dd></div>
            <div><dt>Вызовы</dt><dd>{count(data.total.attempts)}</dd></div>
          </dl>
          {!!(data.total.unknownAmounts||data.total.unknownUsage||data.total.started)&&
            <div className="xp-incomplete">Учтены только известные значения.<Gaps data={data.total}/></div>}
          <div className="xp-groups" role="group" aria-label="Группировка расходов">
            {(Object.keys(groups) as Group[]).map(k=><Button key={k} variant="ghost" aria-pressed={group===k} onClick={()=>setGroup(k)}>{groups[k]}</Button>)}
          </div>
          <Details data={data} group={group} open={(id,revision)=>{onClose();onOpen(id,revision);}}/>
        </>}
    </div>
  </dialog>;
}
