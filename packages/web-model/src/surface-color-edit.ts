import { editExisting } from './edit-plan.js';
import { editRequests, formatEditReport } from './edit-request.js';
import { samePublishedShape } from './edit-scope.js';
import { compileScene } from './scene.js';
import { modelError } from './spec.js';
import type { WebTurnInput, WebTurnResult } from './planner.js';

const selectors=[
  {words:'задн\\p{L}*\\s+стенк\\p{L}*|задник\\p{L}*|спинк\\p{L}*',roles:['back'],label:'Задняя стенка'},
  {words:'фасад\\p{L}*\\s+(?:выдвижн\\p{L}*\\s+)?ящик\\p{L}*',roles:['drawer-front'],label:'Фасады ящиков'},
  {words:'(?:горизонтальн\\p{L}*\\s+)?полк\\p{L}*',roles:['shelf'],label:'Полка'},
  {words:'(?:распашн\\p{L}*\\s+)?(?:дверц|створк)\\p{L}*',roles:['front'],label:'Дверцы'},
  {words:'(?:вертикальн\\p{L}*\\s+)?перегородк\\p{L}*',roles:['partition'],label:'Перегородки'},
];
const colors:Record<string,string>={белый:'#ffffff',черный:'#000000',серый:'#808080',красный:'#ff0000',синий:'#0000ff',зеленый:'#008000'};
export function readSurfaceColor(textInput:string){
  if(editRequests(textInput).length!==1)return;
  const text=textInput.toLowerCase().replaceAll('ё','е').trim().replace(/[.!]+$/u,'')
    .replace(/[,;]\s*(?:(?:полки|корпус|фасады|остальн\p{L}*|проч\p{L}*|детали)(?:\s+и\s+(?:полки|корпус|фасады|детали))?)\s+(?:оставь|сохрани)\s+(?:прежн|как\s+есть|без\s+изменени)\p{L}*$/u,'');
  const match=/^(?:перекрась|покрась|(?:измени|поменяй)\s+(?:только\s+)?цвет|сделай)\s+(?:цвет\s+)?(?:только\s+)?(.+?)\s+(?:в\s+(?:цвет\s+)?|на\s+)(#[a-f0-9]{6}|[а-я]+)$/u.exec(text);
  if(!match)return;
  const scope=match[1], color=colors[match[2]]??(/^#[0-9a-f]{6}$/u.test(match[2])?match[2]:undefined);
  if(!color)return;
  const name=scope.replace(/^(?:всех?|обеих?|обе|обоих)\s+/u,'');
  const middle=/^средн\p{L}*\s+/u.test(name), base=name.replace(/^средн\p{L}*\s+/u,'');
  const found=selectors.find(s=>new RegExp('^(?:'+s.words+')$','u').test(base));
  if(found)return {scope,color,middle,base,found};
}

export function applySurfaceColor(input:WebTurnInput):WebTurnResult|undefined{
  if(!input.current||input.dimensionReview||input.referenceSpec||input.images.some(i=>i.source==='current'))return;
  const request=readSurfaceColor(input.text);
  if(!request)return;
  const {scope,color,middle,base,found}=request;
  const spec=input.current,before=input.previousScene??compileScene(spec);
  let selected=before.panels.filter(p=>found.roles.includes(p.role));
  if(middle && selected.length>1){
    selected.sort((a,b)=>(a.min[1]+a.max[1])-(b.min[1]+b.max[1]));
    if(selected.length%2===0)return {kind:'clarify',text:'Уточните, какую из двух средних деталей перекрасить.',execution:'local-parameters'};
    selected=[selected[(selected.length-1)/2]];
  }else if(selected.length>1 && !/^(?:всех?|обе|фасад[ыо]|дверцы|полки|перегородки|створки)/u.test(scope))
    return;
  if(!selected.length)return {kind:'clarify',execution:'local-parameters',text:'В модели не нашёл деталь «'+base+'». Укажите её название или секцию.'};
  const material=new Map(before.materials.map(m=>[m.id,m.color.toLowerCase()]));
  if(selected.every(p=>material.get(p.materialId)===color))return {kind:'answer',execution:'local-parameters',text:'У выбранных деталей уже цвет '+color+'.'};
  const updated=editExisting(spec,{operations:selected.map(p=>({action:'setAppearance',target:{kind:'part',id:p.id},params:{color}}))});
  const after=compileScene(updated.spec),targetIds=new Set(selected.map(p=>p.id)),parts=new Map([...after.panels,...after.solids??[]].map(p=>[p.id,p]));
  if(parts.size!==before.panels.length+(before.solids?.length??0)||!samePublishedShape(before.motions,after.motions))throw modelError('MODEL_INVALID','Изменился состав или движение деталей при замене цвета.');
  for(const prior of [...before.panels,...before.solids??[]]){
    const actual=parts.get(prior.id);
    if(!actual||!samePublishedShape(prior,targetIds.has(prior.id)?{...actual,materialId:prior.materialId}:actual))
      throw modelError('MODEL_INVALID','Изменилась геометрия при замене цвета.');
    if(targetIds.has(prior.id)&&after.materials.find(m=>m.id===actual.materialId)?.color.toLowerCase()!==color)throw modelError('MODEL_INVALID','Отделка не применилась к выбранной детали.');
  }
  return {kind:'propose',spec:updated.spec,execution:'local-parameters',preservedEnvelope:true,
    ...(input.caseworkSource&&{caseworkSource:input.caseworkSource}),text:formatEditReport([{number:1,details:found.label+' — цвет '+color+'.'}])};
}
