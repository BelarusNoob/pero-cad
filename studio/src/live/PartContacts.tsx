import {useState} from 'react';
import {ArrowUpRight, ChevronDown} from 'lucide-react';
import type {ContactReport, LiveArtifact} from './types';
import {partLookup} from './GeometryReview';

type Part=LiveArtifact['parts'][number];
type Pair=ContactReport['pairs'][number];
const number=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:3});

function measure(pair:Pair) {
  const {areaMm2,gapMm}=pair;
  if(gapMm!==0){
    const value=Math.abs(gapMm);
    return (gapMm>0?'Зазор ':'Наложение ')+(value<.001?'<0,001':number.format(value))+' мм';
  }
  return (areaMm2<.001?'<0,001':number.format(areaMm2))+' мм²';
}

type Props={part:Part;parts:Part[];contacts:ContactReport;onSelect:(id:string)=>void};

export function PartContacts(props:Props){
  const {contacts}=props;
  const [expanded,setExpanded]=useState(false);
  return <>
    <button type="button" className="lc-contact-toggle" aria-expanded={expanded}
      onClick={()=>setExpanded(!expanded)}>Примыкания<ChevronDown size={14}/></button>
    {expanded&&<section className="lc-contacts" aria-label="Примыкания детали">
      {contacts.coverage==='unavailable'?<p>Проверить примыкания не удалось.</p>:<>
        <Neighbors {...props}/>
        <p>Плоские грани в закрытом виде. Контакт не подтверждает крепление.</p>
        {contacts.coverage==='partial'&&<p>Проверка выполнена частично.</p>}
      </>}
      {contacts.notes.map((note,i)=><p key={i}>{note}</p>)}
    </section>}
  </>;
}

function Neighbors({part,parts,contacts,onSelect}:Props){
  const lookup=partLookup(parts);
  const id=part.sourceId;
  if(!lookup(id))return <p>Не удалось однозначно определить деталь.</p>;
  const groups:{[label:string]:Pair[]}={'Снизу':[],'Сверху':[],'Сбоку':[],'По глубине':[]};
  for(const pair of contacts.pairs){
    const {partIds:[first,second],axis}=pair;
    if(id!==first&&id!==second)continue;
    const label=axis==='x'?'Сбоку':axis==='z'?'По глубине':id===second?'Снизу':'Сверху';
    groups[label].push(pair);
  }
  const visible=Object.entries(groups).filter(([,pairs])=>pairs.length);
  if(contacts.unconnected.includes(id))return <p>Между деталью и остальным изделием есть зазор.</p>;
  return <>
    {contacts.islands?.some(group=>group.includes(id))&&<p>Между этой группой деталей и остальным изделием есть зазор.</p>}
    {!visible.length&&<p>Плоские примыкания не найдены.</p>}
    {visible.map(([label,pairs])=><div key={label} role="group" aria-label={label}>
      <strong>{label}</strong>
      {pairs.map((pair,index)=>{
        const [from,to]=pair.partIds;
        const neighbor=lookup(id===from?to:from);
        return neighbor?<button key={index} type="button" title="Показать на модели"
          onClick={()=>onSelect(neighbor.part.id)}>
          <span><ArrowUpRight size={14}/>{neighbor.label}</span>
          <span>{measure(pair)}</span>
        </button>:<p key={index}>Соседняя деталь недоступна.</p>;
      })}
    </div>)}
  </>;
}
