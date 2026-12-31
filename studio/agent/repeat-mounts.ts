import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {Message} from '@earendil-works/pi-ai';
import type {Library} from '../library/tools.js';
import type {BaseTrial,RunnerTrial,TrialFile} from './archive.js';
import {mountResponse,invalidMount} from './mount-response.js';
import {makeHardwareTrial,storedPlacements} from './hardware-tools.js';
import {pivotLimits} from './hardware-request.js';
import {bearingNotes} from './bearing-report.js';
import {throughNotes} from './through-mount.js';
import {makeJointTrial,storedLayout} from './joint-tools.js';
import {assessRunner} from './runner-fit.js';
import {assembleTrial,restoreRunnerPlan} from './runner-trial.js';
import type {Snapshot} from './workspace.js';
import {AdaptMountError,adaptStage,checkDrilling,checkRunner,checkTargets,checkTransferredHardware,mountLabel} from './adapt-mounts.js';

export {AdaptMountError};

export type MountReceipt={tool:'assess_runner'|'join_panels'|'mount_hardware';id:string;body:string;durationMs:number};

const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
function check(ok:unknown):asserts ok{
  if(!ok)throw Error(invalidMount);
}

// Старые ответы обходились без ссылки на хеш предыдущего слоя. Если он
// записан, сравниваем с реально восстановленным файлом, даже без SHA в штампе.
function checkLayer(receipt:unknown,key:'baseSha256'|'runnerSha256',expected?:string){
  if(receipt&&typeof receipt==='object'&&Object.hasOwn(receipt,key))
    check(Reflect.get(receipt,key)===expected);
}

// Сравниваем исходную конструкцию до установки. Из полей панели можно изменить
// только назначение материала, направление рисунка и материал имеющейся ленты.
function construction({result:{scene}}:Snapshot){
  const {materials:_,panels,...rest}=scene;
  return {...rest,panels:panels.map(({materialId:_,grain:__,edges,...panel})=>({
    ...panel,edges:edges.map(({materialId:_,...edge})=>edge),
  }))};
}

// Только замеры, по которым runnerReceipts строит ведомость. История не должна
// повторять отчёты о движении, пересечениях и прочие данные прежнего диалога.
function measured({boxWidthMm,leftDepthMm,rightDepthMm,bottomWidthMm,bottomDepthMm,bottomMm,bottomBottomYMm,
  leftWallBottomYMm,rightWallBottomYMm,leftGapMm,rightGapMm,travelMm,facadeOffsetMm,rightFacadeOffsetMm}:
  ReturnType<typeof assessRunner>['actual']|ReturnType<typeof assessRunner>['required']){
  return {boxWidthMm,leftDepthMm,rightDepthMm,bottomWidthMm,bottomDepthMm,bottomMm,bottomBottomYMm,
    leftWallBottomYMm,rightWallBottomYMm,leftGapMm,rightGapMm,travelMm,facadeOffsetMm,rightFacadeOffsetMm};
}

function reportForReceipt({maker,article,nominalMm,revisionId,status,actual,required}:ReturnType<typeof assessRunner>){
  return {maker,article,nominalMm,revisionId,status,releaseAllowed:false,drillingVerified:false,
    actual:{...measured(actual),freeDepthMm:actual.freeDepthMm},
    required:{...measured(required),minDepthMm:required.minDepthMm,riseMm:required.riseMm}};
}

export async function repeatMounts(before:Snapshot,after:Snapshot,trial:TrialFile,history:readonly Message[],
  library:Library|undefined,signal?:AbortSignal):Promise<{file:TrialFile;receipts:MountReceipt[]}>{
  return rebuild(false,before,after,trial,history,library,signal);
}

export async function adaptMounts(before:Snapshot,after:Snapshot,trial:TrialFile,history:readonly Message[],
  library:Library|undefined,signal?:AbortSignal):Promise<{file:TrialFile;receipts:MountReceipt[]}>{
  try{
    const result=await rebuild(true,before,after,trial,history,library,signal);
    signal?.throwIfAborted();
    if(!('hardware'in trial))checkDrilling(trial,result.file);
    return result;
  }catch(error){
    signal?.throwIfAborted();
    if(error instanceof AdaptMountError)throw error;
    throw new AdaptMountError(invalidMount);
  }
}

async function rebuild(resize:boolean,before:Snapshot,after:Snapshot,trial:TrialFile,history:readonly Message[],
  library:Library|undefined,signal?:AbortSignal):Promise<{file:TrialFile;receipts:MountReceipt[]}>{
  signal?.throwIfAborted();
  check(before.id===trial.revisionId&&after.id!==before.id&&after.parentId===before.id&&
    trial.sourceSha===before.artifact.hashes.b3d&&hash(before.artifact.b3d)===trial.sourceSha&&
    hash(after.artifact.b3d)===after.artifact.hashes.b3d&&hash(trial.b3d)===trial.sha256&&library);
  if(!resize&&!isDeepStrictEqual(construction(before),construction(after)))
    throw Error('Изменилась конструкция. Заново проверьте установку узлов.');
  const surface='hardware'in trial?trial:undefined;
  const base='hardware'in trial?trial.basis:trial;
  if(base)check(base.sourceSha===trial.sourceSha&&base.revisionId===before.id);
  const joined=base&&'joints'in base?base:undefined;
  const stamp=base&&'joints'in base?base.runner:base;

  // Сначала полностью воспроизводим старый файл. Проверка хеша каждого слоя
  // защищает в том числе старые записи без отдельного хеша направляющих.
  const jointReceipt=joined&&mountResponse(history,joined.callId,'join_panels');
  const hardwareReceipt=surface&&mountResponse(history,surface.callId,'mount_hardware');
  const layout=joined?storedLayout(joined,jointReceipt):undefined;
  const placements=surface?storedPlacements(surface,hardwareReceipt):undefined;
  let plan:Awaited<ReturnType<typeof restoreRunnerPlan>>|undefined;
  if(stamp){
    check(library.runners);
    plan=await restoreRunnerPlan(before,library.runners,stamp,mountResponse(history,stamp.callId,'assess_runner'));
  }
  signal?.throwIfAborted();
  checkLayer(jointReceipt,'runnerSha256',plan?.file.sha256);
  let original:BaseTrial|undefined=plan?.file;
  if(joined&&layout){
    check(library.joints&&layout.length);
    original=await makeJointTrial(before,plan?.file,library.joints,layout,joined.callId);
    check(isDeepStrictEqual(joined.joints,original.joints));
  }
  if(base)check(original?.sha256===base.sha256);
  checkLayer(hardwareReceipt,'baseSha256',original?.sha256);
  signal?.throwIfAborted();
  if(surface&&placements){
    check(library.hardware&&placements.length);
    const verified=await makeHardwareTrial(before,library.hardware,placements,surface.callId,original);
    check(surface.sha256===verified.sha256&&isDeepStrictEqual(surface.hardware,verified.hardware));
  }
  signal?.throwIfAborted();

  // Результаты считаются локально. При ошибке или отмене на любом этапе
  // ни квитанции, ни промежуточный B3D не передаются вызывающей стороне.
  if(resize)checkTargets(after,plan?.parts??[],layout??[],placements??[],library.hardware);
  const receipts:MountReceipt[]=[];
  function record(tool:MountReceipt['tool'],start:number,id:string,details:object){
    signal?.throwIfAborted();
    receipts.push({tool,id,durationMs:Math.round(performance.now()-start),
      body:JSON.stringify({releaseAllowed:false,...details})});
  }
  let runner:RunnerTrial|undefined;
  if(plan){
    check(library.runners);
    const id=randomUUID(),start=performance.now();
    const {card}=plan;
    const checks=plan.parts.map((parts,index)=>{
      const report=assessRunner(after,parts,card);
      if(resize)checkRunner(report,index);
      return {index,parts,report};
    });
    const {file}=await adaptStage(resize,()=>assembleTrial(after,library.runners!,card,checks,id),
      index=>'Направляющие ящика '+(index+1));
    check(file.runnerAxes===plan.file.runnerAxes&&file.meshes===plan.file.meshes&&
      file.runnerOwners===plan.file.runnerOwners&&isDeepStrictEqual(file.drawerKeys,plan.file.drawerKeys));
    runner=file;
    record('assess_runner',start,id,{installed:false,
      checks:checks.map(({report,...rest})=>({...rest,report:reportForReceipt(report)})),
      trial:{created:true,sha256:file.sha256,hardwareId:card.hardwareId,drawers:file.drawerKeys.length,
        meshes:file.meshes,runnerAxes:file.runnerAxes}});
  }
  let basis:BaseTrial|undefined=runner;
  if(joined&&layout){
    check(library.joints);
    const id=randomUUID(),start=performance.now();
    const file=await adaptStage(resize,()=>makeJointTrial(after,runner,library.joints!,layout,id),
      i=>layout[i]?'Крепление «'+mountLabel(layout[i].edge)+'» к «'+mountLabel(layout[i].face)+'»':'Крепление панелей');
    check(isDeepStrictEqual(file.joints,joined.joints));
    basis=file;
    record('join_panels',start,id,{created:true,revisionId:after.id,sha256:file.sha256,layout,...file.joints,
      runnerCallId:runner?.callId??null,runnerAxes:runner?.runnerAxes??0,runnerSha256:runner?.sha256});
  }
  if(surface&&placements){
    check(library.hardware);
    const id=randomUUID(),start=performance.now();
    const file=await adaptStage(resize,()=>makeHardwareTrial(after,library.hardware!,placements,id,basis),
      i=>placements[i]?'Позиция «'+mountLabel(placements[i].key)+'» на панели «'+mountLabel(placements[i].panel)+'»':'Фурнитура на панели');
    if(resize)await checkTransferredHardware(surface,file,placements,library.hardware);
    else check(isDeepStrictEqual(file.hardware,surface.hardware));
    record('mount_hardware',start,id,{...pivotLimits(file),...bearingNotes(file),...throughNotes(file,library.hardware),created:true,revisionId:after.id,sha256:file.sha256,placements,
      count:file.hardware.items.length,axes:file.hardware.axes,baseCall:basis?.callId??null,baseSha256:basis?.sha256});
    return {file,receipts};
  }
  check(basis);
  return {file:basis,receipts};
}
