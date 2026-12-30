import {useEffect, useId, useLayoutEffect, useRef, useState} from 'react';
import {ArrowUpRight, ChevronDown, Ruler} from 'lucide-react';
import {displayText} from './ChatText';

type Props={
  itemId:string;jobId:string;revisionId:string;number:number;current:boolean;onRevision:(id:string)=>void;
};
type Row={label:string;actualMm:number|null;requiredMm:number|null};
type Receipt={
  maker:string;article:string;title:string;drawerKey:string;status:keyof typeof statuses;
  minDepthMm:number;freeDepthMm:number|null;rows:Row[];
};
const statuses={
  blocked:'Не подходит',incomplete:'Нужна дополнительная проверка',
  change:'Нужно изменить конструкцию',candidate:'Можно перейти к примерке',
};
const mm=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:6});
const size=(n:number|null)=>n===null?'Нет данных':mm.format(n);
const valid=(value:unknown)=>value===null||Number.isFinite(value);

function receipt(data:Receipt){
  return data&&typeof data.maker==='string'&&typeof data.article==='string'&&typeof data.title==='string'&&
    typeof data.drawerKey==='string'&&!!data.drawerKey&&
    typeof data.status==='string'&&Object.hasOwn(statuses,data.status)&&Number.isFinite(data.minDepthMm)&&valid(data.freeDepthMm)&&
    Array.isArray(data.rows)&&data.rows.every(row=>row&&typeof row.label==='string'&&valid(row.actualMm)&&valid(row.requiredMm));
}

function Measurements({receipts}:{receipts:Receipt[]}){
  // Все артикулы используют один список ящиков. Порядок проверок может отличаться.
  const articles=new Map<string,Receipt[]>();
  const drawers=new Map<string,string>();
  const names=new Map<string,string[]>();
  for(const entry of receipts){
    const key=JSON.stringify([entry.maker,entry.article]);
    if(!articles.has(key))articles.set(key,[]);
    articles.get(key)!.push(entry);
    if(drawers.has(entry.drawerKey))continue;
    const label=displayText(entry.title);
    drawers.set(entry.drawerKey,label);
    if(!names.has(label))names.set(label,[]);
    names.get(label)!.push(entry.drawerKey);
  }
  const options=Array.from(articles.values());
  const [article,setArticle]=useState(0);
  const [drawer,setDrawer]=useState(receipts[0].drawerKey);
  const choice=options[article].find(item=>item.drawerKey===drawer);
  return <>
    <div className="lc-runner-selects">
      <label>Артикул <span aria-hidden="true">{displayText(options[article][0].maker)}</span>
        <select aria-label="Артикул" value={article} onChange={e=>setArticle(Number(e.target.value))}>
          {options.map(([item],i)=><option key={i} value={i}>{displayText(item.article)}
            {options.some(([other],j)=>j!==i&&other.article===item.article)?' ('+displayText(item.maker)+')':''}</option>)}
        </select>
      </label>
      <label>Ящик
        <select value={drawer} onChange={e=>setDrawer(e.target.value)}>
          {Array.from(drawers,([key,label])=>{
            const keys=names.get(label)!;
            return <option key={key} value={key}>{label}{keys.length>1?' №'+(keys.indexOf(key)+1):''}</option>;
          })}
        </select>
      </label>
    </div>
    {choice?<Values choice={choice}/>:<p role="status">Для этого ящика и артикула нет замеров.</p>}
  </>;
}

function Values({choice}:{choice:Receipt}){
  return <>
    <strong className={'lc-runner-result '+choice.status}>{statuses[choice.status]}</strong>
    <p>Замеры по файлу и образцу. Монтаж и присадка не подтверждены.</p>
    <table aria-label="Замеры по файлу и образцу в миллиметрах">
      <thead><tr><th scope="col">Размер, мм</th><th scope="col">В модели</th><th scope="col">По образцу</th></tr></thead>
      <tbody>
        <tr><th scope="row">Свободная глубина</th>
          <td>{size(choice.freeDepthMm)}</td><td>от {size(choice.minDepthMm)}</td></tr>
        {choice.rows.map((row,i)=><tr key={i}>
          <th scope="row">{displayText(row.label)}</th><td>{size(row.actualMm)}</td><td>{size(row.requiredMm)}</td>
        </tr>)}
      </tbody>
    </table>
  </>;
}

export function RunnerMeasurements({itemId,jobId,revisionId,number,current,onRevision}:Props){
  const id=useId();
  const panel=useRef<HTMLDivElement>(null);
  const [open,setOpen]=useState(false);
  const [receipts,setReceipts]=useState<Receipt[]>();
  const [error,setError]=useState(false);
  const [attempt,setAttempt]=useState(0);
  useEffect(()=>{
    if(!open||receipts)return;
    const controller=new AbortController();
    const {signal}=controller;
    setError(false);
    const url='studio-api/items/'+encodeURIComponent(itemId)+'/jobs/'+encodeURIComponent(jobId)+'/runners';
    fetch(url,{signal,cache:'no-store'}).then(async response=>{
      if(!response.ok)throw Error();
      const data=await response.json();
      if(data?.revisionId!==revisionId||!Array.isArray(data.receipts)||!data.receipts.every(receipt))throw Error();
      if(!signal.aborted)setReceipts(data.receipts);
    }).catch(()=>{if(!signal.aborted)setError(true);});
    return ()=>controller.abort();
  },[open,itemId,jobId,revisionId,attempt,receipts]);
  useLayoutEffect(()=>{
    if(!open)return;
    const el=panel.current;
    const chat=el?.closest('.lc-messages');
    if(!el||!chat)return;
    const view=chat.getBoundingClientRect(),box=el.getBoundingClientRect();
    if(box.top<view.top || box.top>=view.bottom)return;
    // При прокрутке появляется кнопка перехода к последнему сообщению.
    if(box.bottom>view.bottom-36)chat.scrollTop+=box.top-view.top-6;
  },[open,error,receipts]);
  return <div ref={panel} className="lc-runner">
    <button type="button" className="lc-runner-toggle" aria-expanded={open} aria-controls={id} onClick={()=>setOpen(!open)}>
      <Ruler size={16}/>Замеры направляющих<ChevronDown size={14}/>
    </button>
    <div id={id} hidden={!open}>
      <div className="lc-runner-head">
        {current?<span>Редакция {number}</span>:<button type="button" onClick={()=>onRevision(revisionId)}>
          Открыть редакцию {number}<ArrowUpRight size={14}/>
        </button>}
      </div>
      {error?<p role="alert">Не удалось загрузить замеры. <button type="button" onClick={()=>setAttempt(n=>n+1)}>Повторить</button></p>
        :!receipts?<p role="status">Загружаем замеры…</p>
        :!receipts.length?<p role="status">Для этой редакции нет сохранённых замеров.</p>
        :<Measurements receipts={receipts}/>}
    </div>
  </div>;
}
