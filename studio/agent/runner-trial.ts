import {createHash} from 'node:crypto';
import {installStudioRunners} from '../kernel/runner-native.js';
import {explicitRotation} from '../kernel/explicit-rotation.js';
import {readRunnerPair,type RunnerCard,type RunnerCatalog} from '../library/runner-catalog.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import type {RunnerTrial} from './archive.js';
import {auditBoring,type BoringAudit} from '../kernel/boring-audit.js';
import type {Snapshot} from './workspace.js';
import type {DrawerSelection} from './drawer.js';
import type {assessRunner} from './runner-fit.js';

type Selection={parts:DrawerSelection;report:ReturnType<typeof assessRunner>};
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');

// Повторное чтение сопоставляет владельца отверстия с фактической плитой.
// Одинаковое количество отверстий на соседних панелях не подтверждает установку.
export function targetSummary(audit:BoringAudit,targets:ReadonlyMap<number,string>){
  const remaining=new Map(targets);
  for(const h of audit.holes){
    if(h.status==='matched'&&h.holeIndex===0&&h.sourceId===remaining.get(h.ownerId))
      remaining.delete(h.ownerId);
  }
  const expected=targets.size,matched=expected-remaining.size;
  const complete=expected>0&&matched===expected&&audit.holes.length===expected&&audit.matched===expected;
  return {coverage:audit.coverage==='checked'&&!complete?'partial':audit.coverage,expected,matched,
    through:audit.through,banded:audit.banded,unconfirmedPanels:Array.from(new Set(remaining.values())),
    releaseAllowed:false};
}

export async function assembleTrial(snapshot:Snapshot,catalog:RunnerCatalog,card:RunnerCard,
  selections:Selection[],callId:string):Promise<{file:RunnerTrial;boring:ReturnType<typeof targetSummary>}>{
  const {artifact}=snapshot;
  if(!('nativeOrientation' in artifact)||artifact.nativeOrientation!=='front-x-left-v1'||
    sha(artifact.b3d)!==artifact.hashes.b3d||!catalog.templates.includes(card)||!selections.length)
    throw Error('Нет проверенной редакции для установки.');
  const {maker,article}=card;
  const mounts=selections.map(({parts,report})=>{
    const {leftSupport,rightSupport,rear}=parts;
    const slide=artifact.readback.slides.find(s=>s.movingIds.includes(parts.leftSide));
    if(report.status!=='candidate'||report.revisionId!==snapshot.id||report.article!==article||report.maker!==maker||
        !leftSupport||!rightSupport||!rear||!slide)throw Error('Проверьте выбранные ящики.');
    return {motionId:slide.id,leftSupportId:leftSupport,rightSupportId:rightSupport,rearId:rear};
  });
  const pair=await readRunnerPair(catalog,article);
  // При установке на старую редакцию устраняем неявный перенос БАЗИСа
  // только в новой копии. Хеш исходной редакции остаётся прежним.
  const base=artifact.readback.rotations.length?explicitRotation(artifact.b3d):artifact.b3d;
  const {b3d,meshes,runnerAxes,stages}=installStudioRunners({base,...pair,maker,article,mounts});
  // Повторно декодируем именно выдаваемые байты, включая две независимые
  // величины хода. Не выводим количество деталей в чате только из паспорта.
  const {scene,nativeMeshes}=importB3dWithNativeMeshes(b3d,'Примерка');
  if(scene.estimatedMotionIds?.length||scene.importWarnings?.length||nativeMeshes.length!==meshes||
    scene.motions?.length!==artifact.readback.slides.length+artifact.readback.rotations.length||
    scene.panels.length+(scene.solids?.length??0)!==artifact.readback.parts.length)
    throw Error('Не подтверждён состав пробного файла.');
  for(const stage of stages){
    const paths=scene.motions.find(m=>m.id==='import-motion-b3d-'+stage.drawerGroupId)?.tracks;
    const tracks=(distance:number)=>paths?.filter(t=>t.type==='slide'&&
      Math.hypot(t.offset[0],t.offset[1],t.offset[2]+distance)<=1e-8).flatMap(t=>t.partIds);
    const inner=tracks(stage.travelMm);
    const middle=tracks(stage.middleMm);
    const movingMeshes=pair.ref.nodes.filter(n=>n.stage==='drawer'&&n.type===10000).length;
    if(!inner||!middle||middle.length!==stage.middleIds.length||!stage.middleIds.every(id=>middle.includes('b3d-'+id))||
      inner.filter(id=>stage.drawerIds.some(n=>'b3d-'+n===id)).length!==movingMeshes||
      stage.fixedIds.some(n=>inner.includes('b3d-'+n)||middle.includes('b3d-'+n)))
      throw Error('Не подтверждено движение профилей.');
  }
  const drawerKeys=selections.map(({parts:p})=>JSON.stringify([p.leftSide,p.rightSide]));
  const targets=new Map<number,string>();
  for(const [index,stage] of stages.entries()){
    const {leftSupportId:leftSupport,rightSupportId:rightSupport,rearId:rear}=mounts[index];
    for(const axis of stage.axes){
      const panel=new Map([['leftSupport',leftSupport],['rightSupport',rightSupport],['rear',rear]]).get(axis.target);
      if(!panel||targets.has(axis.id))throw Error('Не подтверждено назначение оси.');
      targets.set(axis.id,panel);
    }
  }
  const boring=targetSummary(auditBoring(b3d),targets);
  const file={revisionId:snapshot.id,sourceSha:artifact.hashes.b3d,callId,maker,article,drawerKeys,
    meshes,runnerAxes,sha256:sha(b3d),b3d};
  return {file,boring};
}
