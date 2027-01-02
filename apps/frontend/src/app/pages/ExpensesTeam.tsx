import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, Download, RefreshCw, X, DraftingCompass, ShieldCheck, ChevronDown } from 'lucide-react';
import { Button, ButtonLink, IconButton, SelectField, TextField } from '../ui';
import {chartDays,dayOf,params,initialFilters,readAttempts,type Attempt,type Filters} from '../data/expenses';
import './ExpensesTeam.css';

type Props={filters?:Filters;onFilters?:(f:Filters)=>void;onDenied?:(status:number)=>void;onClose:()=>void;onOpen:(itemId:string,revisionId?:string)=>void};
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

const groups={byItem:'Изделия',byRevision:'Версии',byUser:'Сотрудники',byModel:'Модели'};
type Group=keyof typeof groups;

const count=(n:Count)=>n===null?'Нет данных':BigInt(n).toLocaleString('ru-RU');
const account=(s:string)=>s.replace(/^employee:/u,'');
const modelId=(m:Model)=>JSON.stringify([m.provider,m.key]);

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
        ? row.number?'Версия '+row.number:revision?'Архивная версия '+revision.slice(0,8):'Без версии'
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

const roles=new Map([['designer','Проектировщик'],['reviewer','Инженер'],['library','Библиотека'],['system','Система']]);
const operations=new Map([['create','Создание'],['edit','Правка'],['review','Проверка'],['repair','Исправление'],['index','Индексация'],['probe','Проверка подключения']]);
const states=new Map([['answered','Ответ получен'],['invalid','Ответ не принят'],['failed','Ошибка'],['cancelled','Отменено'],['unknown','Нет подтверждения'],['started','В работе']]);
const date=new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'short'});
const clock=new Intl.DateTimeFormat('ru-RU',{hour:'2-digit',minute:'2-digit'});
const amount=(v:number|null)=>v===null?'Нет данных':v.toLocaleString('ru-RU',{maximumFractionDigits:6});

function Operations({records,data,open}:{records:Attempt[];data:Report;open:Props['onOpen']}){
  const [day,setDay]=useState<number>();
  const [limit,setLimit]=useState(25);
  const items=useMemo(()=>new Map(data.options.items.map(i=>[i.key,i])),[data]);
  const days=useMemo(()=>chartDays(records),[records]);
  const shown=day===undefined?records:records.filter(r=>dayOf(r.time)===day);
  const largest=days.reduce((max,d)=>Math.max(max,d.total??0),0);
  const currency=records.find(r=>r.amount!==null)?.currency;
  return <>
    {days.length>0?<div className="xp-chart" role="group" aria-label="Расходы по дням">
      {days.map(d=><button type="button" key={d.time} aria-pressed={day===d.time}
        title={d.missing?'Без стоимости '+d.missing:undefined}
        onClick={()=>{setDay(day===d.time?undefined:d.time);setLimit(25);}}>
        <span>{d.total===null?'Нет данных':amount(d.total)+' '+(currency??'')}</span>
        <i style={{height:d.total===null||!largest?0:Math.round(d.total/largest*62)}}/>
        <span>{date.format(d.time)}</span>
      </button>)}
    </div>:<p>В отчёте несколько валют. Стоимость каждой операции указана отдельно.</p>}
    <div className="xp-list-title"><h3>Операции{day!==undefined?' за '+date.format(day):''}</h3>
      {day!==undefined&&<Button size="sm" onClick={()=>setDay(undefined)}>Все дни</Button>}</div>
    {shown.slice(0,limit).map((r,i)=>{
      const item=items.get(r.item);
      const Icon=r.role==='reviewer'?ShieldCheck:DraftingCompass;
      const version=r.revision&&data.byRevision.find(s=>s.itemId===r.item&&s.key===r.revision&&s.available);
      return <details className="xp-row" key={r.time+'-'+i}>
        <summary><Icon size={17} aria-hidden="true"/>
          <span>{item?.title||operations.get(r.operation)||'Операция'}
            <small>{date.format(r.time)} в {clock.format(r.time)}, {account(r.user)}</small></span>
          <span>{amount(r.amount)} {r.amount!==null&&r.currency}</span><ChevronDown size={16} aria-hidden="true"/>
        </summary>
        <div>
          <strong>{operations.get(r.operation)||'Операция'}</strong>
          <span>{roles.get(r.role)||'Роль не указана'}</span><span>{r.model}</span>
          <span>{states.get(r.state)||'Статус не указан'}</span>
          <span>Входные токены {r.input||'не указаны'}</span><span>Выходные токены {r.output||'не указаны'}</span>
          {item?.available&&(!r.revision||version)&&<Button size="sm" onClick={()=>open(r.item,r.revision||undefined)}>
            {version?'Открыть версию':'Открыть изделие'}</Button>}
        </div>
      </details>;
    })}
    {shown.length>limit&&<Button size="sm" onClick={()=>setLimit(limit+25)}>Показать ещё</Button>}
  </>;
}

export function Expenses({onClose,onOpen,filters=initialFilters,onFilters,onDenied}:Props){
  const [group,setGroup]=useState<Group|'operations'>('operations');
  const [records,setRecords]=useState<Attempt[]|null>();
  const [data,setData]=useState<Report>();
  const [attempt,setAttempt]=useState(0);
  const [busy,setBusy]=useState(true);
  const [error,setError]=useState('');
  const invalid=!!filters.from&&!!filters.to&&filters.from>filters.to;
  const query=params(filters);
  useEffect(()=>{
    if(invalid)return;
    const controller=new AbortController();
    const {signal}=controller;
    setError('');setBusy(true);setRecords(undefined);
    async function read(){
      const get=async(path:string)=>{
        const res=await fetch('studio-api/expenses'+path+query,{signal,cache:'no-store'});
        if(!res.ok){
          if(!signal.aborted&&(res.status===401||res.status===403))onDenied?.(res.status);
          throw Error();
        }
        return res;
      };
      try{
        const report=await (await get('')).json() as Report;
        if(signal.aborted)return;
        setData(report);setBusy(false);
        if(!report.total.attempts)return;
        try{
          const rows=readAttempts(await (await get('.csv')).text());
          if(!signal.aborted)setRecords(rows.length===report.total.attempts?rows:null);
        }catch{if(!signal.aborted)setRecords(null);}
      }catch{
        if(!signal.aborted){setData(undefined);setError('Не удалось получить расходы. Обновите отчёт.');setBusy(false);}
      }
    }
    void read();
    return ()=>controller.abort();
  },[query,invalid,attempt,onDenied]);
  const change=(name:keyof Filters)=>(e:{target:{value:string}})=>{
    const value=e.target.value;
    onFilters?.({...filters,[name]:value});
  };
  const options=data?.options;
  const ready=!invalid&&!busy&&!error&&data&&data.total.attempts>0;
  const selectedModel=filters.model&&JSON.parse(filters.model);
  return <section className="studio-expenses" aria-labelledby="xp-title">
      <header>
        <h2 id="xp-title">Расходы команды</h2>
        {ready&&<ButtonLink size="sm" href={'studio-api/expenses.csv'+query} download title="Скачать расходы за выбранный период" icon={<Download size={15}/>}>CSV</ButtonLink>}
        <IconButton icon={<RefreshCw size={16}/>} label="Обновить отчёт" onClick={()=>setAttempt(n=>n+1)} disabled={busy&&!invalid}/>
        <IconButton icon={<X size={19}/>} label="Закрыть расходы" onClick={onClose}/>
      </header>
      <div className="xp-filters">
        <TextField type="date" label="Начало периода" value={filters.from} onChange={change('from')}/>
        <TextField type="date" label="Конец периода" value={filters.to} onChange={change('to')}/>
        <SelectField label="Сотрудник" value={filters.userId} onChange={change('userId')}>
          <option value="">Вся команда</option>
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
        <Button variant="ghost" size="sm" onClick={()=>onFilters?.(initialFilters)} disabled={!query}>Сбросить</Button>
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
            <Button variant="ghost" aria-pressed={group==='operations'} onClick={()=>setGroup('operations')}>Операции</Button>
            {(Object.keys(groups) as Group[]).map(k=><Button key={k} variant="ghost" aria-pressed={group===k} onClick={()=>setGroup(k)}>{groups[k]}</Button>)}
          </div>
          {group!=='operations'?<Details data={data} group={group} open={onOpen}/>:
            records===undefined?<p role="status">Загружаем операции…</p>:
            !records?<p role="status">Не удалось сверить операции. Обновите отчёт или посмотрите сводку по группам.</p>:
            <Operations records={records} data={data} open={onOpen}/>}
        </>}
  </section>;
}
