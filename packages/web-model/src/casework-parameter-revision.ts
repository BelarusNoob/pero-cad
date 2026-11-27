import { isDeepStrictEqual as equal } from 'node:util';
import { formatEditReport } from './edit-request.js';
import { samePublishedShape } from './edit-scope.js';
import { compileScene } from './scene.js';
import type { Scene, ScenePanel, Vec3, WebSpec } from './spec.js';

type Part = Scene['panels'][number] | NonNullable<Scene['solids']>[number];
type Row = { id:string; name?:string; label?:string };
type Feature = 'pulls'|'mounting'|'corners'|'pocket'|'hooks';
type OpeningSize = { width?:number; height?:number; aboveFloor?:number; aboveSeat?:number };
export type ParameterRevisionScope = Record<Feature,boolean> & {
  bodyId:string;
  dimensions:Partial<Record<'width'|'height'|'depth',number>>;
  bodyDimensions?:Vec3;
  radiusMm?:number;
  gapMm?:number;
  setbackMm?:number;
  opening?:OpeningSize;
};

export class CaseworkRevisionConflict extends Error {}
const conflict = (message:string):never=>{throw new CaseworkRevisionConflict(message);};
const parts = (scene:Scene):Part[]=>[...scene.panels,...scene.solids??[]];
const byId = <T extends {id:string}>(rows:readonly T[])=>new Map(rows.map(row=>[row.id,row]));
const rounded = (n:number)=>Math.round(n*1000)/1000;
const approximate = (a:number,b:number)=>Math.abs(a-b)<=.11;
const pose = (part:Part)=>[part.min,part.max];

/** Reference bounds exclude independently added geometry and retained user accessories. */
export function caseworkParameterExtent(saved:Scene,reference:Scene):Vec3 {
  const known=new Set(parts(reference).map(part=>part.id));
  const matched=parts(saved).filter(part=>known.has(part.id));
  if(!matched.length)return conflict('Не удалось сопоставить сохранённый корпус с его размерной разметкой.');
  return [0,1,2].map(axis=>Math.max(...matched.map(part=>part.max[axis]))-
    Math.min(...matched.map(part=>part.min[axis]))) as Vec3;
}

const preserved = new Set(['name','label','materialId','boardMaterial','frontMaterial','backMaterial','edgeMaterial',
  'exteriorMaterial','plinthMaterial','cheekMaterialId','countertopMaterial','sku','band']);
const plain = (value:unknown):value is Record<string,unknown> => value!==null&&typeof value==='object'&&!Array.isArray(value);
const list = (value:unknown):Row[]=>Array.isArray(value)?value:[];

function transferValue(saved:unknown,old:unknown,next:unknown,label:string,key:string):unknown {
  if(equal(old,next)||preserved.has(key)||equal(saved,next))return saved;
  if(plain(saved)&&plain(old)&&plain(next)){
    const out={...saved};
    for(const field of new Set([...Object.keys(old),...Object.keys(next)])){
      const value=transferValue(saved[field],old[field],next[field],label,field);
      if(value===undefined)delete out[field];
      else out[field]=value;
    }
    return out;
  }
  if(key==='milling'){
    const milling=transferRows(list(saved),list(old),list(next),'фрезеровка '+label);
    return milling.length?milling:undefined;
  }
  if(Array.isArray(saved)&&Array.isArray(old)&&Array.isArray(next)){
    if(key==='partIds'||key==='requiresOpen'){
      const removed=new Set(old.filter(value=>!next.includes(value)));
      return [...new Set([...saved.filter(value=>!removed.has(value)),...next.filter(value=>!old.includes(value))])];
    }
    if(key==='tracks'&&saved.length===old.length&&old.length===next.length&&
        old.every((track,i)=>track.type===next[i].type&&track.type===saved[i].type))
      return saved.map((track,i)=>transferValue(track,old[i],next[i],label,'траектория'));
  }
  if(equal(saved,old))return structuredClone(next);
  return conflict('Изменение затрагивает сохранённую настройку детали «'+label+'» ('+key+'). Уточните, можно ли заменить эту привязку.');
}

function transferRows<T extends Row>(saved:readonly T[],before:readonly T[],after:readonly T[],kind:string):T[] {
  const previous=byId(before), candidate=byId(after), existing=byId(saved);
  const label=(row:T)=>row.name??row.label??row.id;
  const output=saved.flatMap(row=>{
    const old=previous.get(row.id), next=candidate.get(row.id);
    if(!old||equal(old,next))return [row];
    if(!next){
      if(!equal(row,old))return conflict('Изменение требует удалить «'+label(row)+'» с собственной сохранённой настройкой. Уточните эту деталь.');
      return [];
    }
    return [transferValue(row,old,next,label(row),kind) as T];
  });
  for(const next of after){
    const prior=previous.get(next.id), current=existing.get(next.id);
    if(prior){
      if(!current&&!equal(prior,next))return conflict('Изменение требует отсутствующую сохранённую деталь «'+label(next)+'».');
    }else if(!current)output.push(structuredClone(next));
    else if(!equal(current,next))return conflict('Новая деталь совпадает с сохранённой «'+label(current)+'». Уточните крепление.');
  }
  return output;
}

function placeAttachedCustomParts(spec:WebSpec,base:WebSpec,before:Scene,scope:ParameterRevisionScope,deltaY:number) {
  const moved=new Set<string>();
  if(!scope.mounting||Math.abs(deltaY)<.005)return moved;
  const bodyParts=new Set(parts(before).filter(p=>p.moduleId===scope.bodyId).map(p=>p.id));
  const transition=<T extends {id:string;y:number}>(rows:T[],generated:readonly T[],suffix:string)=> {
    const known=byId(generated);
    for(const row of rows){
      const id=row.id+suffix;
      if(known.has(row.id)||!bodyParts.has(id))continue;
      row.y=rounded(row.y+deltaY);moved.add(id);
    }
  };
  transition(spec.panels,base.panels,'/panel');
  transition(spec.solids??[],base.solids??[],'/solid');
  const motions=byId(base.motions??[]);
  for(const motion of spec.motions??[]){
    if(motions.has(motion.id))continue;
    for(const track of motion.tracks){
      if(!track.partIds.some(id=>moved.has(id)))continue;
      if(!track.partIds.every(id=>bodyParts.has(id)))return conflict('Сохранённая траектория «'+motion.label+'» связывает корпус с независимой деталью.');
      if(track.type==='hinge')track.pivot[1]=rounded(track.pivot[1]+deltaY);
    }
  }
  return moved;
}

function keepEditBindings(spec:WebSpec,before:Scene,after:Scene) {
  const old=byId(before.panels),next=byId(after.panels);
  const direction=(n:number)=>Math.abs(n)<.001?0:Math.sign(n);
  function topology(panel:ScenePanel) {
    return panel.contours?.map(loop=>loop.map(segment=>segment.type==='circle'?['circle',...segment.center]:
      [segment.type,direction(segment.end[0]-segment.start[0]),direction(segment.end[1]-segment.start[1]),
        ...(segment.type==='arc'?[segment.clockwise]:[])]));
  }
  for(const edit of spec.objectEdits??[]){
    if(edit.action==='setEdge'&&edit.selector.kind==='segment'){
      const a=old.get(edit.target.id),b=next.get(edit.target.id);
      if(a&&b&&!equal(topology(a),topology(b)))
        conflict('У детали «'+a.name+'» изменился контур для сохранённого индекса кромки. Укажите нужную кромку заново.');
    }
    if(edit.action==='relocateMount'){
      const a=old.get(edit.host),b=next.get(edit.host);
      if(a&&b&&edit.holeIndices.some(index=>!equal(a.holes[index],b.holes[index])))
        conflict('У детали «'+a.name+'» изменилась присадка, на которой закреплена сохранённая фурнитура.');
    }
  }
}

/** Apply only the difference between two runs of the same compiler onto the saved revision. */
export function mergeCaseworkParameterRevision(input: {
  saved:WebSpec; base:WebSpec; baseline:Scene; candidate:WebSpec; before:Scene; scope:ParameterRevisionScope;
}) {
  const {saved,base,baseline,candidate,before,scope}=input, spec=structuredClone(saved);
  const reference=compileScene(candidate);
  keepEditBindings(saved,baseline,reference);
  spec.modules=transferRows(spec.modules,base.modules,candidate.modules,'корпус');
  spec.panels=transferRows(spec.panels,base.panels,candidate.panels,'панель');
  if(scope.pocket){
    const previous=byId(base.panels), next=byId(candidate.panels);
    for(const panel of spec.panels){
      const original=previous.get(panel.id), changed=next.get(panel.id);
      // A generated backing label follows its new function. Custom labels stay with their parts.
      if(original?.name==='Отделка открытой ниши'&&panel.name===original.name&&changed?.name==='Передняя стенка кармана')
        panel.name=changed.name;
    }
  }
  if(spec.solids||base.solids||candidate.solids)spec.solids=transferRows(spec.solids??[],base.solids??[],candidate.solids??[],'деталь');
  if(spec.groups||base.groups||candidate.groups)spec.groups=transferRows(spec.groups??[],base.groups??[],candidate.groups??[],'сборка');
  if(spec.motions||base.motions||candidate.motions)spec.motions=transferRows(spec.motions??[],base.motions??[],candidate.motions??[],'движение');
  if(spec.fittings||base.fittings||candidate.fittings)spec.fittings=transferRows(spec.fittings??[],base.fittings??[],candidate.fittings??[],'фурнитура');
  const oldBody=saved.modules.find(module=>module.id===scope.bodyId), nextBody=spec.modules.find(module=>module.id===scope.bodyId);
  if(!oldBody||!nextBody)return conflict('Не удалось сопоставить изменяемый корпус с сохранённой сборкой.');
  const deltaY=nextBody.y-oldBody.y, moved=placeAttachedCustomParts(spec,base,before,scope,deltaY);
  let after:Scene;
  try{after=compileScene(spec);}
  catch(error){
    return conflict('Изменение несовместимо с сохранённой привязкой. '+(error instanceof Error?error.message:String(error)));
  }
  const generated=byId(parts(baseline)), proposed=byId(parts(reference));
  const final=byId(parts(after));
  for(const prior of parts(before)){
    const actual=final.get(prior.id);
    const changed=!equal(generated.get(prior.id),proposed.get(prior.id));
    if(actual && prior.materialId!==actual.materialId)
      return conflict('Изменение затрагивает сохранённый материал детали «'+prior.name+'».');
    if(moved.has(prior.id)){
      if(!actual||![prior.min,prior.max].every((point,index)=>point.every((v,axis)=>
        approximate(v+(axis===1?deltaY:0),[actual.min,actual.max][index][axis]))))
        return conflict('Сохранённая привязка детали «'+prior.name+'» мешает поднять корпус.');
    }else if(!changed&&!samePublishedShape(prior,actual))
      return conflict('Изменение затрагивает соседнюю деталь «'+prior.name+'». Уточните её привязку.');
  }
  verifyParameters(before,after,baseline,reference,scope);
  return {spec,after,reference};
}

function shellFloor(scene:Scene,bodyId:string){
  const walls=scene.panels.filter(p=>p.moduleId===bodyId&&(p.role==='side-l'||p.role==='side-r'||p.role==='bottom'));
  return Math.min(...walls.map(panel=>panel.min[1]));
}
function pocketDepth(scene:Scene,bodyId:string){
  const rear=scene.panels.filter(p=>p.moduleId===bodyId&&p.name==='Задняя стенка кармана');
  const skins=scene.panels.filter(p=>p.moduleId===bodyId&&p.name==='Передняя стенка кармана');
  if(rear.length!==1||!skins.length)return;
  const axis=rear[0].plane==='xy'?2:0;
  const offsets=skins.map(p=>Math.abs((p.min[axis]+p.max[axis]-rear[0].min[axis]-rear[0].max[axis])/2));
  if(offsets.every(mm=>approximate(mm,offsets[0])))return rounded(offsets[0]);
}
export function pocketOpening(scene:Scene,bodyId:string):OpeningSize|undefined {
  const panels=scene.panels.filter(panel=>panel.moduleId===bodyId);
  const headers=panels.filter(panel=>panel.name==='Верхний откос кармана');
  const sills=panels.filter(panel=>panel.name==='Нижний откос кармана');
  const rear=panels.filter(panel=>panel.name==='Задняя стенка кармана');
  if(headers.length!==1||sills.length!==1||rear.length!==1||headers[0].min[1]<=sills[0].max[1])return;
  const [header]=headers,[sill]=sills,axis=rear[0].plane==='xy'?0:2;
  const seats=(scene.solids??[]).filter(part=>part.moduleId===bodyId&&part.role==='seat');
  return {width:rounded(header.max[axis]-header.min[axis]),height:rounded(header.min[1]-sill.max[1]),aboveFloor:rounded(sill.max[1]),
    ...(seats.length===1&&{aboveSeat:rounded(sill.max[1]-seats[0].max[1])})};
}
function cutRadii(scene:Scene,bodyId:string) {
  return [...new Set((scene.solids??[]).filter(part=>part.moduleId===bodyId&&part.role==='front-corner'&&part.geometry.kind==='extrusion')
    .flatMap(part=>part.geometry.kind==='extrusion'?part.geometry.contours.flatMap(loop=>loop.flatMap(segment=>
      segment.type==='arc'?[rounded(Math.hypot(segment.start[0]-segment.center[0],segment.start[1]-segment.center[1]))]:[])):[]))];
}
function fingerPulls(scene:Scene,bodyId:string){
  return scene.panels.filter(p=>p.moduleId===bodyId).flatMap(p=>p.milling?.filter(cut=>cut.id==='finger-pull').map(cut=>[p.id,cut] as const)??[]);
}
function handles(scene:Scene,bodyId:string){
  return (scene.solids??[]).filter(s=>s.moduleId===bodyId&&s.role==='handle');
}
function hooks(scene:Scene,bodyId:string){
  return (scene.solids??[]).filter(s=>s.moduleId===bodyId&&/крюч/u.test(s.name.toLowerCase()));
}
function verifyParameters(before:Scene,after:Scene,baseline:Scene,reference:Scene,scope:ParameterRevisionScope){
  const id=scope.bodyId;
  if(scope.radiusMm!==undefined&&!cutRadii(after,id).some(r=>approximate(r,scope.radiusMm!)))
    conflict('На сохранённом корпусе не подтверждается скругление R'+scope.radiusMm+' мм. Уточните переход.');
  if(scope.gapMm!==undefined&&!approximate(shellFloor(after,id),scope.gapMm))
    conflict('Сохранённая отметка корпуса препятствует установке просвета '+scope.gapMm+' мм.');
  if(scope.setbackMm!==undefined&&(pocketDepth(after,id)===undefined||!approximate(pocketDepth(after,id)!,scope.setbackMm)))
    conflict('На сохранённой облицовке не подтверждается отступ глубины '+scope.setbackMm+' мм.');
  if(scope.opening){
    const built=pocketOpening(after,id);
    if(!built||(Object.keys(scope.opening) as (keyof OpeningSize)[]).some(axis=>scope.opening?.[axis]!==undefined&&
      (built[axis]===undefined||!approximate(built[axis]!,scope.opening[axis]!))))
      conflict('На сохранённой облицовке не подтвердились заданные размеры или отметка проёма кармана.');
  }
  if(scope.pulls){
    const previous=new Map(fingerPulls(baseline,id)),next=new Map(fingerPulls(reference,id)),actual=new Map(fingerPulls(after,id));
    for(const faceId of new Set([...previous.keys(),...next.keys()])){
      const old=previous.get(faceId),expected=next.get(faceId),built=actual.get(faceId);
      if(!equal(old,expected)&&(!equal(expected?.profile,built?.profile)||!equal(expected?.path,built?.path)||
          expected?.face!==built?.face||expected?.boundary!==built?.boundary))
        conflict('Сохранённая обработка препятствует изменению захвата на фасаде «'+
          (before.panels.find(p=>p.id===faceId)?.name??faceId)+'».');
    }
  }
  const existingWarnings=new Set((before.motionWarnings??[]).map(w=>[w.motionId,w.partId,w.againstId].join('\0')));
  if((after.motionWarnings??[]).some(w=>!existingWarnings.has([w.motionId,w.partId,w.againstId].join('\0'))))
    conflict('Изменение создаёт препятствие на существующей траектории. Уточните примыкающую деталь.');
}

/** Keep receipts to the features actually changed in the materialized revision. */
export function summarizeCaseworkParameters(before:Scene,after:Scene,oldExtent:Vec3,extent:Vec3,scope:ParameterRevisionScope,request:string) {
  const id=scope.bodyId, clauses=request.split(/[;!?\n]+|\.(?!\d)/u), notes:{at:number;text:string}[]=[];
  const say=(pattern:RegExp,text:string)=>{
    const at=clauses.findIndex(clause=>pattern.test(clause));
    notes.push({at:at<0?clauses.length+notes.length:at,text});
  };
  if(Object.keys(scope.dimensions).length&&!equal(oldExtent.map(rounded),extent.map(rounded)))
    say(/ширин|глубин|высот|габарит/iu,'Габариты '+(scope.bodyDimensions?'корпуса ':'изделия ')+
      (scope.bodyDimensions??extent).map(rounded).join(' × ')+' мм.');
  if(scope.corners&&!equal(cutRadii(before,id),cutRadii(after,id))){
    const radii=cutRadii(after,id);
    const radius=scope.radiusMm??Math.max(...radii);
    if(Number.isFinite(radius))say(/радиус|скругл|(?:^|\s)[RР]\s*\d/iu,'Радиус перехода корпуса '+radius+' мм.');
  }
  if(scope.pulls){
    const oldCuts=fingerPulls(before,id),cuts=fingerPulls(after,id);
    const oldHandles=handles(before,id),newHandles=handles(after,id);
    const depth=scope.bodyDimensions&&!Object.keys(scope.dimensions).length?
      ([0,2] as const).find(axis=>!approximate(oldExtent[axis],extent[axis])):undefined;
    const reach=depth===undefined?'':' Полная глубина '+rounded(extent[depth])+' мм.';
    if(!equal(oldCuts,cuts)){
      const prior=new Map(oldCuts),changed=cuts.filter(([panel,cut])=>!equal(prior.get(panel),cut)).length;
      say(/ручк|захват|пальц|выемк|фрезер/iu,changed?
        'Изменены фрезерованные захваты на '+changed+' фасадах.'+reach:'Выборка под захват снята.'+reach);
    }else if(!equal(oldHandles,newHandles))say(/ручк|захват/iu,
      (newHandles.length<oldHandles.length?'Снято наружных ручек — '+(oldHandles.length-newHandles.length)+'.':'Изменены ручки на '+newHandles.length+' фасадах.')+reach);
  }
  if(scope.pocket){
    const old=pocketDepth(before,id),next=pocketDepth(after,id);
    if(old!==next&&next!==undefined)say(/ниш|карман|откос/iu,'Встроенный карман с задней стенкой. Отступ '+next+' мм.');
    else if(old!==undefined&&next===undefined)say(/ниш|карман|откос/iu,'Изменена конструкция ниши.');
    const previous=pocketOpening(before,id),built=pocketOpening(after,id);
    if(previous&&built){
      const changedWidth=previous.width!==built.width,changedHeight=previous.height!==built.height;
      if(changedWidth&&changedHeight)say(/про[её]м|карман|ниш/iu,'Проём кармана '+built.width+' × '+built.height+' мм.');
      else if(changedWidth)say(/ширин|про[её]м|карман/iu,'Ширина проёма кармана '+built.width+' мм.');
      else if(changedHeight)say(/высот|про[её]м|карман/iu,'Высота проёма кармана '+built.height+' мм.');
    }
    if(previous&&built&&previous.aboveFloor!==built.aboveFloor&&
      (scope.opening?.aboveFloor!==undefined||scope.opening?.aboveSeat!==undefined||previous.height===built.height)){
      const seat=scope.opening?.aboveSeat!==undefined&&built.aboveSeat!==undefined;
      say(/откос|карман|ниш/iu,'Нижний откос кармана на высоте '+(seat?built.aboveSeat:built.aboveFloor)+' мм '+(seat?'над сиденьем.':'от пола.'));
    }
  }
  if(scope.mounting){
    const beforeLegs=(before.solids??[]).filter(p=>p.moduleId===id&&p.role==='leg');
    const afterLegs=(after.solids??[]).filter(p=>p.moduleId===id&&p.role==='leg');
    const floor=shellFloor(after,id);
    if(!equal(beforeLegs,afterLegs)&&afterLegs.length){
      const [first]=afterLegs;
      say(/ножк|опор|подвес/iu,'Ножки высотой '+rounded(first.max[1]-first.min[1])+' мм.');
    }else if(Number.isFinite(floor)&&!approximate(floor,shellFloor(before,id)))
      say(/подвес|просвет|цокол|ножк|отметк/iu,'Низ корпуса на высоте '+rounded(floor)+' мм от пола.');
  }
  if(scope.hooks&&!equal(hooks(before,id).map(pose),hooks(after,id).map(pose)))
    say(/крюч|вешал/iu,'Изменено размещение крючков. В модели '+hooks(after,id).length+'.');
  const grouped=new Map<number,string[]>();
  for(const note of notes)grouped.set(note.at,[...(grouped.get(note.at)??[]),note.text]);
  const rows=[...grouped].sort(([a],[b])=>a-b).map(([,texts])=>texts.join(' '));
  return rows.length>1?formatEditReport(rows.map((details,i)=>({number:i+1,details}))):rows[0]??'';
}
