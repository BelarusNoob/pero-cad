import type {AssemblyView} from './assembly';
import type {Inspection,MotionTarget,MountFinding,MountReport} from './types';
import type {Motion} from '../artifacts';
import {displayText} from './ChatText';
import {motionSummary} from './MotionChecks';

const matches=(a:MotionTarget,b:MotionTarget)=>
  a.jobId===b.jobId&&a.revisionId===b.revisionId&&a.sha256===b.sha256;
const text=(value:unknown)=>typeof value==='string'&&!!value.trim();
const count=(n:number)=>Number.isSafeInteger(n)&&n>=0;
const percent=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:1});
export function positionLabel(finding:MountFinding,channel?:Motion,label=channel?.label){
  if(!label)return {full:'Закрыто',amount:'Закрыто',name:''};
  const {fraction}=finding;
  const number=fraction>0&&fraction<.001?'<0,1':fraction<1&&fraction>.999?'>99,9':percent.format(100*fraction);
  const travel=channel&&motionSummary(channel,fraction,new Set(finding.partIds));
  const amount='на '+number+'%'+(travel?' ('+travel+')':'');
  const name=displayText(label);
  return {full:name+' '+amount,amount,name};
}

// В отчёте используются ID именно этого B3D, без поиска по названию детали
// или подстановки номеров из похожей редакции.
export function motionReport(value:unknown,target:MotionTarget):MountReport|undefined{
  const r=value as MountReport;
  if(!r||!matches(r,target)||!/^[a-f0-9]{64}$/.test(r.sha256)||
    !['checked','partial','unavailable'].includes(r.coverage)||
    ![r.examined,r.tested,r.unverified].every(count)||r.unverified>r.examined||
    !Array.isArray(r.notes)||!r.notes.every(text)||!Array.isArray(r.findings)||
    !Array.isArray(r.parts)||!r.parts.every(p=>p&&text(p.id)&&text(p.name)&&
      ['panel','solid','hardware'].includes(p.kind)&&(p.sourceId===undefined||text(p.sourceId)))||
    !Array.isArray(r.motions)||!r.motions.every(m=>m&&text(m.id)&&text(m.label)&&text(m.kind)&&
      count(m.tested)&&Array.isArray(m.requiresOpen)&&new Set(m.requiresOpen).size===m.requiresOpen.length))return;
  const parts=new Set(r.parts.map(p=>p.id));
  const motions=new Map(r.motions.map(m=>[m.id,m]));
  if(parts.size!==r.parts.length||motions.size!==r.motions.length||
    r.coverage==='unavailable'&&r.findings.length)return;
  // Сервер возвращает все предварительные открытия, в том числе вложенные.
  for(const m of r.motions){
    const required=new Set(m.requiresOpen);
    if(required.has(m.id))return;
    for(const id of required){
      const dependency=motions.get(id);
      if(!dependency||dependency.requiresOpen.some(key=>!required.has(key)))return;
    }
  }
  for(const f of r.findings){
    if(!f||!Array.isArray(f.partIds)||f.partIds.length!==2||f.partIds[0]===f.partIds[1]||
      !f.partIds.every(id=>parts.has(id))||!['travel','closed','seat','mechanism'].includes(f.kind)||
      !Number.isFinite(f.fraction)||f.fraction<0||f.fraction>1||
      (f.motionId===undefined?f.kind==='travel'||f.fraction!==0:!motions.has(f.motionId)||f.kind==='closed')||
      (f.beforeDrilling!==undefined&&f.beforeDrilling!==true))return;
    if(f.intersection==='volume'){
      if(typeof f.volumeMm3!=='number'||!Number.isFinite(f.volumeMm3)||f.volumeMm3<=0)return;
    }else if(f.intersection!=='crossing'||f.volumeMm3!==undefined)return;
  }
  return r;
}

export function inspectedPose(report:MountReport,index:number,artifact:AssemblyView):Inspection|undefined{
  const finding=report.findings[index];
  if(!finding||!matches(report,artifact)||artifact.sourceFormat!=='b3d')return;
  const {partIds,motionId}=finding;
  if(!partIds.every(id=>artifact.parts.filter(p=>p.id===id).length===1))return;
  const positions=new Map(artifact.motions.map(({id})=>[id,0]));
  if(positions.size!==artifact.motions.length)return;
  if(motionId!==undefined){
    const motion=report.motions.find(m=>m.id===motionId);
    if(!motion||!positions.has(motionId)||motion.requiresOpen.some(id=>!positions.has(id)))return;
    for(const id of motion.requiresOpen)positions.set(id,1);
    positions.set(motionId,finding.fraction);
  }
  return {artifact,positions,partIds,finding};
}
