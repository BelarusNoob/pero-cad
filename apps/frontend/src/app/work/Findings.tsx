import {useMemo} from 'react';
import {CircleAlert} from 'lucide-react';
import type {FindingFocus,LiveArtifact} from '../../live/types';
import {partLookup} from '../../live/GeometryReview';
import {Button} from '../ui';
import {Mention,useMentions} from './Mention';
import './Findings.css';

type Issue={title:string;description:string;labels:string[];sources:string[];focus?:FindingFocus};
const percent=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:1});

export function reviewFindings(artifact:LiveArtifact) {
  const {geometryReview:review,motions,parts}=artifact;
  const lookup=partLookup(parts);
  const issues:Issue[]=[], missing:string[]=[];
  function problem(title:string,description:string,sources:string[]){
    const matches=sources.map(lookup);
    const partIds=matches.flatMap(m=>m?[m.part.id]:[]);
    const complete=partIds.length>0&&partIds.length===sources.length&&new Set(partIds).size===sources.length;
    issues.push({title,description,sources,labels:matches.flatMap(m=>m?[m.label]:[]),
      focus:complete?{artifact,partIds}:undefined});
  }
  if(!review)return {issues,missing:['Нет отчёта о геометрии. Нужна проверка этой версии.']};
  const {contacts,motion}=review;
  if(review.coverage!=='checked'||!review.examined)missing.push(
    review.coverage==='partial'?'Сверьте зазоры и пересечения в непроверенных парах деталей.':
      'Недостаточно данных для сравнения деталей. Нужна геометрия проверяемого узла.');
  if(contacts&&contacts.coverage!=='checked')missing.push('Уточните, как детали соединены с корпусом.');
  if(motions.length&&(!motion||motion.coverage!=='checked'||!motion.examined))
    missing.push('Ход механизма не подтверждён. Нужны данные о движении и зазорах по всему ходу.');
  for(const finding of review.findings)problem(
    finding.kind==='duplicate'?'Совпадение деталей':'Возможное пересечение',
    finding.kind==='duplicate'?'Проверьте, не повторяется ли одна деталь в сборке.':'Проверьте взаимное положение и зазор между деталями.',
    finding.partIds);
  if(contacts){
    for(const id of contacts.unconnected)problem('Зазор у детали','Проверьте крепление к остальной конструкции.',[id]);
    for(const group of contacts.islands??[])problem('Зазор у группы деталей','Проверьте, как группа закреплена на корпусе.',group);
  }
  for(const finding of motion?.findings??[]){
    const position=percent.format(finding.fraction*100)+'%';
    problem('Помеха при открывании','Возможно пересечение при открывании на '+position+'. Подсветка показывает детали в текущем положении.',finding.partIds);
  }
  return {issues,missing};
}

// Ссылки на сетку действуют только для точного экземпляра текущей модели.
export function visibleFocus(artifact:LiveArtifact,focus?:FindingFocus) {
  return focus?.artifact===artifact?focus.partIds:undefined;
}

export function Findings({artifact,onInspect,compact=false}:{
  artifact:LiveArtifact;onInspect?:(focus:FindingFocus)=>void;compact?:boolean;
}){
  const {issues,missing}=useMemo(()=>reviewFindings(artifact),[artifact]);
  const revisionId=useMentions()?.revisionId;
  const review=artifact.geometryReview;
  if(compact&&(!review||!issues.length&&!missing.length))return null;
  const problem=({title,labels,sources,description,focus}:Issue,index:number)=><div className="finding-problem" key={index}>
    <strong><CircleAlert aria-hidden="true" size={16}/>{title}</strong>
    {compact&&revisionId&&focus?<span className="mention-list">{labels.map((label,i)=>
      <Mention key={sources[i]} target={{revisionId,partId:sources[i]}} label={label}/>)}</span>:
      labels.length>0&&<span>{labels.join(', ')}</span>}
    <p>{description}</p>
    {!focus?<small>Нет однозначной связи с деталями этой модели.</small>:
      onInspect&&<Button size="sm" variant="ghost" onClick={()=>onInspect(focus)}>Осмотреть узел</Button>}
  </div>;
  return <section className="work-findings" aria-label="Замечания и проверка модели">
    {!compact&&review&&review.coverage!=='unavailable'&&review.examined>0&&<p>
      Проверено пар в закрытом виде — {review.examined.toLocaleString('ru-RU')}.
    </p>}
    {issues.length>0&&problem(issues[0],0)}
    {issues.length>1&&<details><summary>Ещё замечания ({issues.length-1})</summary>{issues.slice(1).map(problem)}</details>}
    {missing.length>0&&<div className="finding-limit">
      <strong>Не хватает данных</strong>
      {missing.map(text=><p key={text}>{text}</p>)}
    </div>}
    {!compact&&<small>Независимая проверка недоступна. До заключения инженера по этой сборке выдача B3D закрыта.</small>}
  </section>;
}
