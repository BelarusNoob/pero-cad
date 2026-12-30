import {useEffect, useId, useLayoutEffect, useRef, useState} from 'react';
import {ArrowUpRight, ChevronDown, Download, Ruler} from 'lucide-react';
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
const runnerUrl=(itemId:string,jobId:string)=>
  'studio-api/items/'+encodeURIComponent(itemId)+'/jobs/'+encodeURIComponent(jobId)+'/runners';
const articleKey=(item:{maker:string;article:string})=>JSON.stringify([item.maker,item.article]);
const drawerForms=new Intl.PluralRules('ru');
function drawerCount(n:number){
  const form=drawerForms.select(n);
  return n+' '+(form==='one'?'ящик':form==='few'?'ящика':'ящиков');
}

function receipt(data:Receipt){
  return data&&typeof data.maker==='string'&&typeof data.article==='string'&&typeof data.title==='string'&&
    typeof data.drawerKey==='string'&&!!data.drawerKey&&
    typeof data.status==='string'&&Object.hasOwn(statuses,data.status)&&Number.isFinite(data.minDepthMm)&&valid(data.freeDepthMm)&&
    Array.isArray(data.rows)&&data.rows.every(row=>row&&typeof row.label==='string'&&valid(row.actualMm)&&valid(row.requiredMm));
}

function trialGroup(data:unknown,articles:Map<string,Receipt[]>){
  if(!data||typeof data!=='object')return;
  const {maker,article,drawerKeys,meshes,runnerAxes,sha256}=data as Record<string,unknown>;
  if(typeof maker!=='string'||typeof article!=='string'||!Array.isArray(drawerKeys)||!drawerKeys.length||
    typeof meshes!=='number'||!Number.isSafeInteger(meshes)||meshes<=0||
    typeof runnerAxes!=='number'||!Number.isSafeInteger(runnerAxes)||runnerAxes<=0||
    typeof sha256!=='string'||!/^[a-f0-9]{64}$/i.test(sha256))return;
  const group=articles.get(articleKey({maker,article}));
  if(!group)return;
  const eligible=new Set(group.filter(r=>r.status==='candidate').map(r=>r.drawerKey));
  const keys=new Set<string>(drawerKeys);
  if(keys.size!==drawerKeys.length||drawerKeys.some(key=>!eligible.has(key)))return;
  return {group,keys,first:drawerKeys[0] as string};
}

type MeasurementProps=Pick<Props,'itemId'|'jobId'|'number'>&{receipts:Receipt[];trial?:unknown};

export function Measurements({receipts,trial,itemId,jobId,number}:MeasurementProps){
  // Все артикулы используют один список ящиков. Порядок проверок может отличаться.
  const articles=new Map<string,Receipt[]>();
  const drawers=new Map<string,string>();
  const names=new Map<string,string[]>();
  for(const entry of receipts){
    const key=articleKey(entry);
    if(!articles.has(key))articles.set(key,[]);
    articles.get(key)!.push(entry);
    if(drawers.has(entry.drawerKey))continue;
    const label=displayText(entry.title);
    drawers.set(entry.drawerKey,label);
    if(!names.has(label))names.set(label,[]);
    names.get(label)!.push(entry.drawerKey);
  }
  const options=Array.from(articles.values());
  const file=trialGroup(trial,articles);
  const [article,setArticle]=useState(file?options.indexOf(file.group):0);
  const [drawer,setDrawer]=useState(file?.first??receipts[0].drawerKey);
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
    {choice?<Values choice={choice}>
      {file&&file.group===options[article]&&file.keys.has(drawer)&&
        <div className="lc-runner-trial">
          <strong>Редакция {number}, {drawerCount(file.keys.size)} с направляющими</strong>
          <a href={runnerUrl(itemId,jobId)+'/b3d'} download><Download size={15}/>Скачать B3D для примерки</a>
          <p>Откройте файл в разделе «Просмотр». Клипсы, посадка зацепов и присадка требуют проверки.
            В разных версиях БАЗИСа части направляющих могут двигаться по отдельности.</p>
          <strong>Передавать в производство пока нельзя.</strong>
        </div>}
    </Values>:<p role="status">Для этого ящика и артикула нет замеров.</p>}
  </>;
}

function Values({choice,children}:{choice:Receipt;children?:React.ReactNode}){
  return <>
    {children||<>
      <strong className={'lc-runner-result '+choice.status}>{statuses[choice.status]}</strong>
      <p>Замеры по файлу и образцу. Монтаж и присадка не подтверждены.</p>
    </>}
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
  const [data,setData]=useState<{receipts:Receipt[];trial?:unknown}>();
  const [error,setError]=useState(false);
  const [attempt,setAttempt]=useState(0);
  useEffect(()=>{
    if(!open||data)return;
    const controller=new AbortController();
    const {signal}=controller;
    setError(false);
    fetch(runnerUrl(itemId,jobId),{signal,cache:'no-store'}).then(async response=>{
      if(!response.ok)throw Error();
      const result=await response.json();
      if(result?.revisionId!==revisionId||!Array.isArray(result.receipts)||!result.receipts.every(receipt))throw Error();
      if(!signal.aborted)setData({receipts:result.receipts,trial:result.trial});
    }).catch(()=>{if(!signal.aborted)setError(true);});
    return ()=>controller.abort();
  },[open,itemId,jobId,revisionId,attempt,data]);
  useLayoutEffect(()=>{
    if(!open)return;
    const el=panel.current;
    const chat=el?.closest('.lc-messages');
    if(!el||!chat)return;
    const view=chat.getBoundingClientRect(),box=el.getBoundingClientRect();
    if(box.top<view.top || box.top>=view.bottom)return;
    // При прокрутке появляется кнопка перехода к последнему сообщению.
    if(box.bottom>view.bottom-36)chat.scrollTop+=box.top-view.top-6;
  },[open,error,data]);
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
        :!data?<p role="status">Загружаем замеры…</p>
        :!data.receipts.length?<p role="status">Для этой редакции нет сохранённых замеров.</p>
        :<Measurements {...data} itemId={itemId} jobId={jobId} number={number}/>}
    </div>
  </div>;
}
