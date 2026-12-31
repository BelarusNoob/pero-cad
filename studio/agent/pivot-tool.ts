import type {AgentTool} from '@earendil-works/pi-agent-core';
import {num,obj,oneOf,opt,str} from '@earendil-works/pi-schema';
import {readNativePreviewModel} from '../../packages/web-model/src/native-artifact.js';
import {explicitRotation} from '../kernel/explicit-rotation.js';
import {readJointLayout,StudioJointError} from '../kernel/joint-native-layout.js';
import {pivotMeasurements,pivotPlacement} from '../kernel/pivot-placement.js';
import {readHardware,type HardwareCatalog,type HardwarePivot} from '../library/hardware-catalog.js';
import type {Workspace} from './workspace.js';
import {hingeEdges} from './hardware-request.js';

type Datum={innerX:number;frontZ:number;bottomY:number;topY:number;freeEdgeX:number};
const datum=obj({
  innerX:num({description:'X внутренней пласти стойки под петлёй.'}),
  frontZ:num({description:'Z переднего торца этой стойки.'}),
  bottomY:num({description:'Нижняя кромка фасада.'}),
  topY:num({description:'Верхняя кромка фасада.'}),
  freeEdgeX:num({description:'X свободного края двери с учётом зазора.'}),
});
const parameters=obj({id:str({description:'ID карты с fit.pivot из hardware_catalog.'}),edge:oneOf([...hingeEdges]),
  datum:opt(datum),panel:opt(str()),support:opt(str()),fromTopMm:opt(num())});

function design(p:HardwarePivot,edge:'left'|'right',d:Datum){
  // Координаты программы до отражения в БАЗИС. Центр поворота относится
  // к демонстрации открывания, сверление ведётся от внутренних плоскостей.
  const sign=edge==='left'?1:-1;
  const x=d.innerX+sign*p.doorEdgeXmm;
  const z=d.frontZ-p.supportFrontZmm;
  const w=(d.freeEdgeX-x)*sign;
  if(![...Object.values(d),w,z].every(Number.isFinite)||d.bottomY>=d.topY||w<=0)
    throw Error('Сверьте высоту полотна и расположение свободной кромки относительно петель.');
  return {door:{min:[Math.min(x,d.freeEdgeX),d.bottomY,z-p.doorThicknessMm],max:[Math.max(x,d.freeEdgeX),d.topY,z]},
    motion:{origin:[d.innerX+sign*p.axisXmm,d.bottomY,z+p.axisZmm],axis:[0,1,0],angleDegrees:sign*p.angleDeg},
    cupCenterX:x+sign*p.cupFromEdgeMm,innerDoorZ:z};
}

export function pivotPlanner(space:Workspace,catalog:HardwareCatalog):AgentTool<typeof parameters>{
  const answer=(value:unknown)=>({content:[{type:'text' as const,text:JSON.stringify(value)}],details:undefined});
  return {name:'plan_pivot',label:'Расчёт петель и открывания',parameters,replay:'safe',
    description:'До build_model по карте и datum рассчитай дверь xy и демонстрационный Hinge в осях программы. edge — сторона навески при взгляде спереди. После построения вместо datum передай panel (фасад), support (стойка) и fromTopMm до центра чашки. Получишь фактические размеры и проверку посадки одной петли. Установка в B3D через mount_hardware с теми же полями и key.',
    execute:async(_call,{id,edge,datum,panel,support,fromTopMm})=>{
      await catalog.recheck();
      const card=catalog.templates.find(t=>t.id===id);
      if(!card||!('pivot'in card.fit))throw Error('Выберите карту поворотного узла из hardware_catalog.');
      const required=card.fit.pivot;
      const base={id,edge,required,notes:card.notes,channels:card.channels,releaseAllowed:false,kinematicsProven:false,
        note:'Положение плит для монтажа. Ось служит для показа двери. Траектория рычагов и полный ход механизма не подтверждены.'};
      if(datum){
        if(panel!==undefined||support!==undefined||fromTopMm!==undefined)
          throw Error('Для измерения установленной двери передайте её детали вместо datum.');
        return answer({...base,...design(required,edge,datum)});
      }
      const current=space.current;
      if(!current||!panel||!support||!Number.isFinite(fromTopMm)||fromTopMm===undefined)
        throw Error('Для расчёта до построения передайте datum. Для замера нужны panel, support и fromTopMm.');
      const {artifact}=current;
      if(!('nativeOrientation'in artifact)||artifact.nativeOrientation!=='front-x-left-v1')
        throw Error('Не удалось определить ориентацию фасада в текущей редакции.');
      const site={panel,support,fromTopMm,edge};
      const {model,furnitureList}=readNativePreviewModel(explicitRotation(artifact.b3d));
      const layout=readJointLayout(model,furnitureList!);
      const measured=pivotMeasurements(layout,site);
      const result={...base,revisionId:current.id,site,measured};
      try{
        pivotPlacement(layout,await readHardware(catalog,id),site);
        return answer({...result,fits:true});
      }catch(e){
        if(!(e instanceof StudioJointError))throw e;
        return answer({...result,fits:false,reason:e.message});
      }
    }};
}
