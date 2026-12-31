import type {AgentTool} from '@earendil-works/pi-agent-core';
import {arr,num,obj,opt,str} from '@earendil-works/pi-schema';
import type {RunnerCard} from '../library/runner-catalog.js';
import {runnerLayout} from './runner-layout.js';

export const runnerChoice={
  article:str({description:'Точный артикул из runner_catalog.'}),
  maker:opt(str({description:'Производитель из карточки, обязателен при неоднозначном артикуле.'})),
  id:opt(str({description:'Уникальный ID записи каталога.'})),
};
type Choice={article:string;maker?:string;id?:string};

export function selectRunner(catalog:readonly RunnerCard[],{article,maker,id}:Choice){
  const matches=catalog.filter(t=>t.article===article&&
    (maker===undefined||t.maker===maker)&&(id===undefined||t.hardwareId===id));
  if(matches.length!==1)throw Error('Уточните артикул по каталогу направляющих.');
  return matches[0];
}

const opening=obj({
  leftX:num({description:'Внутренняя плоскость левой боковины корпуса.'}),
  rightX:num({description:'Внутренняя плоскость правой боковины корпуса.'}),
  frontZ:num({description:'Передние торцы опор, от которых крепится пара.'}),
  backZ:num({description:'Ближайшее ограничение в глубину. Минимум задних торцов опор, внутренней плоскости задника и препятствий.'}),
  bottomY:num({description:'Верхняя плоскость нижней неподвижной детали проёма.'}),
  topY:num({description:'Нижняя плоскость верхней неподвижной детали проёма.'}),
  facadeBottomY:num({description:'Нижняя кромка этого фасада с учётом зазора.'}),
  facadeTopY:num({description:'Верхняя кромка этого фасада с учётом зазора.'}),
  wallHeight:opt(num({description:'Желаемая высота борта, иначе предложение по паспорту и проёму.'})),
});
const parameters=obj({...runnerChoice,openings:arr(opening,{minItems:1})});

export function runnerPlanner(references:()=>Promise<readonly RunnerCard[]>):AgentTool<typeof parameters>{
  return {
    name:'plan_runner',label:'Расчёт короба по проёму',parameters,replay:'safe',
    description:'До построения рассчитай ящики для выбранной пары. Вход — координаты граней чистых проёмов в мм. X вправо, Y вверх, Z от фасада вглубь. Выход — готовые границы деталей короба, положения обеих плоскостей фасада по Z и вектор хода. Не меняет изделие.',
    execute:async(_id,{openings,...choice},signal)=>{
      signal?.throwIfAborted();
      const card=selectRunner(await references(),choice);
      signal?.throwIfAborted();
      if(!openings.length)throw Error('Укажите координаты проёма хотя бы для одного ящика.');
      const layouts=openings.map((item,index)=>({index,...runnerLayout(card,item)}));
      const data={units:'mm',maker:card.maker,article:card.article,id:card.hardwareId,
        supportThicknessMm:card.supportThicknessMm,layouts,installed:false,releaseAllowed:false,
        note:'Проверь, что положения фасада согласуются с заданными габаритами и что опоры подходят по толщине. Не меняй подтверждённые параметры без согласования. После построения проверь и установи направляющие через assess_runner с action=assemble.'};
      return {content:[{type:'text',text:JSON.stringify(data)}],details:undefined};
    },
  };
}
