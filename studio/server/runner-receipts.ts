import type {Message} from '@earendil-works/pi-ai';
import {z} from 'zod';
import {storedPlacements} from '../agent/hardware-request.js';
import {validBearings,type BearingReport} from '../agent/bearing-report.js';
import {verifyThroughItem} from '../agent/through-mount.js';
const runnerLabel=z.string().min(1).max(256).refine(v=>v.trim()===v&&!/[\p{C}\p{Zl}\p{Zp}]/u.test(v));
import type {Snapshot} from '../agent/workspace.js';
import type {RunnerTrial,JointTrial,HardwareTrial,TrialFile} from '../agent/archive.js';

const mm=z.number().finite();
const measured=mm.nullable();
const status=z.enum(['candidate','blocked','incomplete','change']);
const id=z.string().min(1);
const dimensions=z.object({
  boxWidthMm:measured,leftDepthMm:mm,rightDepthMm:mm,
  bottomWidthMm:measured,bottomDepthMm:measured,bottomMm:measured,bottomBottomYMm:measured,
  leftWallBottomYMm:measured,rightWallBottomYMm:measured,
  leftGapMm:measured,rightGapMm:measured,travelMm:measured,
  facadeOffsetMm:measured,rightFacadeOffsetMm:measured,
});
const drawer=z.object({
  index:z.number().int().nonnegative(),
  parts:z.object({
    leftSide:id,rightSide:id,bottom:id.optional(),rear:id.optional(),facade:id.optional(),front:id.optional(),
    leftSupport:id.optional(),rightSupport:id.optional(),backSupport:id.optional(),
  }).strict(),
  report:z.object({maker:runnerLabel,article:runnerLabel,nominalMm:mm.positive(),
    revisionId:id,status,installed:z.literal(false).optional(),
    releaseAllowed:z.literal(false),drillingVerified:z.literal(false),
    actual:dimensions.extend({freeDepthMm:measured}),
    required:dimensions.extend({minDepthMm:mm.positive(),riseMm:mm}),
  }).strip(),
});
const reply=z.object({installed:z.literal(false),releaseAllowed:z.literal(false),checks:z.array(drawer),trial:z.unknown().optional()});

export type RunnerReceipt={
  maker:string;article:string;drawerKey:string;title:string;
  status:z.infer<typeof status>;
  minDepthMm:number;freeDepthMm:number|null;
  rows:{label:string;actualMm:number|null;requiredMm:number|null}[];
};

function rowsFor({actual:a,required:r}:z.infer<typeof drawer>['report']){
  const rows:RunnerReceipt['rows']=[];
  function row(label:string,actualMm:number|null,requiredMm:number|null){
    rows.push({label,actualMm,requiredMm});
  }
  function sides(label:string,left:number|null,right:number|null,target:number|null){
    if(left===right)row(label,left,target);
    else{
      row(label+' слева',left,target);
      row(label+' справа',right,target);
    }
  }
  const rise=(y:number|null)=>a.bottomBottomYMm===null||y===null?null:Math.round((a.bottomBottomYMm-y)*1e6)/1e6;
  row('Ширина короба',a.boxWidthMm,r.boxWidthMm);
  sides('Глубина короба',a.leftDepthMm,a.rightDepthMm,r.leftDepthMm);
  row('Зазор слева',a.leftGapMm,r.leftGapMm);
  row('Зазор справа',a.rightGapMm,r.rightGapMm);
  row('Ширина дна',a.bottomWidthMm,r.bottomWidthMm);
  row('Глубина дна',a.bottomDepthMm,r.bottomDepthMm);
  row('Толщина дна',a.bottomMm,r.bottomMm);
  sides('Подъём дна',rise(a.leftWallBottomYMm),rise(a.rightWallBottomYMm),r.riseMm);
  row('Ход ящика',a.travelMm,r.travelMm);
  if(a.facadeOffsetMm!==null||a.rightFacadeOffsetMm!==null)
    sides('Отступ фасада',a.facadeOffsetMm,a.rightFacadeOffsetMm,r.facadeOffsetMm);
  return rows;
}

function read(text:string){
  try{return reply.safeParse(JSON.parse(text));}
  catch{return;}
}

// В истории есть предыдущие ходы. При повторном ID нельзя определить, какой
// результат был выдан именно в запрошенном ходе, даже если операция называется так же.
export function uniqueCalls(history:readonly Message[],calls:ReadonlySet<string>){
  const found=new Set<string>(),duplicates=new Set<string>();
  for(const message of history){
    if(message.role!=='toolResult'||!calls.has(message.toolCallId))continue;
    if(found.has(message.toolCallId))duplicates.add(message.toolCallId);
    found.add(message.toolCallId);
  }
  for(const key of duplicates)found.delete(key);
  return found;
}

export function runnerReceipts(history:readonly Message[],calls:ReadonlySet<string>,snapshot:Snapshot):RunnerReceipt[]{
  const allowed=uniqueCalls(history,calls);
  if(!allowed.size)return [];
  const {scene}=snapshot.result;
  const all=[...scene.panels,...scene.solids??[]];
  const names=new Map(all.map(p=>[p.id,p.name]));
  const {parts:measured,slides,rotations}=snapshot.artifact.readback;
  const measuredIds=new Set(measured.map(p=>p.id));
  if(names.size!==all.length||measuredIds.size!==measured.length)return [];
  const owners=new Map<string,string>();
  for(const motion of [...slides,...rotations]){
    for(const part of motion.movingIds){
      if(owners.has(part))return [];
      owners.set(part,motion.id);
    }
  }

  const results=new Map<string,RunnerReceipt>();
  for(const entry of history){
    if(entry.role!=='toolResult'||entry.toolName!=='assess_runner'||entry.isError!==false||
      !allowed.has(entry.toolCallId)||!Array.isArray(entry.content)||entry.content.length!==1||
      entry.content[0]?.type!=='text')continue;
    const parsed=read(entry.content[0].text);
    if(!parsed?.success)continue;
    for(const [position,{parts,report,index}] of parsed.data.checks.entries()){
      const {maker,article,status,actual,required,revisionId}=report;
      if(revisionId!==snapshot.id||index!==position)continue;
      const keys=Object.values(parts);
      if(keys.some(key=>!names.has(key)||!measuredIds.has(key))||new Set(keys).size!==keys.length)continue;
      const moving=owners.get(parts.leftSide);
      if([parts.rightSide,parts.facade,parts.bottom,parts.rear,parts.front]
        .some(key=>key!==undefined&&owners.get(key)!==moving))continue;
      if([parts.leftSupport,parts.rightSupport,parts.backSupport]
        .some(key=>key!==undefined&&owners.has(key)))continue;
      // Названия фасадов могут повторяться. Индекс внутри отдельного вызова
      // меняется при повторной сверке части ящиков в другом порядке.
      const drawerKey=JSON.stringify([parts.leftSide,parts.rightSide]);
      const key=JSON.stringify([maker,article,drawerKey]);
      results.set(key,{maker,article,drawerKey,status,title:names.get(parts.facade??'')||names.get(parts.leftSide)||'Ящик '+(index+1),
        minDepthMm:required.minDepthMm,freeDepthMm:actual.freeDepthMm,rows:rowsFor(report)});
    }
  }
  return Array.from(results.values());
}

export function visibleTrial(history:readonly Message[],calls:ReadonlySet<string>,snapshot:Snapshot,
  trial?:Omit<RunnerTrial,'b3d'>,receipts=runnerReceipts(history,calls,snapshot)){
  if(!trial||trial.revisionId!==snapshot.id||!calls.has(trial.callId))return;
  const {maker,article,drawerKeys,meshes,runnerAxes,sha256}=trial;
  const same=(receipt:RunnerReceipt)=>receipt.article===article&&receipt.maker===maker&&receipt.status==='candidate';
  const record=history.find(m=>m.role==='toolResult'&&m.toolCallId===trial.callId);
  if(record?.role!=='toolResult'||record.content[0]?.type!=='text')return;
  const parsed=read(record.content[0].text);
  if(!parsed?.success||!z.object({created:z.literal(true),drawers:z.literal(drawerKeys.length),
    meshes:z.literal(meshes),runnerAxes:z.literal(runnerAxes)}).safeParse(parsed.data.trial).success)return;
  const original=runnerReceipts(history,new Set([trial.callId]),snapshot);
  if(!drawerKeys.length||original.length!==drawerKeys.length||
    !original.every((r,i)=>same(r)&&r.drawerKey===drawerKeys[i])||
    !drawerKeys.every(key=>receipts.some(r=>r.drawerKey===key&&same(r))))return;
  return {maker,article,drawerKeys,meshes,runnerAxes,sha256,...(trial.notes&&{notes:trial.notes})};
}

export function visibleJoints(history:readonly Message[],runnerCalls:ReadonlySet<string>,calls:ReadonlySet<string>,
  snapshot:Snapshot,trial:Omit<JointTrial,'b3d'>,receipts:RunnerReceipt[]){
  const {revisionId,sha256,joints,callId,runner}=trial;
  if(revisionId!==snapshot.id||!uniqueCalls(history,calls).has(callId))return;
  const record=history.find(m=>m.role==='toolResult'&&m.toolCallId===callId);
  if(record?.role!=='toolResult'||record.toolName!=='join_panels'||record.isError!==false||
    record.content.length!==1||record.content[0]?.type!=='text')return;
  let result:unknown;
  try{result=JSON.parse(record.content[0].text);}catch{return;}
  const schema=z.object({
    revisionId:z.literal(revisionId),created:z.literal(true),releaseAllowed:z.literal(false),
    connections:z.literal(joints.connections),owners:z.literal(joints.owners),axes:z.literal(joints.axes),
    runnerAxes:z.literal(runner?.runnerAxes??0),runnerCallId:z.literal(runner?.callId??null),sha256:z.literal(sha256),
  });
  if(!schema.safeParse(result).success)return;
  if(!runner)return {...joints,sha256};
  const confirmed=visibleTrial(history,runnerCalls,snapshot,{...trial,...runner},receipts);
  if(!confirmed)return;
  return {...joints,sha256,runner:{maker:runner.maker,article:runner.article,drawers:runner.drawerKeys.length,...(runner.notes&&{notes:runner.notes})}};
}

// Подтверждение относится к вызову текущего хода и к конкретной базе
// из закрытого архива предыдущего ответа. История сама по себе права не даёт.
export function inheritCalls(history:readonly Message[],file:TrialFile,prior:TrialFile,
  jointCalls:ReadonlySet<string>,mountCalls:ReadonlySet<string>):{joint?:string;runner?:string}{
  if(file.revisionId!==prior.revisionId||file.sourceSha!==prior.sourceSha)return {};
  const old='hardware'in prior?prior.basis:prior;
  if(!old)return {};
  function proof(id:string,tool:string,calls:ReadonlySet<string>){
    if(!uniqueCalls(history,calls).has(id))return;
    const r=history.find(m=>m.role==='toolResult'&&m.toolCallId===id);
    if(r?.role!=='toolResult'||r.isError!==false||r.toolName!==tool||r.content.length!==1||r.content[0]?.type!=='text')return;
    try{
      const data=JSON.parse(r.content[0].text);
      if(data?.created===true&&data.revisionId===file.revisionId)return data;
    }catch{return;}
  }
  const base='hardware'in file?file.basis:file;
  if(!base)return {};
  if('hardware'in file){
    const mounted=proof(file.callId,'mount_hardware',mountCalls);
    if(!mounted||mounted.sha256!==file.sha256||mounted.baseCall!==base.callId)return {};
    if(mounted.restored===true&&mounted.baseSha256===base.sha256&&!('joints'in base)&&'joints'in old&&
      old.runner?.callId===base.callId&&(!old.runner.sha256||old.runner.sha256===base.sha256))return {runner:base.callId};
    if(mounted.restored===true&&mounted.baseSha256===base.sha256&&old.sha256===base.sha256&&old.callId===base.callId){
      return 'joints'in old?{joint:old.callId,runner:old.runner?.callId}:{runner:old.callId};
    }
  }
  if(!('joints'in base)||!base.runner)return {};
  const original='joints'in old?old.runner:old;
  const joined=proof(base.callId,'join_panels',jointCalls);
  if(joined?.runnerRestored===true&&joined.sha256===base.sha256&&original&&base.runner.callId===original.callId&&
    joined.runnerCallId===original.callId&&base.runner.sha256&&joined.runnerSha256===base.runner.sha256&&
    (!original.sha256||original.sha256===base.runner.sha256))return {runner:original.callId};
  return {};
}

export function visibleHardware(history:readonly Message[],runnerCalls:ReadonlySet<string>,jointCalls:ReadonlySet<string>,
  calls:ReadonlySet<string>,snapshot:Snapshot,file:HardwareTrial,receipts:RunnerReceipt[],measured?:BearingReport){
  const {revisionId,sha256,hardware,callId,basis}=file;
  if(revisionId!==snapshot.id||!uniqueCalls(history,calls).has(callId))return;
  const r=history.find(m=>m.role==='toolResult'&&m.toolCallId===callId);
  if(r?.role!=='toolResult'||r.toolName!=='mount_hardware'||r.isError!==false||
    r.content.length!==1||r.content[0]?.type!=='text')return;
  let result:unknown;
  try{result=JSON.parse(r.content[0].text);}catch{return;}
  const schema=z.object({
    revisionId:z.literal(revisionId),created:z.literal(true),releaseAllowed:z.literal(false),
    count:z.literal(hardware.items.length),axes:z.literal(hardware.axes),baseCall:z.literal(basis?.callId??null),
    sha256:z.literal(sha256),
  });
  if(!schema.safeParse(result).success)return;
  const parts=new Map(snapshot.result.scene.panels.map(p=>[p.id,p.name]));
  if(!validBearings(file))return;
  if(hardware.items.some(item=>item.pivot||item.bearing||item.through)){
    try{storedPlacements(file,result);}catch{return;}
  }
  if(!hardware.items.every(item=>parts.has(item.panel)&&verifyThroughItem(item,snapshot)&&(!item.pivot||
    parts.has(item.pivot.support)&&item.pivot.support!==item.panel)&&(!item.bearing||
    parts.has(item.bearing.panel)&&item.bearing.panel!==item.panel)))return;
  // Разные двери могут иметь одно имя. Для пары стоек под одинаковыми
  // названиями нужны разные подписи, иначе интерфейс объединит две навески.
  const numbers=new Map<string,number>(),labels=new Map<string,string>();
  for(const name of parts.values())numbers.set(name,(numbers.get(name)??0)+1);
  const position=new Map<string,number>();
  for(const [id,name] of parts){
    const n=(position.get(name)??0)+1;
    position.set(name,n);
    labels.set(id,numbers.get(name)!>1?name+' №'+n:name);
  }
  const items=hardware.items.map(({key,id,panel,maker,article,title,axes,catalogParts,pivot,through})=>({
    key,id,panel:(pivot||through?labels:parts).get(panel)!,maker,article,title,axes,
    ...(through&&{through:{status:through.status,diameterMm:through.diameterMm,
      thicknessMm:through.thicknessMm,referenceMm:through.referenceMm,
      ...(through.status==='proposed'&&{variantId:through.variantId,name:through.name,
        lengthMm:through.lengthMm,projectionMm:through.projectionMm})}}),
    ...(catalogParts&&{catalogParts:catalogParts.map(({name,count,axes,mesh})=>({name,count,axes,mesh}))}),
    ...(pivot&&{pivot:{support:labels.get(pivot.support)!,edge:pivot.edge,fromTopMm:pivot.fromTopMm,
      kinematicsProven:pivot.kinematicsProven,...(pivot.plateArticle&&{plateArticle:pivot.plateArticle})}}),
  }));
  const checkedBearings=file.bearings??measured;
  const bearings=checkedBearings&&{
    notes:checkedBearings.notes,
    rows:checkedBearings.rows.map(({panel,host,side,fromEdgesMm,supportYmm,bottomYmm,gapMm,overlapMm,shoulderClearanceMm,seated,notes})=>({
      panel:labels.get(panel)!,host:labels.get(host)!,side,fromEdgesMm,supportYmm,bottomYmm,gapMm,overlapMm,shoulderClearanceMm,seated,notes,
    })),
  };
  const mounted={items,axes:hardware.axes,sha256,...(bearings&&{bearings}),
    ...(file.unverifiedPivotPairs&&{unverifiedPivotPairs:file.unverifiedPivotPairs})};
  if(!basis)return mounted;
  if('joints' in basis){
    const checked=visibleJoints(history,runnerCalls,jointCalls,snapshot,basis,receipts);
    if(!checked)return;
    const {connections,owners,axes}=checked;
    return {...mounted,joints:{connections,owners,axes},runner:'runner'in checked?checked.runner:undefined};
  }
  const checked=visibleTrial(history,runnerCalls,snapshot,basis,receipts);
  if(!checked)return;
  return {...mounted,runner:{maker:checked.maker,article:checked.article,drawers:checked.drawerKeys.length,notes:checked.notes}};
}
