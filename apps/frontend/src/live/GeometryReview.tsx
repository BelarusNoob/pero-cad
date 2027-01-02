import { ArrowUpRight, ClipboardPenLine, TriangleAlert } from 'lucide-react';
import type { GeometryReview, LiveArtifact } from './types';
import { MotionChecks } from './MotionChecks';

const volume = new Intl.NumberFormat('ru-RU', {maximumFractionDigits:3});
const plural = new Intl.PluralRules('ru-RU');
type Part = LiveArtifact['parts'][number];

export function reviewNotice(review?:GeometryReview,motionCount=0) {
  if(!review)return;
  const {contacts}=review;
  const motion=motionCount?review.motion:undefined;
  const count=review.findings.length+(contacts?.unconnected.length??0)+(contacts?.islands?.length??0)+
    (motion?.findings.length??0);
  if(count){
    const category=plural.select(count);
    return count+' '+(category==='one'?'замечание':category==='few'?'замечания':'замечаний');
  }
  const checks=[review,contacts,motion].filter(check=>!!check);
  if(checks.every(check=>check.coverage==='unavailable'))return 'Проверка недоступна';
  if(checks.some(check=>check.coverage!=='checked')||!review.examined||motionCount&&(!motion||!motion.examined))
    return 'Не хватает данных';
}

export function partLookup(parts:Part[]){
  // Имя детали может повторяться, а идентификаторы сцены меняются после записи B3D.
  const bySource=new Map<string,Part|null>();
  const names=new Map<string,number>();
  const labels=new Map<Part,string>();
  for(const part of parts){
    const count=(names.get(part.name)??0)+1;
    names.set(part.name,count);
    labels.set(part,part.name+' №'+count);
    bySource.set(part.sourceId,bySource.has(part.sourceId)?null:part);
  }
  return (id:string)=>{
    const part=bySource.get(id);
    return part?{part,label:names.get(part.name)===1?part.name:labels.get(part)!}:undefined;
  };
}

export function ReviewDetails({parts,review,motions,onSelect,onPin}:{
  parts:Part[];review:GeometryReview;motions:LiveArtifact['motions'];
  onSelect:(part:Part)=>void;onPin?:(part:Part)=>void;
}){
  const {coverage,examined,findings,notes,contacts}=review;
  const title=coverage==='unavailable'?'Проверка пересечений недоступна':
    coverage==='partial'?'Проверка пересечений выполнена частично':
    findings.length?'Проверка пересечений':motions.length?'В закрытом виде пересечений не найдено':
      examined?'Пересечений не найдено':'Нет пар для сравнения';
  const isolated=contacts?[...contacts.unconnected.map(id=>[id]),...contacts.islands??[]]:[];
  const lookup=partLookup(parts);
  function target(id:string,index:number){
    const data=lookup(id);
    if(!data)return <span key={index} className="lc-review-missing">Деталь недоступна</span>;
    const {part,label}=data;
    return <div key={index} className="lc-review-part">
      <button onClick={()=>onSelect(part)} aria-label={'Выбрать деталь «'+label+'»'} title="Показать на модели">
        <ArrowUpRight size={15}/><span>{label}</span>
      </button>
      {onPin&&<button onClick={()=>onPin(part)} aria-label={'Добавить пометку к детали «'+label+'»'}
        title="Добавить пометку"><ClipboardPenLine size={16}/></button>}
    </div>;
  }
  return <section className="lc-review" aria-label="Геометрия модели">
    {review.motion&&motions.length>0&&<MotionChecks report={review.motion} motions={motions} parts={parts} target={target}/>}
    {contacts && <div className="lc-contact-summary">
      <h3>{(isolated.length>0 || contacts.coverage!=='checked')&&<TriangleAlert size={16}/>}
        {contacts.coverage==='partial'?'Примыкания проверены частично':contacts.coverage==='unavailable'
          ?'Примыкания недоступны':isolated.length?'Детали с зазором':'Примыкания'}
      </h3>
      {isolated.length>0 && <>
        <p>Проверьте, как закреплены эти детали. Между ними и остальной моделью есть зазор.</p>
        <ol>{isolated.map((group,i)=><li key={i}>
          {group.length>1&&<div className="lc-review-heading"><strong>Отдельная группа</strong></div>}
          {group.map(target)}
        </li>)}</ol>
      </>}
      {contacts.notes.map((note,i)=><p key={i}>{note}</p>)}
      {contacts.coverage!=='unavailable'&&<p>Площади контакта доступны в карточке выбранной детали.</p>}
    </div>}
    <h3>{(findings.length>0 || coverage!=='checked')&&<TriangleAlert size={16}/>}{title}</h3>
    {coverage!=='unavailable'&&<small>Пар в проверке — {examined.toLocaleString('ru-RU')}</small>}
    {coverage!=='unavailable'&&<p>Проверено в закрытом виде по сетке B3D. У изогнутых поверхностей возможны погрешности. Контакт деталей не подтверждает крепление.</p>}
    {notes.map((note,i)=><p key={i}>{note}</p>)}
    {findings.length>0&&<ol>
      {findings.map(({kind,partIds,volumeMm3},i)=><li key={i}>
        <div className="lc-review-heading">
          <strong>{kind==='duplicate'?'Совпадение деталей':'Возможное пересечение'}</strong>
          <span title="Общий объём двух деталей">{volumeMm3<0.001?'<0,001':volume.format(volumeMm3)} мм³</span>
        </div>
        {partIds.map(target)}
      </li>)}
    </ol>}
  </section>;
}
