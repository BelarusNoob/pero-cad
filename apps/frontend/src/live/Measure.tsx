import { useEffect, useState } from 'react';
import { Ruler, X } from 'lucide-react';
import type { LiveArtifact } from './types';
import { spacing } from './spacing';
import './measure.css';

type Props={artifact:LiveArtifact; selected:string|null; onChange:(ids:Set<string>)=>void; compact?:boolean};
const mm=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2});

export function Measure({artifact,selected,onChange,compact}:Props){
  const [base,setBase]=useState<string>();
  const first=artifact.parts.find(part=>part.id===base);
  const second=selected===base?undefined:artifact.parts.find(part=>part.id===selected);
  const gap=first && second?spacing(first,second):undefined;
  useEffect(()=>{
    if(!selected)setBase(undefined);
    onChange(new Set(base&&selected?[base,selected]:[]));
  },[base,selected,onChange]);
  if(!selected)return null;
  if(!first)return <button className="live-measure-start" onClick={()=>setBase(selected)}
    aria-label="Измерить до другой детали" title="Измерить до другой детали">
    <Ruler size={15}/>{compact?'Измерить':'Измерить до другой детали'}
  </button>;
  return <section className="live-measure" aria-label="Замер между деталями">
    <div><span title={first.name}>От детали «{first.name}»</span>
      <button aria-label="Завершить замер" onClick={()=>setBase(undefined)}><X size={15}/></button>
    </div>
    {!gap?<p>Выберите вторую деталь на модели или в списке.</p>:<>
      <output>{gap.distance<.005?'Габариты соприкасаются или перекрываются':mm.format(gap.distance)+' мм между габаритами'}</output>
      <p>По ширине {mm.format(gap.width)} мм, высоте {mm.format(gap.height)} мм, глубине {mm.format(gap.depth)} мм.</p>
      <small>Замер по габаритам в закрытом положении. Вырезы и изгибы не учитываются.</small>
    </>}
  </section>;
}
