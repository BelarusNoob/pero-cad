import type { Scene, ScenePanel, WebSpec } from './spec.js';
import { makeGlb } from './glb.js';
import { calculateProductionChecks } from './production-checks.js';
import { calculateProductionSheet } from './production-sheet.js';
import { mm, type Parameter } from './product-parameters.js';
import {profilesSeparated} from './product-profile.js';

export type ProductChecks = {
  modelStatus:'checked'|'review'|'blocked';
  productionReadiness:'incomplete'|'review';
  panelCount:number;
  motionCount:number;
  profileConflicts?:string[];
  separation?:{groups:number;minGapMm:number;parts:[string,string]};
  clearances:{first:string;second:string;gapMm:number}[];
  blocking:string[];
  review:string[];
  productionNotes:string[];
};

function spans(a:ScenePanel,b:ScenePanel) {
  return a.min.map((x,i)=>mm(Math.min(a.max[i],b.max[i])-Math.max(x,b.min[i])));
}

function plain(part:ScenePanel) {
  return !part.frame && !part.bend && !part.contours?.length && !part.holes.length && !part.milling?.length;
}

function flatContact(a:ScenePanel,b:ScenePanel) {
  if(!plain(a)||!plain(b))return false;
  const spans=a.min.map((x,i)=>Math.min(a.max[i],b.max[i])-Math.max(x,b.min[i])).sort((x,y)=>x-y);
  return Math.abs(spans[0])<1e-6 && spans[1]>1e-6;
}

// Ищем разрывы даже при самом благоприятном контакте габаритов. Смежность рамок
// не доказывает прочность, поэтому результат используется только как повод для сверки.
function fixedGroups(scene:Scene):ProductChecks['separation']{
  const moving=new Set(scene.motions?.flatMap(m=>m.tracks.flatMap(t=>t.partIds)));
  const parts=[...scene.panels,...scene.solids??[]].filter(part=>!moving.has(part.id)&&
    !['front','drawer-front','drawer','handle','hardware_proxy','appliance-envelope'].includes(part.role??''));
  const parent=parts.map((_,i)=>i);
  const root=(i:number)=>{
    while(i!==parent[i]){parent[i]=parent[parent[i]];i=parent[i];}
    return i;
  };
  let groups=parts.length;
  for(let i=0;i<parts.length;i++)for(let j=0;j<i;j++){
    const u=root(i),v=root(j);
    if(u===v)continue;
    const a=parts[i],b=parts[j];
    let positive=0,axis=0;
    for(;axis<3;axis++){
      const overlap=Math.min(a.max[axis],b.max[axis])-Math.max(a.min[axis],b.min[axis]);
      if(overlap< -1e-6)break;
      if(overlap>1e-6)positive++;
    }
    if(axis===3&&positive>=2){parent[u]=v;groups--;}
  }
  if(groups<2)return;
  let squared=Infinity;
  let nearest:[string,string]|undefined;
  for(let i=0;i<parts.length;i++)for(let j=0;j<i;j++){
    if(root(i)===root(j))continue;
    const a=parts[i],b=parts[j];
    let distance=0;
    for(let k=0;k<3;k++)distance+=Math.max(0,a.min[k]-b.max[k],b.min[k]-a.max[k])**2;
    if(distance<squared){squared=distance;nearest=[a.id,b.id];}
  }
  if(nearest)return {groups,minGapMm:mm(Math.sqrt(squared)),parts:nearest};
}

// Исключаем только чистый повтор проверенного габарита. Пояснения о деталях, материалах,
// допусках и оценках по фото требуют проверки даже при совпадении самих чисел.
function repeatsConfirmedSize(note:string,parameters:Record<string,Parameter>) {
  const text=note.toLowerCase().trim().replace(/\s+/gu,' ').replace(/\.$/u,'');
  const matches=(axis:string,value:string)=>{
    const actual=parameters['overall.'+axis];
    return actual?.source==='confirmed'&&actual.value===Number(value.replace(',','.'));
  };
  const named=text.match(/^(ширина|высота|глубина)(?: изделия)?[ :—-]+(\d+(?:[.,]\d+)?) мм$/u);
  if(named)return matches(named[1]==='ширина'?'width':named[1]==='высота'?'height':'depth',named[2]);
  const triple=text.match(/^(?:габариты|размеры)(?: изделия)?[ :—-]+(\d+(?:[.,]\d+)?) *[×xх] *(\d+(?:[.,]\d+)?) *[×xх] *(\d+(?:[.,]\d+)?) мм(?: приняты по (?:размерам|замерам|данным) (?:заказчика|пользователя))?(?: как внешние размеры корпуса)?$/u);
  if(!triple)return false;
  const datum=parameters['overall.depthDatum'];
  if(text.endsWith('корпуса')&&(datum?.source!=='confirmed'||datum.value!=='closed-panels'))return false;
  return matches('width',triple[1])&&matches('height',triple[2])&&matches('depth',triple[3]);
}

export function checkProduct(spec:WebSpec,scene:Scene,glb=makeGlb(scene),parameters:Record<string,Parameter>={}):ProductChecks {
  const blocking=new Set<string>(), review=new Set<string>(), production=new Set<string>();
  const clearances:ProductChecks['clearances']=[];
  const machining=calculateProductionSheet(scene);
  const checks=calculateProductionChecks(scene,glb);
  const separation=fixedGroups(scene);
  if(separation){
    const closest=separation.minGapMm>0?'Минимальный зазор между габаритами '+separation.minGapMm+' мм.':
      'Даже у ближайших деталей не подтверждена площадка контакта.';
    review.add('Неподвижные детали разделены на '+separation.groups+' групп. '+closest+' '+
      separation.parts.join(' и ')+'. Проверьте соединение или подтвердите раздельное размещение.');
  }
  const panels=new Map(scene.panels.map(p=>[p.id,p]));
  const profileConflicts:string[]=[];
  const profiles=new Set(spec.profiles?.map(p=>p.id+'/solid'));
  const solids=new Map(scene.solids?.map(p=>[p.id,p]));
  for(const member of spec.profiles??[]){
    const id=member.id+'/solid',part=solids.get(id);
    if(!part)blocking.add(member.name+' — нет рассчитанного профиля.');
    else if(Math.min(member.from[1],member.to[1])===0&&Math.max(member.from[1],member.to[1])>0&&mm(part.min[1])<0)
      profileConflicts.push(id+' — пята ниже плоскости пола на '+(-mm(part.min[1]))+' мм. Проверьте рез по Y.');
  }
  for(const finding of checks.findings) {
    const ids=finding.partIds.join(' и ');
    if((finding.kind==='overlap'||finding.kind==='duplicate')&&finding.partIds.some(id=>profiles.has(id))){
      const [a,b]=finding.partIds.map(id=>solids.get(id));
      if(a&&b&&finding.kind==='overlap'&&finding.partIds.every(id=>profiles.has(id))&&profilesSeparated(a,b)){
        review.add('В CAD профили разделены плоскостью. В сетке обнаружено пересечение '+finding.volumeMm3+
          ' мм³. Проверьте стык '+ids+'.');
        continue;
      }
      const positions=finding.partIds.map(id=>solids.get(id)??panels.get(id)).map(p=>p&&p.id+
        ' ['+p.min.map(mm).join(',')+']–['+p.max.map(mm).join(',')+']').join(' и ');
      profileConflicts.push('Пересечение '+positions+'. Проверьте плоскости срезов и опирание.');
    }
    if(finding.kind==='edge')production.add('Проверьте облицовку открытых торцов.');
    else if((finding.kind==='overlap'||finding.kind==='duplicate')&&finding.partIds.length===2&&finding.partIds.every(id=>panels.has(id))){
      const [a,b]=finding.partIds.map(id=>panels.get(id)!);
      const bounds=(p:ScenePanel)=>p.id+' ['+p.min.map(mm).join(',')+']–['+p.max.map(mm).join(',')+']';
      const volume=finding.volumeMm3===undefined?'':' Объём пересечения '+finding.volumeMm3+' мм³.';
      blocking.add((finding.kind==='duplicate'?'Совпадение панелей ':'Пересечение панелей ')+bounds(a)+' и '+bounds(b)+
        '. Перекрытие габаритов по X, Y, Z '+spans(a,b).map(n=>Math.max(0,n)).join(' × ')+' мм.'+volume);
    }
    else if(finding.severity==='warning')review.add(finding.message+' '+ids);
  }
  for(const issue of profileConflicts)review.add(issue);
  for(const check of checks.checks){
    if(check.coverage!=='checked' && (check.kind==='overlap'||check.kind==='duplicate'))
      review.add('Не все объёмы удалось проверить на пересечения.');
    if(check.coverage==='partial' && check.kind!=='overlap' && check.kind!=='duplicate')
      production.add(check.note??'Часть технологических проверок недоступна.');
  }
  for(const warning of scene.motionWarnings??[])review.add(warning.message);
  for (const note of spec.assumptions)if(!repeatsConfirmedSize(note,parameters))review.add(note);
  if(machining.status!=='ready')production.add('Неполная ведомость деталировки.');
  if(scene.materials.some(m=>m.thicknessEstimate||m.appearanceEstimate))production.add('Нужно подтвердить материал или толщину.');
  if(scene.panels.length>1&&!spec.modules.length)production.add('Для отдельных панелей требуется проверка соединений и присадки.');
  for(const module of spec.modules){
    const members=scene.panels.filter(p=>p.moduleId===module.id);
    const count=(role:string)=>members.filter(p=>p.role===role).length;
    if(!module.shelfGrid){
      const expected=(module.partitions+1)*module.shelves;
      if(count('shelf')!==expected)blocking.add(module.name+' — проверьте число полок. По заданию '+expected+', в сцене '+count('shelf')+'.');
      const shelves=members.filter(p=>p.role==='shelf');
      const axis=module.yaw%180===0?0:2;
      const dividers=members.filter(p=>p.role==='partition');
      const bins=Array<number>(module.partitions+1).fill(0);
      for(const shelf of shelves){
        const centre=(shelf.min[axis]+shelf.max[axis])/2;
        const bay=dividers.filter(divider=>divider.max[axis]<=centre).length;
        bins[bay]++;
      }
      if(dividers.length!==module.partitions||bins.some(n=>n!==module.shelves))
        blocking.add(module.name+' — проверьте распределение полок по секциям.');
    }
    if(count('front')!==module.doors || count('drawer-front')!==module.drawers)
      blocking.add(module.name+' — число фасадов расходится со спецификацией.');
    if(module.doors && !module.fittingsSchedule?.hinges)production.add('Нет подтверждённой ведомости петель.');
    if(module.drawers && (!module.fittingsSchedule?.runners||!module.drawerBox?.runner?.article))
      production.add('Нужно проверить артикул направляющих и присадку ящиков.');
    if(!module.fittingsSchedule?.joinery)production.add('Не подтверждены крепёж и присадка корпуса.');
    const fronts=members.filter(p=>['front','drawer-front'].includes(p.role));
    for (const [i,a] of fronts.entries()) for(const b of fronts.slice(i+1)){
      const distances=spans(a,b);
      const gaps=distances.filter(n=>n<=0);
      if(gaps.length===1){
        const gapMm=Math.abs(gaps[0]);
        clearances.push({first:a.id,second:b.id,gapMm});
        if(gapMm===0)review.add('Нет зазора между фасадами '+a.id+' и '+b.id+'.');
      }
    }
  }
  // Для простых панелей отделяем подозрение на отсутствие контакта от доказанного столкновения.
  for(const part of scene.panels){
    if(!['shelf','partition'].includes(part.role)||scene.panels.length<2)continue;
    const contact=scene.panels.some(other=>other.id!==part.id && flatContact(part,other));
    if(!contact)review.add(part.name+' — не подтверждён контакт с другими панелями. Проверьте опоры.');
  }
  return {modelStatus:blocking.size?'blocked':review.size?'review':'checked',
    productionReadiness:production.size||review.size||blocking.size?'incomplete':'review',
    panelCount:scene.panels.length,motionCount:scene.motions?.length??0,clearances,profileConflicts,...(separation&&{separation}),
    blocking:[...blocking],review:[...review],productionNotes:[...production]};
}
