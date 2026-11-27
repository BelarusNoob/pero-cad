import { editExisting } from './edit-plan.js';
import { formatEditReport } from './edit-request.js';
import { samePublishedShape as same } from './edit-scope.js';
import { deriveMotions } from './motion.js';
import type { WebTurnInput, WebTurnResult } from './planner.js';
import { compileScene } from './scene.js';
import { modelError, type Motion, type Scene, type Vec3, type WebSpec } from './spec.js';

type Body=Scene['panels'][number]|NonNullable<Scene['solids']>[number];
type Slide=Extract<Motion['tracks'][number],{type:'slide'}>;
const parts=(scene:Scene):Body[]=>[...scene.panels,...(scene.solids??[])];
const norm=(text:string)=>text.normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё','е').trim();
const zero:Vec3=[0,0,0];
const near=(a:number,b:number)=>Math.abs(a-b)<=.101;
const shifted=(a:readonly number[],b:readonly number[],delta:readonly number[])=>a.every((n,i)=>near(n+delta[i],b[i]));
const fail=(message:string):never=>{throw modelError('MODEL_INVALID',message);};
const preserve='(?:корпус|материалы?|габариты?|форму|отделку|цвет|размеры?|остальные\\s+детали)';
const constraints=new RegExp('(?:[.;,]\\s*|\\n+|\\s+и\\s+)(?:сохрани(?:те)?|не\\s+(?:меняй(?:те)?|трогай(?:те)?))\\s+'+
  preserve+'(?:(?:\\s*,\\s*|\\s+и\\s+)'+preserve+')*[.!\\s]*$','u');

function readPose(text:string) {
  if(text.trim().endsWith('?'))return;
  let action=norm(text).replace(constraints,'').trim().replace(/[.!]+$/u,'').replace(/^пожалуйста[,\s]+/u,'');
  const state=/\s*,?\s+(?:в\s+)?положени[ея]\s*[:=]?\s*[«"]?(open|closed|открыто|закрыто)[»"]?$/u.exec(action);
  if(state)action=action.slice(0,state.index).trim();
  const measure=/\s+(?:(еще)\s+)?(на|до)\s+(?:(еще)\s+)?(?:демонстрационн\p{L}*\s+)?(\d+(?:[.,]\d+)?)\s*(мм|см|м)$/u.exec(action);
  if(measure)action=action.slice(0,measure.index).trim();
  action=action.replace(/\s+(?:полностью|до\s+упора)$/u,'');
  const request=/^(открой(?:те)?|выдвинь(?:те)?|открыть|выдвинуть|закрой(?:те)?|задвинь(?:те)?|закрыть|задвинуть)\s+(?:только\s+)?ящик(?:\s+(.*))?$/u.exec(action);
  if(!request)return;
  const target=request[2];
  const owner=target&&/^(?:в\s+|у\s+)?(?:(?:корпуса|тумбы|шкафа)\s+)?[«"]([^»"]+)[»"]$/u.exec(target)?.[1];
  const round=!!target&&/^(?:у\s+|в\s+)?(?:(?:этой|данной|той же|этой же)\s+)?круглой\s+тумбы(?:\s+pero)?$/u.test(target);
  if(target&&!owner&&!round)return;
  const base= /^(?:откр|выдв)/u.test(request[1])?1:0;
  const identified=state ? Number(/^(?:open|открыто)$/u.test(state[1])):base;
  const distance=measure?Number(measure[4].replace(',','.'))*(measure[5]==='м'?1000:measure[5]==='см'?10:1):undefined;
  return {base:base as 0|1,owner,round,conflict:base!==identified,distance,
    relative:measure?.[2]==='на',additional:!!(measure?.[1]||measure?.[3])};
}

export function isStoredDrawerPoseEdit(text:string,current:WebSpec) {
  return !!current.assemblies?.some(assembly=>assembly.template==='round-drawer-430') && !!readPose(text);
}

function sameMovedBody(before:Body,after:Body,delta:Vec3) {
  if(!shifted(before.min,after.min,delta)||!shifted(before.max,after.max,delta))return false;
  const part={...after,min:before.min,max:before.max};
  if(before.frame&&after.frame){
    if(!shifted(before.frame.origin,after.frame.origin,delta))return false;
    part.frame={...after.frame,origin:before.frame.origin};
  }
  if('bend' in before&&before.bend&&'bend' in after&&after.bend){
    if(!shifted(before.bend.center,after.bend.center,[delta[0],delta[2]]))return false;
    Object.assign(part,{bend:{...after.bend,center:before.bend.center}});
  }
  return same(before,part);
}

function verifyPose(before:Scene,after:Scene,motion:Motion,tracks:Slide[],base:0|1) {
  if(!same(before.materials,after.materials)||!same(before.modules,after.modules)||
      !same(before.motions?.map(item=>item.id===motion.id?{...item,base}:item),after.motions))
    fail('Не удалось сохранить материалы и связи выбранного ящика.');
  const deltas=new Map<string,Vec3>();
  for(const track of tracks){
    const delta=track.offset.map(value=>value*(base-motion.base)) as Vec3;
    for(const id of track.partIds){
      if(deltas.has(id))fail('Одна деталь относится к двум траекториям. Уточните механизм.');
      deltas.set(id,delta);
    }
  }
  const saved=parts(before), updated=new Map(parts(after).map(part=>[part.id,part]));
  if(saved.length!==updated.size)fail('Изменилось число деталей сохранённой редакции.');
  const oldGroups=new Map((before.groups??[]).map(group=>[group.id,group]));
  const newGroups=new Map((after.groups??[]).map(group=>[group.id,group]));
  if(oldGroups.size!==newGroups.size)fail('Изменился состав групп сохранённой сборки.');
  for(const group of oldGroups.values()){
    const next=newGroups.get(group.id);
    if(!next||!same(group,{...next,translation:group.translation}))fail('Изменилось крепление деталей выбранного ящика.');
  }
  const groupMotion=new Map<string,Vec3>();
  function worldShift(groupId:string|undefined):Vec3{
    if(!groupId)return zero;
    const found=groupMotion.get(groupId);
    if(found)return found;
    const old=oldGroups.get(groupId)!, next=newGroups.get(groupId)!;
    const inherited=worldShift(old.parentId);
    const shift=inherited.map((n,i)=>n+(next.translation??zero)[i]-(old.translation??zero)[i]) as Vec3;
    groupMotion.set(groupId,shift);
    return shift;
  }
  for(const part of saved){
    const change=deltas.get(part.id), next=updated.get(part.id);
    if(!next||!(change?sameMovedBody(part,next,change):same(part,next))||
      (part.groupId&&!shifted(zero,worldShift(part.groupId),change??zero)))
      fail('Не удалось изменить позу с сохранением детали «'+part.name+'».');
    deltas.delete(part.id);
  }
  if(deltas.size)fail('Не найдены все физические детали выбранной траектории.');
  const collisions=new Set(before.motionWarnings?.map(({motionId,partId,againstId})=>[motionId,partId,againstId].join('|')));
  if(after.motionWarnings?.some(({motionId,partId,againstId})=>!collisions.has([motionId,partId,againstId].join('|'))))
    fail('В выбранной позе одна из деталей мешает движению ящика.');
}

/** Store an existing engineering configuration only for an unambiguous request for one pose. */
export function applyCurrentDrawerPose(input:WebTurnInput):WebTurnResult|undefined {
  const spec=input.current;
  if(!spec?.assemblies?.length||input.pendingEdit||input.dimensionReview||input.referenceSpec)return;
  const request=readPose(input.text);
  if(!request)return;
  const reply=(kind:'answer'|'clarify',text:string)=>({kind,execution:'local-parameters' as const,text});
  if(request.conflict)return reply('clarify','Уточните положение ящика. В запросе указаны открытая и закрытая позы.');
  try{
    const saved=input.previousScene??compileScene(spec);
    const before=saved.motions?.length?saved:{...saved,motions:deriveMotions(saved,spec)};
    const owners=new Map(parts(before).map(part=>[part.id,part.moduleId]));
    const candidates=(before.motions??[]).filter(motion=>motion.kind==='drawer').flatMap(motion=>{
      const ownerIds=new Set(motion.tracks.flatMap(track=>track.partIds.map(id=>owners.get(id))));
      const owner=ownerIds.size===1?[...ownerIds][0]:undefined;
      const body=before.modules.find(item=>item.id===owner);
      const assembly=spec.assemblies?.find(item=>item.id===owner);
      if(request.owner&&request.owner!==norm(body?.name??'')&&request.owner!==norm(body?.id??''))return [];
      if(request.round&&assembly?.template!=='round-drawer-430')return [];
      return [{motion,assembly}];
    });
    if(!candidates.length)return;
    if(candidates.length>1)return reply('clarify','Уточните название корпуса и ящик, который нужно открыть или закрыть.');
    const [{motion,assembly}]=candidates;
    if(assembly?.template!=='round-drawer-430'||motion.id!==assembly.id+'~drawer-motion'||
      !motion.tracks.every((track):track is Slide=>track.type==='slide')||!motion.tracks.length)return;
    const tracks=motion.tracks;
    if(motion.base!==(assembly.configuration==='open'?1:0))
      return reply('clarify','Сохранённая позиция ящика расходится с его конструкцией. Уточните исходную редакцию.');
    const travel=Math.max(...tracks.map(track=>Math.hypot(...track.offset)));
    const expected=request.base===1||request.relative?travel:0;
    const amount=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}).format(travel);
    if(request.distance!==undefined&&Math.abs(request.distance-expected)>.001)
      return reply('clarify',`В сохранённой сборке подтверждён ход ${amount} мм. Уточните, оставить ящик закрытым или открыть на этот ход.`);
    if(motion.base===request.base&&request.additional)
      return reply('clarify',`Ящик уже в крайнем положении. Подтверждённый ход составляет ${amount} мм.`);
    if(motion.base===request.base)
      return reply('answer',request.base ? `Ящик уже открыт на ${amount} мм.` : 'Ящик уже закрыт.');
    const next=editExisting(spec,{operations:[{action:'setParameters',target:{kind:'assembly',id:assembly.id},
      params:{configuration:request.base?'open':'closed'}}]});
    verifyPose(before,next.scene,motion,tracks,request.base);
    const details=request.base?`Ящик открыт на ${amount} мм.`:'Ящик закрыт.';
    return {kind:'propose',execution:'local-parameters',spec:next.spec,text:formatEditReport([{number:1,details}])};
  }catch(error){
    return reply('clarify',error instanceof Error&&'code' in error&&error.code==='MODEL_INVALID'?error.message:
      'Не удалось подтвердить новую позу по сохранённой конструкции.');
  }
}
