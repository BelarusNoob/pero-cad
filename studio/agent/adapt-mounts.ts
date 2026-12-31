import {isDeepStrictEqual} from 'node:util';
import {auditBoring} from '../kernel/boring-audit.js';
import {StudioJointError,type StudioJointPlacement} from '../kernel/joint-native.js';
import type {HardwareCatalog} from '../library/hardware-catalog.js';
import type {HardwareTrial,TrialFile} from './archive.js';
import type {DrawerSelection} from './drawer.js';
import type {storedPlacements} from './hardware-tools.js';
import type {assessRunner} from './runner-fit.js';
import type {Snapshot} from './workspace.js';
import {throughTransfer,type ThroughOwner} from './through-transfer.js';

export class AdaptMountError extends Error {
  override name='AdaptMountError';
}

// Диагностика адресует только детали и позиции. Не возвращаем ответ инструмента,
// исходную программу, сообщения декодера и системные ошибки закрытого каталога.
const label=(s:string)=>/^[\p{L}\p{N}_.~-]{1,80}$/u.test(s)?s:'без короткого ID';
export {label as mountLabel};
type Placements=ReturnType<typeof storedPlacements>;
type Report=ReturnType<typeof assessRunner>;

export function checkTargets(after:Snapshot,drawers:DrawerSelection[],layout:StudioJointPlacement[],
  placements:Placements,hardware?:HardwareCatalog){
  const panels=new Map(after.artifact.readback.parts.map(p=>[p.id,p]));
  function panel(id:string,where:string){
    const p=panels.get(id);
    if(!p||p.turned)throw new AdaptMountError(where+'. В новой редакции не найдена панель «'+label(id)+'».');
    return p;
  }
  for(const [i,drawer] of drawers.entries())
    for(const id of Object.values(drawer))if(id)panel(id,'Направляющие ящика '+(i+1));
  for(const [i,{face,edge}] of layout.entries()){
    panel(face,'Стык '+(i+1));
    panel(edge,'Стык '+(i+1));
  }
  for(const placement of placements){
    const where='Позиция «'+label(placement.key)+'»';
    const p=panel(placement.panel,where);
    if('support'in placement)panel(placement.support,where);
    if('bearing'in placement)panel(placement.bearing.panel,where);
    const card=hardware?.templates.find(c=>c.id===placement.id),fit=card?.fit;
    const profile=card?.installation?.through;
    if(profile&&fit&&'thicknessMm'in fit&&'side'in placement&&p.thickness!==null){
      if(placement.screwVariant!==undefined){
        const screw=profile.screw;
        const choice=screw?.variants.find(v=>v.id===placement.screwVariant);
        if(!choice||!screw||Math.abs((choice.lengthMm-p.thickness)-(screw.lengthMm-fit.thicknessMm))>=1e-6)
          throw new AdaptMountError(where+'. При толщине '+p.thickness+' мм ранее выбранный винт не подходит. '+
            'Для пересчёта выберите совместимый screwVariant или снимите выбор через clearScrew.');
      }
      continue;
    }
    if(fit&&'thicknessMm'in fit&&p.thickness!==null&&Math.abs(fit.thicknessMm-p.thickness)>1e-6)
      throw new AdaptMountError(where+'. Толщина панели «'+label(p.id)+'» '+p.thickness+' мм. Для установки нужно '+fit.thicknessMm+' мм.');
  }
}

const fieldNames:Record<string,string>={
  leftGapMm:'Зазор слева',rightGapMm:'Зазор справа',travelMm:'Ход ящика',
  facadeThicknessMm:'Толщина фасада',bottomMm:'Толщина дна',rearMm:'Толщина задней стенки ящика',
  leftWallMm:'Толщина левой боковины',rightWallMm:'Толщина правой боковины',
  boxWidthMm:'Ширина короба',bottomDepthMm:'Глубина дна',bottomWidthMm:'Ширина дна',
  leftDepthMm:'Глубина левой боковины',rightDepthMm:'Глубина правой боковины',
};

export function checkRunner(report:Report,index:number){
  if(report.status==='candidate')return;
  const difference=report.differences.find(d=>d.field==='leftGapMm'||d.field==='rightGapMm')??report.differences[0];
  const issue=report.blockers[0]??report.unknowns[0];
  const detail=issue?.replace(/«([^»]*)»/gu,(_,id:string)=>'«'+label(id)+'»')??
    (difference?(fieldNames[difference.field]??difference.field)+' '+difference.actualMm+' мм. Нужно '+
      difference.expectedMm+' мм.':'Проверьте параметры короба.');
  throw new AdaptMountError('Направляющие ящика '+(index+1)+'. '+detail);
}

export async function adaptStage<T>(resize:boolean,run:()=>Promise<T>,context:(index:number)=>string){
  try{return await run();}
  catch(error){
    if(!resize)throw error;
    if(error instanceof StudioJointError)
      throw new AdaptMountError(context(error.index)+'. '+error.message);
    throw new AdaptMountError(context(0)+'. Не удалось проверить посадку, присадку или движение после изменения размеров.');
  }
}

// Номера объектов и их координаты могут измениться. Сверяем набор отверстий
// каждого владельца по устойчивым ID плит, стороне входа и параметрам сверления.
function drilling(file:TrialFile,through?:ReadonlyMap<number,ThroughOwner>){
  const audit=auditBoring(file.b3d);
  const base='hardware'in file?file.basis:file;
  const runner=base&&'joints'in base?base.runner:base;
  const expected=(runner?.runnerAxes??0)+(base&&'joints'in base?base.joints.axes:0)+
    ('hardware'in file?file.hardware.axes:0);
  if(!audit.panels||audit.matched!==expected||audit.holes.length!==expected||
     (expected?audit.coverage!=='checked':audit.owners!==0))
    throw new AdaptMountError('Не подтверждено полное число отверстий и их привязка к панелям.');
  const owners=new Map<number,string[]>();
  for(const h of audit.holes){
    if(h.status!=='matched'||!h.sourceId)
      throw new AdaptMountError('Не удалось определить панель одного из отверстий.');
    const rows=owners.get(h.ownerId)??[];
    const change=through?.get(h.ownerId);
    if(change&&(h.fastId!==change.fastId||h.sourceId!==change.sourceId||h.panelId!==change.panelId||
      h.side!=='face'||!h.through||h.drillMode!==1||h.holeIndex!==rows.length||
      Math.abs(h.diameterMm-change.diameter)>=1e-6||Math.abs(h.depthMm-change.depth)>=1e-6||
      Math.abs(h.effectiveDepthMm-change.depth)>=1e-6))
      throw new AdaptMountError('Изменились владелец, панель или схема сквозного прохода.');
    // У повторяющихся FastID каждый экземпляр остаётся самостоятельным.
    const depth=change?[change.key,change.part,h.face]:h.depthMm;
    rows.push(JSON.stringify([h.holeIndex,h.sourceId,h.side,h.diameterMm,depth,h.drillMode,h.through]));
    owners.set(h.ownerId,rows);
  }
  if(through)for(const [uid,change]of through)
    if(owners.get(uid)?.length!==change.axes)throw new AdaptMountError('Не подтверждены все проходы одной из установок.');
  return Array.from(owners.values(),rows=>JSON.stringify(rows.sort())).sort();
}

export function checkDrilling(before:TrialFile,after:TrialFile){
  if(!isDeepStrictEqual(drilling(before),drilling(after)))
    throw new AdaptMountError('Изменились адресаты или параметры отверстий. Перепроверьте карту присадки.');
}

export async function checkTransferredHardware(before:HardwareTrial,after:HardwareTrial,
  placements:Placements,catalog:HardwareCatalog){
  if(isDeepStrictEqual(before.hardware,after.hardware))return checkDrilling(before,after);
  const transfer=await throughTransfer(before,after,placements,catalog);
  if(!isDeepStrictEqual(drilling(before,transfer.before),drilling(after,transfer.after)))
    throw new AdaptMountError('Изменились адресаты или параметры отверстий. Перепроверьте карту присадки.');
}
