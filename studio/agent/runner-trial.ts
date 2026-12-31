import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {installHardware,type HardwarePlacement} from '../kernel/hardware-native.js';
import {explicitRotation} from '../kernel/explicit-rotation.js';
import type {RunnerCard,RunnerCatalog} from '../library/runner-catalog.js';
import {readHardware,type HardwareDefinition} from '../library/hardware-catalog.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import type {Scene,Frame} from '../../packages/web-model/src/spec.js';
import type {RunnerStamp,RunnerTrial} from './archive.js';
import {z} from 'zod';
import {auditBoring,type BoringAudit} from '../kernel/boring-audit.js';
import type {Snapshot} from './workspace.js';
import type {DrawerSelection} from './drawer.js';
import {assessRunner} from './runner-fit.js';

type Selection={parts:DrawerSelection;report:ReturnType<typeof assessRunner>};
const id=z.string().min(1);
const savedRoles=z.object({
  leftSide:id,rightSide:id,front:id.optional(),facade:id,rear:id,bottom:id,
  leftSupport:id,rightSupport:id,backSupport:id,
}).strict();

// Повторяется только вычисление в ядре. Нет обращения к поставщику ИИ
// и переноса неподтверждённых чисел из сохранённого инструмента.
export function runnerSetup(snapshot:Snapshot,catalog:RunnerCatalog,stamp:RunnerStamp,result:unknown){
  const {maker,article,drawerKeys,meshes,runnerAxes}=stamp;
  const receipt=z.object({
    installed:z.literal(false),releaseAllowed:z.literal(false),
    checks:z.array(z.object({index:z.number().int(),parts:savedRoles,
      report:z.object({maker:z.literal(maker),article:z.literal(article),revisionId:z.literal(snapshot.id),
        releaseAllowed:z.literal(false),drillingVerified:z.literal(false),status:z.literal('candidate')})})).length(drawerKeys.length),
    trial:z.object({created:z.literal(true),drawers:z.literal(drawerKeys.length),meshes:z.literal(meshes),
      runnerAxes:z.literal(runnerAxes),sha256:id.optional(),hardwareId:id.optional()}),
  }).parse(result);
  const candidates=catalog.templates.filter(c=>c.maker===maker&&c.article===article&&
    (!receipt.trial.hardwareId||c.hardwareId===receipt.trial.hardwareId));
  requireFit(candidates.length===1);
  const [card]=candidates;
  const checks=receipt.checks.map(({index,parts},i)=>{
    requireFit(index===i&&drawerKeys[i]===JSON.stringify([parts.leftSide,parts.rightSide]));
    return {parts,report:assessRunner(snapshot,parts,card)};
  });
  requireFit(!stamp.sha256||!receipt.trial.sha256||stamp.sha256===receipt.trial.sha256);
  return {card,checks,sha256:receipt.trial.sha256};
}

export async function restoreRunnerPlan(snapshot:Snapshot,catalog:RunnerCatalog,stamp:RunnerStamp,result:unknown){
  const {meshes,runnerAxes}=stamp;
  const {card,checks,sha256}=runnerSetup(snapshot,catalog,stamp,result);
  const {file}=await assembleTrial(snapshot,catalog,card,checks,stamp.callId);
  requireFit(file.meshes===meshes&&file.runnerAxes===runnerAxes&&
    (stamp.runnerOwners===undefined||stamp.runnerOwners===file.runnerOwners)&&
    (stamp.sha256===undefined||stamp.sha256===file.sha256)&&
    (sha256===undefined||sha256===file.sha256));
  return {file,card,parts:checks.map(c=>c.parts)};
}

export async function restoreRunner(snapshot:Snapshot,catalog:RunnerCatalog,stamp:RunnerStamp,result:unknown){
  return (await restoreRunnerPlan(snapshot,catalog,stamp,result)).file;
}

const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');

// Индекс отверстия отсчитывается заново у каждого экземпляра фурнитуры.
// Для прежних отчётов одиночная строка означает одну ось с индексом 0.
export function targetSummary(audit:BoringAudit,targets:ReadonlyMap<number,string|readonly string[]>){
  const remaining=new Map<string,string>();
  for(const [owner,value] of targets){
    const panels=typeof value==='string'?[value]:value;
    panels.forEach((id,index)=>remaining.set(owner+'/'+index,id));
  }
  const expected=remaining.size;
  for(const h of audit.holes){
    const key=h.ownerId+'/'+h.holeIndex;
    if(h.status==='matched'&&h.sourceId===remaining.get(key))remaining.delete(key);
  }
  const matched=expected-remaining.size;
  const complete=expected>0&&matched===expected&&audit.holes.length===expected&&audit.matched===expected;
  return {coverage:audit.coverage==='checked'&&!complete?'partial':audit.coverage,expected,matched,
    through:audit.through,banded:audit.banded,unconfirmedPanels:Array.from(new Set(remaining.values())),
    releaseAllowed:false};
}

function requireFit(ok:unknown):asserts ok{
  if(!ok)throw Error('Не подтверждены выбранные панели или движение механизма в пробном B3D.');
}

function poses(scene:Scene){
  const result=new Map<string,{motionId:string;move:unknown}>();
  for(const motion of scene.motions??[])for(const {partIds,...move} of motion.tracks){
    for(const id of partIds){
      requireFit(!result.has(id));
      result.set(id,{motionId:motion.id,move});
    }
  }
  return result;
}

function checkMotion(before:Scene,after:Scene,definition:HardwareDefinition,
  assemblies:ReturnType<typeof installHardware>['installations'],movingPanels:string[]){
  requireFit('box' in definition.fit);
  const old=poses(before),current=poses(after);
  // Сопоставляем каждую исходную деталь отдельно. В просмотрщике одна дорожка
  // при добавлении новых деталей может разбиться на несколько.
  requireFit(isDeepStrictEqual(before.panels,after.panels)&&isDeepStrictEqual(before.solids,after.solids));
  for(const part of [...before.panels,...before.solids??[]]){
    requireFit(isDeepStrictEqual(current.get(part.id),old.get(part.id)));
  }
  const groups=new Map<number,number>();
  for(const part of definition.parts){
    if(part.type!==10000&&!(part.type===3001&&part.record.TriData))continue;
    const distance=part.bind==='fixed'?0:part.travelMm??definition.fit.box.travelMm;
    groups.set(distance,(groups.get(distance)??0)+1);
  }
  const visible=new Set(after.previewParts?.map(p=>p.id));
  for(const [i,installation] of assemblies.entries()){
    const moving=old.get(movingPanels[i]);
    requireFit(moving);
    const expected=new Map(groups);
    for(const group of installation)for(const id of group.meshIds){
      const key='b3d-'+id;
      requireFit(visible.delete(key));
      const pose=current.get(key);
      const distance=pose===undefined?0:definition.fit.box.travelMm-(group.delta?.[2]??0);
      if(pose){
        requireFit(moving.motionId===pose.motionId&&pose.motionId==='import-motion-b3d-'+group.host);
        const slide=after.motions?.find(m=>m.id===pose.motionId)?.tracks.find(t=>t.partIds.includes(key));
        requireFit(slide?.type==='slide'&&Math.hypot(slide.offset[0],slide.offset[1],slide.offset[2]+distance)<=1e-8);
      }
      const step=Array.from(expected.keys()).find(d=>Math.abs(d-distance)<=1e-8);
      requireFit(step!==undefined&&expected.get(step)!>0);
      expected.set(step,expected.get(step)!-1);
    }
    requireFit(Array.from(expected.values()).every(n=>n===0));
  }
  requireFit(!visible.size);
}

// Восстанавливаем базу каждой пары по реальным плоскостям. Один и тот же
// расчёт при установке и при чтении уже собранного файла с другими узлами.
export function runnerPlacements(snapshot:Snapshot,card:RunnerCard,definition:HardwareDefinition,
  selections:Selection[],before:Scene){
  const {artifact}=snapshot;
  const {maker,article}=card;
  const originals=new Map(before.panels.map(p=>[p.sourcePartId,p]));
  const movingPanels:string[]=[];
  const selected=new Set<string>();
  const placements:HardwarePlacement[]=selections.map(({parts,report})=>{
    const {leftSupport,rightSupport,leftSide}=parts;
    const slide=artifact.readback.slides.find(s=>s.movingIds.includes(leftSide));
    requireFit(report.status==='candidate'&&report.revisionId===snapshot.id&&report.article===article&&report.maker===maker&&
      leftSupport&&rightSupport&&slide&&!selected.has(slide.id)&&assessRunner(snapshot,parts,card).status==='candidate');
    selected.add(slide.id);
    const left=originals.get(leftSupport),right=originals.get(rightSupport),side=originals.get(leftSide);
    requireFit(left&&right&&side&&left.min[0]>right.max[0]&&Math.abs(left.min[2]-right.min[2])<=1e-6);
    movingPanels.push(side.id);
    // В нативной выдаче студии X растёт влево, Z — вглубь шкафа. Базы
    // определяем по граням самого B3D, без общего нуля или масштабирования.
    const anchor=(x:number):Frame=>({origin:[x,side.min[1],left.min[2]],rotation:[0,1,0,0]});
    return {definition,bindings:{...parts,fixed:leftSupport,moving:leftSide},
      anchors:{left:anchor(left.min[0]),right:anchor(right.max[0])}};
  });
  return {placements,movingPanels};
}

export async function assembleTrial(snapshot:Snapshot,catalog:RunnerCatalog,card:RunnerCard,
  selections:Selection[],callId:string):Promise<{file:RunnerTrial;boring:ReturnType<typeof targetSummary>}>{
  const {artifact}=snapshot;
  if(!('nativeOrientation' in artifact)||artifact.nativeOrientation!=='front-x-left-v1'||
    sha(artifact.b3d)!==artifact.hashes.b3d||!catalog.templates.includes(card)||!selections.length)
    throw Error('Нет проверенной редакции для установки.');
  if(!catalog.hardware||!card.hardwareId)throw Error('Для установки подключите паспорт узла из библиотеки фурнитуры.');
  const {maker,article}=card;
  const definition=await readHardware(catalog.hardware,card.hardwareId);
  requireFit('box' in definition.fit&&definition.article===article&&definition.maker===maker);

  // При установке на старую редакцию устраняем неявный перенос БАЗИСа
  // только в новой копии. Хеш исходной редакции остаётся прежним.
  const base=artifact.readback.rotations.length?explicitRotation(artifact.b3d):artifact.b3d;
  const {scene:before}=importB3dWithNativeMeshes(base,'Примерка');
  const {placements,movingPanels}=runnerPlacements(snapshot,card,definition,selections,before);

  const mounted=installHardware(base,placements);
  const {b3d,meshes,owners:runnerOwners,axes:runnerAxes}=mounted;
  const {scene,nativeMeshes}=importB3dWithNativeMeshes(b3d,'Примерка');
  requireFit(!scene.estimatedMotionIds?.length&&!scene.importWarnings?.length&&nativeMeshes.length===meshes&&
    scene.motions?.length===artifact.readback.slides.length+artifact.readback.rotations.length&&
    scene.panels.length+(scene.solids?.length??0)===artifact.readback.parts.length);
  checkMotion(before,scene,definition,mounted.installations,movingPanels);
  const drawerKeys=selections.map(({parts:p})=>JSON.stringify([p.leftSide,p.rightSide]));
  const targets=new Map(Array.from(mounted.expected,([owner,record])=>[owner,record.holes.map(h=>h.sourceId)]));
  const boring=targetSummary(auditBoring(b3d),targets);
  requireFit(boring.expected===runnerAxes&&(!runnerAxes||boring.coverage==='checked'));
  const file={revisionId:snapshot.id,sourceSha:artifact.hashes.b3d,callId,maker,article,drawerKeys,
    meshes,runnerOwners,runnerAxes,notes:[...definition.notes],sha256:sha(b3d),b3d};
  return {file,boring};
}
