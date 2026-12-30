import type { ReactNode } from 'react';
import { ChevronDown, TriangleAlert } from 'lucide-react';
import type { Motion } from '../artifacts';
import type { LiveArtifact, MotionReport } from './types';

const decimal=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:3});
const percent=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:1});

function amount(value:number){
  return value>0&&value<.001?'<0,001':decimal.format(value);
}

function opening(value:number) {
  if(value>0&&value<.001)return '<0,1%';
  if(value>.999&&value<1)return '>99,9%';
  return percent.format(value*100)+'%';
}

export function motionSummary(motion: Motion, fraction=1, involved?: ReadonlySet<string>) {
  const tracks=involved?motion.tracks.filter(t=>t.partIds.some(id=>involved.has(id))):motion.tracks;
  const travel=tracks.map(t=>t.type==='hinge'
    ? amount(Math.abs(t.angleDegrees)*fraction)+'°'
    : amount(Math.hypot(...t.offset)*fraction)+' мм');
  return [...new Set(travel)].join(', ');
}

export function motionLabels(motions: Motion[]) {
  const count = new Map<string, number>();
  for (const { label } of motions) count.set(label, 1 + (count.get(label) ?? 0));
  const seen = new Map<string, number>();
  return motions.map(({ label }) => {
    const n = (seen.get(label) ?? 0) + 1;
    seen.set(label, n);
    return count.get(label) === 1 ? label : label + ' №' + n;
  });
}

export function MotionChecks({report,motions,parts,target}:{
  report:MotionReport;motions:Motion[];parts:LiveArtifact['parts'];
  target:(id:string,index:number)=>ReactNode;
}){
  const {coverage,findings,notes}=report;
  const unavailable=coverage==='unavailable';
  const warning=findings.length>0;
  const title=unavailable?'Открывание не проверено':coverage==='partial'?'Открывание проверено частично':
    warning?'Помехи при открывании':'Проверка открывания';
  const labels=motionLabels(motions);
  // Номер детали в сетке отличается от исходного ID. Привязываем ход к дорожке именно этой детали.
  const partIds=new Map(parts.map(p=>[p.sourceId,p.id]));
  const movements=new Map(motions.map((motion,i)=>[motion.id,{motion,label:labels[i]}]));
  const ranges=report.motions.map(({id})=>movements.get(id)).filter(entry=>!!entry);
  const travel=ranges.length>0&&<dl>{ranges.map(({motion,label})=><div key={motion.id}>
    <dt>{label}</dt><dd>{motionSummary(motion)}</dd>
  </div>)}</dl>;
  return <section className="lc-opening-check" aria-label="Проверка открывания">
    <details open={warning}>
      <summary>{(warning||coverage!=='checked')&&<TriangleAlert size={16}/>}{title}<ChevronDown size={16}/></summary>
      {!unavailable&&<>
        {warning?<p>Возможное пересечение в указанных положениях.</p>:
          coverage==='checked'&&<p>В проверенных положениях пересечений не найдено.</p>}
        {warning&&<ol>{findings.map(({motionId,partIds:pair,fraction},i)=>{
          const entry=movements.get(motionId);
          const involved=new Set(pair.map(id=>partIds.get(id)).filter(id=>id!==undefined));
          const value=entry&&motionSummary(entry.motion,fraction,involved);
          return <li key={i}>
            <strong title={entry?.label}>{entry?.label??'Подвижная группа'}</strong>
            <div className="lc-review-heading">
              <span>Открыто на {opening(fraction)}</span>
              {value&&<span>{value}</span>}
            </div>
            {pair.map(target)}
          </li>;
        })}</ol>}
        {warning&&travel?<details><summary>Полный ход и углы<ChevronDown size={15}/></summary>{travel}</details>:travel}
        {!notes.length&&<p>Проверены отдельные положения. Между ними возможны помехи.</p>}
      </>}
      {notes.map((note,i)=><p key={i}>{note}</p>)}
      <p>Установку механизма нужно проверить отдельно.</p>
    </details>
  </section>;
}
