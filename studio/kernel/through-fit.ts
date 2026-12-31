import {catalogParts,verifyThrough,type HardwareCard,type HardwareDefinition,type ThroughProfile} from '../library/hardware-catalog.js';

export class ThroughFitError extends Error{
  constructor(message:string){
    super(message);
    this.name='ThroughFitError';
  }
}
export type ThroughMount={
  referenceMm:number;thicknessMm:number;diameterMm:number;status:'unselected'|'proposed';
  variantId?:string;name?:string;lengthMm?:number;projectionMm?:number;
};
type Fit={definition:HardwareDefinition;catalogParts?:HardwareCard['catalogParts'];through?:ThroughMount};

const close=(a:number,b:number)=>Math.abs(a-b)<1e-6;
const fmt=(n:number)=>String(Math.round(n*1e6)/1e6).replace('.',',');
function verify(definition:HardwareDefinition,profile:ThroughProfile){
  try{verifyThrough(definition,profile);}
  catch{throw new ThroughFitError('Не удалось подтвердить профиль сквозного сверления и посадку узла. Сверьте исходную карту.');}
}

function resolve(profile:ThroughProfile,referenceMm:number,thicknessMm:number,variantId?:string):ThroughMount{
  const common={referenceMm,thicknessMm,diameterMm:profile.diameterMm};
  if(variantId===undefined)return {...common,status:'unselected'};
  const screw=profile.screw;
  const variant=screw?.variants.find(v=>v.id===variantId);
  if(!screw||!variant)throw new ThroughFitError('Выберите винт из вариантов этой карты или оставьте подбор открытым.');
  const required=screw.lengthMm-referenceMm;
  const projectionMm=variant.lengthMm-thicknessMm;
  if(!(required>0&&projectionMm>0&&close(required,projectionMm)))
    throw new ThroughFitError('Для выбранного винта расчётный выступ '+fmt(projectionMm)+
      ' мм. По исходному образцу требуется '+fmt(required)+' мм. Выберите другой вариант или снимите выбор.');
  return {...common,status:'proposed',variantId,name:variant.name,lengthMm:variant.lengthMm,projectionMm};
}

// Меняется только проход через одну плиту. Валидатор исходника проверяет
// привязку к пласти, направление оси, отсутствие тела за входом и то,
// что нижняя граница записи совпадает с концом сквозного канала.
export function adaptThrough(definition:HardwareDefinition,profile:ThroughProfile,thicknessMm:number,variantId?:string):Fit{
  if(!Number.isFinite(thicknessMm)||thicknessMm<=0||thicknessMm>1_000_000)
    throw new ThroughFitError('Для расчёта сквозного отверстия нужна фактическая толщина плиты в миллиметрах.');
  verify(definition,profile);
  if(!('thicknessMm'in definition.fit))throw new ThroughFitError('Для узла не задана толщина опорной плиты.');
  const referenceMm=definition.fit.thicknessMm;
  if(profile.screw&&profile.screw.lengthMm<=referenceMm)
    throw new ThroughFitError('У исходного винта нет выступа за плиту. Сверьте профиль установки.');
  if(close(referenceMm,thicknessMm)){
    if(variantId!==undefined)throw new ThroughFitError(
      'При толщине '+fmt(referenceMm)+' мм возвращается исходный комплект. Очистите выбор другого винта.');
    return {definition};
  }

  const through=resolve(profile,referenceMm,thicknessMm,variantId);
  const copy=structuredClone(definition);
  copy.fit={thicknessMm};
  for(const part of copy.parts){
    if(part.type!==3001||!part.record.Holes.length)continue;
    const record=part.record;
    for(const hole of record.Holes)hole.Depth=thicknessMm;
    record.MinZ=Math.min(...record.Holes.map(h=>h.Z-h.Depth));
    // В нативной смете используется имя из FurnList. Глубина прохода
    // не позволяет определить длину винта и не меняет ParamOffset.
    if(profile.mode==='separate'){
      const name=through.status==='proposed'?through.name+' (предложен, проверить)':
        'Сквозное отверстие '+fmt(through.diameterMm)+' мм. Винт не выбран';
      record.Name=name;
      part.name=name;
    }
  }
  verify(copy,profile);
  const parts=catalogParts(copy.parts);
  return {definition:copy,through,...(parts&&{catalogParts:parts})};
}
