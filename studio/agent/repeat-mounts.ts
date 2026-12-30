import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {Message} from '@earendil-works/pi-ai';
import type {Library} from '../library/tools.js';
import type {BaseTrial,RunnerTrial,TrialFile} from './archive.js';
import {mountResponse,invalidMount} from './mount-response.js';
import {makeHardwareTrial,storedPlacements} from './hardware-tools.js';
import {makeJointTrial,storedLayout} from './joint-tools.js';
import {assessRunner} from './runner-fit.js';
import {assembleTrial,restoreRunnerPlan} from './runner-trial.js';
import type {Snapshot} from './workspace.js';

export type MountReceipt={tool:'assess_runner'|'join_panels'|'mount_hardware';id:string;body:string;durationMs:number};

const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
function check(ok:unknown):asserts ok{
  if(!ok)throw Error(invalidMount);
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
  signal?.throwIfAborted();
  check(before.id===trial.revisionId&&after.id!==before.id&&after.parentId===before.id&&
    trial.sourceSha===before.artifact.hashes.b3d&&hash(before.artifact.b3d)===trial.sourceSha&&
    hash(after.artifact.b3d)===after.artifact.hashes.b3d&&hash(trial.b3d)===trial.sha256&&library);
  if(!isDeepStrictEqual(construction(before),construction(after)))
    throw Error('Изменилась конструкция. Заново проверьте установку узлов.');
  const surface='hardware'in trial?trial:undefined;
  const base='hardware'in trial?trial.basis:trial;
  if(base)check(base.sourceSha===trial.sourceSha&&base.revisionId===before.id);
  const joined=base&&'joints'in base?base:undefined;
  const stamp=base&&'joints'in base?base.runner:base;

  // Сначала полностью воспроизводим старый файл. Проверка хеша каждого слоя
  // защищает в том числе старые записи без отдельного хеша направляющих.
  const layout=joined?storedLayout(joined,mountResponse(history,joined.callId,'join_panels')):undefined;
  const placements=surface?storedPlacements(surface,mountResponse(history,surface.callId,'mount_hardware')):undefined;
  let plan:Awaited<ReturnType<typeof restoreRunnerPlan>>|undefined;
  if(stamp){
    check(library.runners);
    plan=await restoreRunnerPlan(before,library.runners,stamp,mountResponse(history,stamp.callId,'assess_runner'));
  }
  signal?.throwIfAborted();
  let original:BaseTrial|undefined=plan?.file;
  if(joined&&layout){
    check(library.joints&&layout.length);
    original=await makeJointTrial(before,plan?.file,library.joints,layout,joined.callId);
    check(isDeepStrictEqual(joined.joints,original.joints));
  }
  if(base)check(original?.sha256===base.sha256);
  signal?.throwIfAborted();
  if(surface&&placements){
    check(library.hardware&&placements.length);
    const verified=await makeHardwareTrial(before,library.hardware,placements,surface.callId,original);
    check(surface.sha256===verified.sha256&&isDeepStrictEqual(surface.hardware,verified.hardware));
  }
  signal?.throwIfAborted();

  // Результаты считаются локально. При ошибке или отмене на любом этапе
  // ни квитанции, ни промежуточный B3D не передаются вызывающей стороне.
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
    const checks=plan.parts.map((parts,index)=>({index,parts,report:assessRunner(after,parts,card)}));
    const {file}=await assembleTrial(after,library.runners,card,checks,id);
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
    const file=await makeJointTrial(after,runner,library.joints,layout,id);
    check(isDeepStrictEqual(file.joints,joined.joints));
    basis=file;
    record('join_panels',start,id,{created:true,revisionId:after.id,sha256:file.sha256,layout,...file.joints,
      runnerCallId:runner?.callId??null,runnerAxes:runner?.runnerAxes??0,runnerSha256:runner?.sha256});
  }
  if(surface&&placements){
    check(library.hardware);
    const id=randomUUID(),start=performance.now();
    const file=await makeHardwareTrial(after,library.hardware,placements,id,basis);
    check(isDeepStrictEqual(file.hardware,surface.hardware));
    record('mount_hardware',start,id,{created:true,revisionId:after.id,sha256:file.sha256,placements,
      count:file.hardware.items.length,axes:file.hardware.axes,baseCall:basis?.callId??null,baseSha256:basis?.sha256});
    return {file,receipts};
  }
  check(basis);
  return {file:basis,receipts};
}
