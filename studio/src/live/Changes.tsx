import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, Check, ChevronDown, Minus, Pencil, Plus, Search, X } from 'lucide-react';
import type { Revision } from './types';
import './changes.css';

type Props = {
  itemId: string;
  revisionId: string;
  revisions: Revision[];
  onSelect: (sourceId: string) => void;
  onClose: () => void;
};

type Part = {id:string; name:string};
type Difference = {
  changed: (Part & {previousName:string;fields:string[]})[];
  added: Part[];
  removed: Part[];
  unchanged: number;
};
const categories = ['changed','added','removed'] as const;
type Kind = typeof categories[number];
const captions = {changed:'Изменено',added:'Добавлено',removed:'Удалено'};
const icons = {changed:Pencil,added:Plus,removed:Minus};
const fields = new Map(Object.entries({
  name:'название', material:'материал', geometry:'геометрия', position:'положение',
  binding:'привязка', motion:'открывание', edges:'кромки', cuts:'обработка',
}));
type Row = Part & {kind:Kind; previousName?:string; details:string[]};

export function defaultBase(revisions:Revision[], current:string) {
  const index = revisions.findIndex(r=>r.id===current);
  if(index<0)return;
  const parent=revisions[index].parentId;
  if(parent && parent!==current && revisions.some(r=>r.id===parent))return parent;
  return revisions[index-1]?.id ?? revisions[index+1]?.id;
}

export function comparisonRows(data:Difference):Row[] {
  const names=new Map<string,number>();
  const seen=new Map<string,number>();
  for(const kind of categories)for(const {name} of data[kind])names.set(name,(names.get(name)??0)+1);
  // Нумеруем до фильтрации, чтобы поиск не менял номер одинаково названных деталей.
  function title(name:string){
    if(names.get(name)===1)return name;
    const i=(seen.get(name)??0)+1;
    seen.set(name,i);
    return name+' №'+i;
  }
  const rows:Row[]=data.changed.map(p=>({
    kind:'changed',id:p.id,name:title(p.name),
    previousName:p.previousName!==p.name?p.previousName:undefined,
    details:p.fields.map(f=>fields.get(f)??'другое свойство'),
  }));
  for(const kind of ['added','removed'] as const)
    for(const p of data[kind])rows.push({kind,id:p.id,name:title(p.name),details:[]});
  return rows;
}

const normalize=(text:string)=>text.trim().toLocaleLowerCase('ru-RU').replaceAll('ё','е');
export function selectRows(rows:Row[], query:string, kind?:Kind) {
  const term=normalize(query);
  return rows.filter(r=>(!kind || kind===r.kind) && (!term ||
    [r.name,r.previousName??'',r.id,captions[r.kind],...r.details].some(label=>normalize(label).includes(term))));
}

function Results({data,onPick}:{data:Difference;onPick:(id:string)=>void}) {
  const [query,setQuery]=useState('');
  const [filter,setFilter]=useState<Kind>();
  const rows=useMemo(()=>comparisonRows(data),[data]);
  const shown=selectRows(rows,query,filter);
  if(!rows.length)return <p className="cad-diff-empty" role="status">Изменений нет. Деталей без изменений — {data.unchanged}.</p>;
  return <>
    <div className="cad-diff-kinds" role="group" aria-label="Виды изменений">
      {categories.map(kind=><button key={kind} aria-pressed={kind===filter} disabled={data[kind].length===0}
        onClick={()=>setFilter(kind===filter?undefined:kind)}>
        <strong>{data[kind].length}</strong>{captions[kind]}
      </button>)}
    </div>
    <div className="cad-diff-total"><span><Check size={14}/>Без изменений</span>{data.unchanged}</div>
    <label className="cad-diff-find"><Search size={15}/>
      <input type="search" aria-label="Поиск по изменениям" placeholder="Деталь или свойство" value={query}
        onChange={event=>setQuery(event.target.value)} />
    </label>
    <ul className="cad-diff-rows" aria-label="Изменения деталей" key={JSON.stringify([filter,query])}>
      {shown.map(row=>{
        const Icon=icons[row.kind];
        const description=<>
          <Icon size={15} aria-hidden="true"/>
          <span>
            <strong>{row.name}</strong>
            <small>{row.details.length?row.details.join(', '):captions[row.kind]}</small>
            {row.previousName&&<small>Раньше «{row.previousName}»</small>}
          </span>
        </>;
        return <li key={row.id}>
          {row.kind==='removed'
            ? <div>{description}</div>
            : <button title="Показать деталь в модели" onClick={()=>onPick(row.id)}>
              {description}<ArrowUpRight size={16} aria-hidden="true"/>
            </button>}
        </li>;
      })}
      {!shown.length&&<li className="cad-diff-empty">Ничего не найдено</li>}
    </ul>
  </>;
}

function Report({url,onPick}:{url:string;onPick:(id:string)=>void}){
  const [data,setData]=useState<Difference>();
  const [error,setError]=useState(false);
  const [attempt,setAttempt]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    const {signal}=controller;
    fetch(url,{signal,headers:{'X-Pero-Request':'1'}}).then(async response=>{
      if(!response.ok)throw new Error();
      const result:Difference=await response.json();
      if(!signal.aborted)setData(result);
    }).catch(()=>{if(!signal.aborted)setError(true);});
    return ()=>controller.abort();
  },[url,attempt]);
  if(error)return <div className="cad-diff-empty" role="alert">
    Не удалось сравнить редакции.
    <button onClick={()=>{setError(false);setAttempt(i=>i+1);}}>Повторить</button>
  </div>;
  if(!data)return <p className="cad-diff-empty" role="status">Сравниваем детали…</p>;
  return <Results data={data} onPick={onPick}/>;
}

function Panel({itemId,revisionId,revisions,onSelect,onClose}:Props) {
  const [chosen,setChosen]=useState<string>();
  const current=revisions.find(r=>r.id===revisionId);
  const numbers=new Map(revisions.map((r,i)=>[r.id,i+1]));
  const before=chosen && chosen!==revisionId && numbers.has(chosen)?chosen:defaultBase(revisions,revisionId);
  if(!before || !current)return null;
  const url='/studio-api/items/'+encodeURIComponent(itemId)+'/revisions/'+encodeURIComponent(revisionId)+'/compare/'+encodeURIComponent(before);
  return <section className="cad-diff" role="region" aria-label="Сравнение редакций" data-menu="">
    <header>
      <h2>Изменения в редакции {numbers.get(revisionId)}</h2>
      <button className="icon" aria-label="Закрыть сравнение" onClick={onClose}><X size={17}/></button>
    </header>
    <label className="cad-diff-select">Сравнить с
      <select aria-label="Редакция для сравнения" value={before} onChange={event=>setChosen(event.target.value)}>
        {revisions.filter(r=>r.id!==revisionId).map(r=><option key={r.id} value={r.id}>
          Редакция {numbers.get(r.id)}{r.id===current.parentId?' (основа)':''}
        </option>)}
      </select>
      <ChevronDown size={14} aria-hidden="true"/>
    </label>
    <Report key={url} url={url} onPick={id=>{onSelect(id);onClose();}}/>
  </section>;
}

export function Changes(props:Props){
  return <Panel key={props.itemId+'/'+props.revisionId} {...props}/>;
}
