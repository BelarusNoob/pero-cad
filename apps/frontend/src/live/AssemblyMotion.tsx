import {useEffect,useId,useRef,useState,type ReactNode} from 'react';
import {Box,ScanSearch} from 'lucide-react';
import {displayText} from './ChatText';
import {assemblyUrl} from './assembly';
import {inspectedPose,motionReport,positionLabel} from './assembly-motion';
import type {InspectionActions,MotionTarget,MountFinding,MountReport} from './types';
import './assembly-motion.css';

type Props={itemId:string;target:MotionTarget;children:ReactNode;inspection?:InspectionActions};
type State='pending'|'missing'|'error'|MountReport;
const format=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:3});
const kindLabel={travel:'При открывании',closed:'В закрытом положении',seat:'Посадка на опору',mechanism:'Внутри механизма'};

function intersection(f:MountFinding){
  const before=f.beforeDrilling?' до вычета сверлений':'';
  if(f.intersection==='crossing')return 'Поверхности пересекаются'+before+'. Объём не подтверждён.';
  const amount=f.volumeMm3!<.001?'<0,001':format.format(f.volumeMm3!);
  return 'Объём пересечения'+before+' '+amount+' мм³.';
}

export function MotionResults({report,inspection}:{report:MountReport;inspection?:InspectionActions}){
  const [limit,setLimit]=useState(5);
  const {coverage,findings,motions,notes,examined,tested,unverified}=report;
  const parts=new Map(report.parts.map(p=>[p.id,displayText(p.name)]));
  const channels=new Map(motions.map(m=>[m.id,m]));
  const obstacles:number[]=[],contacts:number[]=[];
  findings.forEach((f,i)=>{
    const check=f.kind==='seat'||f.kind==='mechanism'||f.beforeDrilling;
    (check?contacts:obstacles).push(i);
  });
  function rows(indices:number[]){
    return <ol>{indices.slice(0,limit).map(index=>{
      const hit=findings[index];
      const motion=hit.motionId?channels.get(hit.motionId):undefined;
      const pose=inspection&&inspectedPose(report,index,inspection.artifact);
      const channel=pose&&pose.artifact.motions.find(m=>m.id===hit.motionId);
      const caption=positionLabel(hit,channel,motion?.label).full;
      return <li key={index}>
        <strong>{kindLabel[hit.kind]}</strong>
        <span className="lc-hit-pair">{hit.partIds.map(id=><span key={id}>{parts.get(id)}</span>)}</span>
        <span>{intersection(hit)}</span>
        {!!motion?.requiresOpen.length&&<span>Предварительно открываем {motion.requiresOpen.map(id=>
          displayText(channels.get(id)!.label)).join(', ')}.</span>}
        {inspection&&pose?<button type="button" aria-pressed={inspection.current?.finding===hit}
          aria-label={'Показать положение в 3D, '+caption+', '+hit.partIds.map(id=>parts.get(id)).join(' и ')}
          onClick={()=>inspection.show(pose)} title="Показать положение и обе детали в 3D">
          <Box size={15} aria-hidden="true"/>{caption}
        </button>:<span>{caption}{inspection&&'. Не удалось связать детали с открытой моделью.'}</span>}
      </li>;
    })}</ol>;
  }
  return <section className="lc-hit-report" aria-label="Результаты проверки открывания">
    <strong role="status">{coverage==='unavailable'?'Открывание не проверено':
      coverage==='partial'?'Открывание проверено частично':'Проверка открывания'}</strong>
    {coverage!=='unavailable'&&<>
      {!examined&&!tested?<p>В проверенных положениях нет пар для точного замера пересечения.
        {' '}Для деталей без 3D-геометрии нужна отдельная проверка.</p>:<dl>
        <div><dt>Пар деталей</dt><dd>{examined}</dd></div>
        <div><dt>Точных замеров</dt><dd>{tested}</dd></div>
        {unverified>0&&<div><dt>Пар без подтверждённого объёма</dt><dd>{unverified}</dd></div>}
      </dl>}
      {!motions.length&&<p>В сборке нет записанных движений.{tested>0&&' Проверено закрытое положение.'}</p>}
      {!findings.length&&coverage==='checked'&&tested>0&&
        <p>В проверенных положениях пересечений не найдено.</p>}
      {findings.length>0&&!inspection&&<p>Для перехода к положению сначала нажмите «Показать в 3D» у этой сборки.</p>}
      {!!obstacles.length&&<>
        <strong>Возможные помехи ({obstacles.length})</strong>{rows(obstacles)}
      </>}
      {!!contacts.length&&<>
        <strong>Сверить посадку и работу узла ({contacts.length})</strong>
        <p>Эти пересечения сами по себе не доказывают, что детали мешают друг другу.</p>
        {rows(contacts)}
      </>}
      {Math.max(obstacles.length,contacts.length)>limit&&<button type="button" onClick={()=>setLimit(n=>n+10)}>
        Показать ещё
      </button>}
    </>}
    {notes.map((note,i)=><p key={i}>{displayText(note)}</p>)}
  </section>;
}

// Экземпляр принадлежит одной проверяемой сборке. При выборе иной редакции
// результат остаётся в истории исходного ответа и сам не перемещает модель.
export function AssemblyMotion({itemId,target,children,inspection}:Props){
  const [state,setState]=useState<State>();
  const [open,setOpen]=useState(false);
  const request=useRef<AbortController|undefined>(undefined);
  const id=useId();
  useEffect(()=>()=>request.current?.abort(),[]);
  async function check(){
    if(typeof state==='object'){setOpen(!open);return;}
    if(state==='pending')return;
    setOpen(true);
    setState('pending');
    const controller=new AbortController();
    request.current=controller;
    const {signal}=controller;
    try{
      const response=await fetch(assemblyUrl(itemId,target.jobId)+'/motion',{signal,cache:'no-store'});
      const report=response.ok?motionReport(await response.json(),target):undefined;
      if(!signal.aborted)setState(report??(response.status===404?'missing':'error'));
    }catch{if(!signal.aborted)setState('error');}
  }
  return <>
    <div className="lc-assembly-actions">
      {children}
      <button type="button" disabled={state==='pending'} aria-controls={id} aria-expanded={open} onClick={check}>
        <ScanSearch size={15} aria-hidden="true"/>
        {state==='pending'?'Проверяем открывание…':typeof state==='object'?(open?'Скрыть проверку':'Показать проверку'):
          state?'Повторить проверку':'Проверить открывание'}
      </button>
    </div>
    <div id={id} hidden={!open}>
      {state==='missing'&&<p role="status">Для этой редакции проверка открывания недоступна.</p>}
      {state==='error'&&<p role="alert">Не удалось подтвердить результаты проверки открывания этой сборки.</p>}
      {typeof state==='object'&&<MotionResults report={state} inspection={inspection}/>}
    </div>
  </>;
}
