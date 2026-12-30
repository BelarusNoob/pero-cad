import type {RunnerCard,RunnerCatalog} from './runner-catalog.js';
import type {HardwareCatalog} from './hardware-catalog.js';

/** Проекция общего каталога для подбора пар. Не передаём в карточки исходные сетки. */
export function hardwareRunners(hardware:HardwareCatalog):RunnerCatalog{
  const templates:RunnerCard[]=[];
  for(const {fit,maker,article,id,notes,travelStagesMm} of hardware.templates){
    if(!('box' in fit))continue;
    templates.push(Object.freeze({...fit,maker,article,hardwareId:id,notes,travelStagesMm}));
  }
  return Object.freeze({templates:Object.freeze(templates),hardware,recheck:hardware.recheck});
}
