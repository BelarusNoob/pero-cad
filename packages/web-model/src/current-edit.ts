import { requestedCabinetEdit } from './cabinet-edit.js';
import { isRoundPull } from './cabinet-hardware.js';
import { applyCurrentDrawerPose } from './current-motion-edit.js';
import type { FixedDoorPair } from './fast-appearance-topology.js';
import { applySurfaceColor } from './surface-color-edit.js';
import { editExisting, handleAxisRequest, type EditObjectsPatch } from './edit-plan.js';
import { editActionText, editRequests, formatEditReport } from './edit-request.js';
import { samePublishedShape as same } from './edit-scope.js';
import type { WebTurnInput, WebTurnResult } from './planner.js';
import { compileScene } from './scene.js';
import { modelError, type Module, type Scene, type WebSpec } from './spec.js';

type Field = 'depth' | 'handleLength';
type Need = { requestNumber: number; field: Field };
export type PendingEdit = { request: string; missing: Need[]; values?: (Need & { valueMm: number })[]; caseworkDoorPair?: FixedDoorPair;
  caseworkHookPlane?: import('./casework-hook-plane.js').PendingHookPlane };
type Item = { number: number } & ({ kind:'depth'; valueMm?:number } |
  { kind:'handles'; color?:string; lengthMm?:number; missingLength?:true; section?:'round'|'rectangular' });
type Part = Scene['panels'][number] | NonNullable<Scene['solids']>[number];
const parts = (scene:Scene):Part[] => [...scene.panels,...scene.solids??[]];
const fold = (text:string) => text.normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё','е');
const near = (a:number,b:number) => Math.abs(a-b)<=.101;
const invalid = (message:string):never => { throw modelError('MODEL_INVALID',message); };
const measure = '(?<value>[0-9]+(?:[.,][0-9]+)?)\\s*(?<unit>мм|см|м)?';
const numeric = (groups:Record<string,string|undefined>) => Number(groups.value?.replace(',','.')) *
  (groups.unit==='м'?1000:groups.unit==='см'?10:1);
const verbs = '(?:сделай(?:те)?|измени(?:те)?|поменяй(?:те)?|задай(?:те)?|увеличь(?:те)?|уменьши(?:те)?)';
const body = '(?:тумбу?|консоль|комод|шкаф|корпус|изделие)';
const together = '(?:\\s+(?:вместе\\s+)?с\\s+фасад(?:ом|ами))?';
const absoluteDepth = new RegExp('^'+verbs+'\\s+(?:только\\s+)?(?:(?:подвесн\\p{L}*\\s+)?'+body+
  '\\s+глубиной|(?:общую\\s+|наружную\\s+|полную\\s+)?глубину(?:\\s+(?:корпуса|тумбы|консоли|шкафа|изделия))?'+together+
  ')\\s*(?:до\\s+|[=:—–]\\s*)?'+measure+together+'$', 'u');
const missingDepth = new RegExp('^(?:уменьши|увеличь|измени|поменяй|сделай)\\s+(?:только\\s+)?' +
  '(?:глубину(?:\\s+(?:корпуса|тумбы|консоли|шкафа|изделия))?'+together+'|'+body+'\\s+(?:глубже|мельче))$', 'u');
const handleLength = new RegExp('^(?:измени|поменяй|сделай|увеличь|уменьши)\\s+длину\\s+ручек\\s+(?:до\\s+|на\\s+)?'+measure+'$', 'u');
const handleShape = new RegExp('^(?:замени|поменяй|сделай)\\s+ручки\\s+(?:на\\s+)?(?<shape>круглые|прямоугольные)' +
  '(?:\\s+(?:скобы|ручки))?(?:\\s+длиной\\s+'+measure+')?$', 'u');
const colors:Record<string,string>={черный:'#000000',белый:'#ffffff'};
const shade = /^#([a-f0-9]{6})$/u;
const axisRoles = new Set(['side-l','side-r','top','bottom','back','partition','shelf','drawer']);

function readItem(number:number,text:string):Item|undefined {
  const value=fold(editActionText(text)).trim().replace(/^пожалуйста[,\s]+/u,'').replace(/[.!]+$/u,'').trim();
  const depth=absoluteDepth.exec(value)?.groups;
  if(depth)return {number,kind:'depth',valueMm:numeric(depth)};
  if(missingDepth.test(value))return {number,kind:'depth'};
  const tint=/^(?:(?:поменяй|измени|сделай)\s+цвет\s+ручек\s+(?:на\s+)?|(?:перекрась|покрась)\s+ручки\s+в\s+)(.+?)(?:\s+цвет)?$/u.exec(value)?.[1];
  if(tint && (shade.test(tint)||colors[tint]))return {number,kind:'handles',color:colors[tint]??tint};
  const length=handleLength.exec(value)?.groups;
  if(length && !/^(?:увеличь|уменьши).+\sна\s/u.test(value))return {number,kind:'handles',lengthMm:numeric(length)};
  const shape=handleShape.exec(value)?.groups;
  if(shape)return {number,kind:'handles',section:shape.shape==='круглые'?'round':'rectangular',
    ...(shape.value&&{lengthMm:numeric(shape)})};
  if(/^(?:сделай\s+ручки\s+(?:длиннее|короче)|(?:удлини|укороти)\s+ручки|(?:измени|поменяй|задай)\s+длину\s+ручек)$/u.test(value))
    return {number,kind:'handles',missingLength:true};
}

function acceptPending(text:string,pending:PendingEdit) {
  const value=fold(text).trim().replace(/[.!]+$/u,'');
  const values=[...pending.values??[]];
  for(const part of value.split(/[;\n]+|,(?=\s+\p{L})|\s+и\s+(?=глубин|длин)/u)){
    const named = /^(?:пункт\s+(\d{1,3})[.) :—]+|(\d{1,3})[.):—]\s+)(.+)$/u.exec(part.trim());
    const clause=named?.[3]??part.trim(), requestedNumber=Number(named?.[1]??named?.[2]);
    const dimension=new RegExp('^(?:(?<field>глубин[ауеой]*(?:\\s+корпуса)?|длин[ауеой]*\\s+ручек)\\s*[:=—]?\\s*)?'+measure+'$', 'u').exec(clause)?.groups;
    const action=dimension?undefined:readItem(0,clause);
    const field:Field|undefined=dimension?.field?.startsWith('глубин')?'depth':dimension?.field?'handleLength':
      action?.kind==='depth'?'depth':action?.kind==='handles'&&!action.color&&!action.section?'handleLength':undefined;
    const valueMm=dimension?numeric(dimension):action?.kind==='depth'?action.valueMm:
      action?.kind==='handles'&&!action.color&&!action.section?action.lengthMm:undefined;
    if(valueMm===undefined||!Number.isFinite(valueMm)||valueMm<=0)return;
    const matches=pending.missing.filter(item=>(!field||item.field===field)&&(!named||item.requestNumber===requestedNumber));
    if(matches.length!==1||values.some(item=>item.requestNumber===matches[0].requestNumber&&item.field===matches[0].field))return;
    values.push({...matches[0],valueMm});
  }
  return {request:pending.request,values};
}

function readCurrentParameters(text:string,continuation?:ReturnType<typeof acceptPending>) {
  const request=continuation?.request??text, values=continuation?.values??[];
  if(request.trim().endsWith('?'))return;
  const requested=editRequests(request).map(item=>readItem(item.number,item.text));
  if(requested.length&&requested.every(item=>item!==undefined))return {request,values,items:requested};
}

function samePart(before:Part,after:Part) {
  return same(before,after);
}

function onlyDepth(a:Part,b:Part,axis:0|2) {
  const canonical=(part:Part) => ({
    ...part, min:part.min.map((value,i)=>i===axis?0:value),max:part.max.map((value,i)=>i===axis?0:value),
    ...(part.frame&&{frame:{...part.frame,origin:part.frame.origin.map((value,i)=>i===axis?0:value)}}),
  });
  return same(canonical(a),canonical(b));
}

function onlyRearMountMove(a:Part,b:Part,axis:0|2,delta:number) {
  return a.role==='hardware_proxy'&&onlyDepth(a,b,axis)&&near(b.min[axis]-a.min[axis],delta)&&near(b.max[axis]-a.max[axis],delta);
}

function bodyPanels(scene:Scene, moduleId:string) {
  return scene.panels.filter(part=>part.moduleId===moduleId&&
    (['side-l','side-r','top','bottom','back','front','drawer-front'].includes(part.role)));
}

function bodyDepth(scene:Scene,module:Module) {
  const selected=bodyPanels(scene,module.id);
  if(!selected.some(part=>part.role==='front'||part.role==='drawer-front')||
      !selected.some(part=>part.role==='back'||part.role==='top'))return;
  const axis=module.yaw%180===0?2:0;
  return {axis:axis as 0|2,mm:Math.max(...selected.map(part=>part.max[axis]))-Math.min(...selected.map(part=>part.min[axis]))};
}

function verifyEdit(before:Scene,after:Scene,allowed:(a:Part,b:Part)=>boolean,keepStock=false) {
  const other = new Map(parts(after).map(part=>[part.id,part]));
  const oldMaterials=new Map(before.materials.map(item=>[item.id,item]));
  const newMaterials=new Map(after.materials.map(item=>[item.id,item]));
  for(const part of parts(before)){
    const updated=other.get(part.id);
    const sameStock=updated&&same(oldMaterials.get(part.materialId),newMaterials.get(updated.materialId));
    if(!updated||!(allowed(part,updated)&&(!keepStock||sameStock)||(samePart(part,updated)&&sameStock)))
      invalid('Правка затронула сохранённую деталь «'+part.name+'». Редакция не изменена.');
    other.delete(part.id);
  }
  if(other.size)invalid('Правка добавила деталь за пределами запроса.');
  if(!same(before.motions??[],after.motions??[])||!same(before.groups??[],after.groups??[]))
    invalid('При правке изменились связи или движения сохранённой сборки.');
  const existing=new Set(before.motionWarnings?.map(warning=>[warning.motionId,warning.partId,warning.againstId].join('\0')));
  if(after.motionWarnings?.some(warning=>!existing.has([warning.motionId,warning.partId,warning.againstId].join('\0'))))
    invalid('Правка создаёт препятствие для движения детали.');
}

function targetModule(spec:WebSpec,text:string){
  const addressed=requestedCabinetEdit(text,spec).moduleId;
  return spec.modules.find(item=>item.id===addressed);
}

function sharedTarget(spec:WebSpec,target:Module) {
  return target.kitchenRow||spec.sharedRuns?.some(run=>run.moduleIds.includes(target.id));
}

export function isExactCurrentParameterEdit(text:string,current:WebSpec,pending?:PendingEdit) {
  const edit=readCurrentParameters(text,pending&&acceptPending(text,pending));
  const target=edit&&targetModule(current,edit.request);
  return !!target&&!sharedTarget(current,target);
}

function applyDepth(spec:WebSpec, before:Scene, target:Module, desired:number) {
  const datum=bodyDepth(before,target);
  if(!datum)return invalid('Не удалось измерить корпус вместе с фасадом в сохранённой редакции.');
  if(near(desired,datum.mm))return {spec,scene:before};
  const baseline=new Map(parts(compileScene(spec)).map(part=>[part.id,part]));
  const depth=target.depth+(desired-datum.mm);
  const next=editExisting(spec,{operations:[{action:'setParameters',target:{kind:'module',id:target.id},params:{depth}}]});
  const actual=bodyDepth(next.scene,target);
  if(!actual||!near(actual.mm,desired))return invalid('Не удалось получить заданную глубину корпуса с фасадом.');
  const sign=target.yaw===180||target.yaw===270?-1:1;
  verifyEdit(before,next.scene,(a,b)=>a.moduleId===target.id&&same(a,baseline.get(a.id))&&
    (axisRoles.has(a.role??'')&&onlyDepth(a,b,datum.axis)||
     onlyRearMountMove(a,b,datum.axis,(desired-datum.mm)*sign)),true);
  return next;
}

function applyHandles(spec:WebSpec,before:Scene,target:Module,item:Extract<Item,{kind:'handles'}>) {
  const handles=(before.solids??[]).filter(part=>part.moduleId===target.id&&
    (/(?:^|-)handle(?:$|-)/u.test(part.role??'')||part.role==='hardware'&&
      /-handle$/u.test(part.groupId??'')&&/^Ручка\s*·/u.test(part.name)));
  if(!handles.length)return invalid('В сохранённой редакции нет отдельных ручек. Уточните, какой захват нужно изменить.');
  const ids=new Set(handles.map(part=>part.id));
  const ops:EditObjectsPatch['operations']=[];
  if(item.lengthMm!==undefined||item.section){
    const handle=target.frontHandle;
    if(!handle)return invalid('Размеры этих ручек не связаны с параметрами корпуса. Укажите нужную ручку или способ крепления.');
    if(handle.article&&(item.lengthMm!==undefined&&!near(item.lengthMm,handle.length)||item.section&&item.section!==handle.section))
      return invalid('Сохранённые ручки привязаны к артикулу «'+handle.article+'». Укажите другой артикул или уточните изготовляемый профиль.');
    if(item.lengthMm!==undefined&&item.lengthMm<handle.centers+handle.postDiameter)
      return invalid('Существующее межосевое расстояние '+handle.centers+' мм не помещается в заданную ручку. Уточните длину ручки или новое крепление.');
    ops.push({action:'setParameters',target:{kind:'module',id:target.id},params:{frontHandle:{...handle,
      ...(item.lengthMm!==undefined&&{length:item.lengthMm}),...(item.section&&{section:item.section})}}});
  }
  if(item.color)for(const id of ids)
    ops.push({action:'setAppearance',target:{kind:'part',id},params:{color:item.color}});
  const next=editExisting(spec,{operations:ops});
  if(item.lengthMm!==undefined||item.section){
    const bars=(next.scene.solids??[]).filter(part=>ids.has(part.id)&&part.id.endsWith('/bar'));
    const previous=handles.filter(part=>part.id.endsWith('/bar'));
    if(!previous.length||bars.length!==previous.length||bars.some(part=>part.geometry.kind==='turned'||
      item.lengthMm!==undefined&&!near(part.geometry.height,item.lengthMm)||
      item.section&&isRoundPull(part.geometry)!==(item.section==='round')))
      return invalid('Длина или сечение не подтверждаются на всех выбранных ручках.');
  }
  const materials=new Map(next.scene.materials.map(material=>[material.id,material]));
  const oldMaterials=new Map(before.materials.map(material=>[material.id,material]));
  verifyEdit(before,next.scene,(a,b)=>{
    if(!ids.has(a.id)||a.role!==b.role||a.groupId!==b.groupId||a.moduleId!==b.moduleId)return false;
    const base=oldMaterials.get(a.materialId)?.baseMaterialId??a.materialId;
    const changed=materials.get(b.materialId);
    if((changed?.baseMaterialId??b.materialId)!==base||item.color&&changed?.color.toLowerCase()!==item.color)return false;
    return item.lengthMm!==undefined||item.section ? true : samePart({...a,materialId:b.materialId},b);
  });
  return next;
}

function centerLibraryHandle(input:WebTurnInput,current:WebSpec):WebTurnResult|undefined {
  const text=fold(input.text);
  if(!handleAxisRequest(text,current)||text.trim().endsWith('?')||
    editRequests(input.text).length!==1||
    !/(?<!\p{L})(?:поставь|перенеси|выровняй|смести)(?!\p{L})/u.test(text)||
    /(?<!\p{L})(?:не\s+(?:ставь|трогай|переноси|сдвигай)|дверц\p{L}*|полк\p{L}*|цвет\p{L}*|вылет\p{L}*|длин\p{L}*|сечени\p{L}*|выдвинь|задвинь|открой|закрой)(?!\p{L})/u.test(text))return;
  const assembly=current.assemblies![0];
  try{
    const baseline=compileScene(current),before=input.previousScene??baseline;
    const next=editExisting(current,{operations:[{action:'setParameters',target:{kind:'assembly',id:assembly.id},
      params:{handlePlacement:'centered'}}]});
    const originals=new Map(parts(baseline).map(part=>[part.id,part]));
    const prefix=assembly.id+'~';
    const allowed=(a:Part,b:Part)=>{
      if(!same(a,originals.get(a.id)))return false;
      if(a.id===prefix+'fascia'&&'holes' in a&&'holes' in b)return same({...a,holes:b.holes},b);
      return a.id===prefix+'handle.foot'||[prefix+'handle',prefix+'handle_bolt_8',prefix+'handle_bolt_20'].includes(a.groupId??'');
    };
    verifyEdit(before,next.scene,allowed,true);
    if(same(before,next.scene))return {kind:'answer',execution:'local-parameters',text:'Ручка уже установлена по оси ящика.'};
    return {kind:'propose',execution:'local-parameters',spec:next.spec,
      text:formatEditReport([{number:1,details:'Ручка установлена по оси ящика вместе с крепежом и отверстиями.'}])};
  }catch(error){
    return {kind:'clarify',execution:'local-parameters',text:error instanceof Error&&'code' in error&&error.code==='MODEL_INVALID' ? error.message :
      'Не удалось совместить ручку с сохранённой присадкой.'};
  }
}

/** A recognized edit is atomic and is compared against the previously published geometry. */
export function applyCurrentEdit(input:WebTurnInput):WebTurnResult|undefined {
  const recolored=applySurfaceColor(input);
  if(recolored)return recolored;
  if(!input.current||input.dimensionReview||input.referenceSpec)return;
  const continuation=input.pendingEdit&&acceptPending(input.text,input.pendingEdit);
  if(input.images.some(image=>image.source!=='project')&&!continuation){
    if(input.pendingEdit&&(!input.text.trim()||/оцен\p{L}*\s+по\s+фото/iu.test(input.text)))
      return askForEditDimension(input.pendingEdit);
    return;
  }
  const pose=applyCurrentDrawerPose(input);
  if(pose)return pose;
  const centered=!input.pendingEdit&&centerLibraryHandle(input,input.current);
  if(centered)return centered;
  if(input.pendingEdit&&!continuation&&/^(?:пункт\s+|глубин[ауеой]*(?!\p{L})|длин[ауеой]*\s+ручек(?!\p{L})|[0-9]+(?:[.,][0-9]+)?\s*(?:мм|см|м)?[.!]*$)/iu.test(input.text.trim()))
    return askForEditDimension(input.pendingEdit);
  const parameters=readCurrentParameters(input.text,continuation);
  if(!parameters)return;
  const {request,values,items}=parameters;
  const pending:PendingEdit={request,missing:[],...(values.length&&{values})};
  for(const item of items){
    if(item.kind==='depth'){
      item.valueMm=values.find(value=>value.requestNumber===item.number&&value.field==='depth')?.valueMm??item.valueMm;
      if(item.valueMm===undefined)pending.missing.push({requestNumber:item.number,field:'depth'});
    }else {
      item.lengthMm=values.find(value=>value.requestNumber===item.number&&value.field==='handleLength')?.valueMm??item.lengthMm;
      if(item.missingLength&&item.lengthMm===undefined)pending.missing.push({requestNumber:item.number,field:'handleLength'});
    }
  }
  if(pending.missing.length)return askForEditDimension(pending);
  const current=input.current, target=targetModule(current,request);
  if(!target)return {kind:'clarify',execution:'local-parameters',text:'Укажите название корпуса, к которому относится правка.'};
  if(sharedTarget(current,target))return;
  const depths=new Set(items.flatMap(item=>item.kind==='depth'?[item.valueMm]:[]));
  const handles=items.filter((item):item is Extract<Item,{kind:'handles'}>=>item.kind==='handles');
  if(depths.size>1||(['color','lengthMm','section'] as const).some(key=>
    new Set(handles.map(handle=>handle[key]).filter(value=>value!==undefined)).size>1))
    return {kind:'clarify',execution:'local-parameters',text:'В запросе указаны разные значения для одной детали. Какое применить?'};
  let spec=current, scene=input.previousScene??compileScene(current);
  const completed:{number:number;details:string}[]=[];
  let applying:Item|undefined;
  try {
    for(const item of items){
      applying=item;
      const module=spec.modules.find(row=>row.id===target.id)!;
      const result=item.kind==='depth'?applyDepth(spec,scene,module,item.valueMm!):applyHandles(spec,scene,module,item);
      if(!same(scene,result.scene)){
        const details=item.kind==='depth'?'Глубина корпуса с фасадом — '+item.valueMm+' мм.':[
          item.color&&'Цвет ручек — '+(Object.entries(colors).find(([,hex])=>hex===item.color)?.[0]?.replace('черный','чёрный')??item.color)+'.',
          item.lengthMm!==undefined&&'Длина ручек — '+item.lengthMm+' мм.',
          item.section&&(item.section==='round'?'Ручки круглого сечения.':'Ручки прямоугольного сечения.'),
        ].filter(Boolean).join(' ');
        completed.push({number:item.number,details});
      }
      spec=result.spec;scene=result.scene;
    }
  }catch(error){
    const text=error instanceof Error&&'code' in error&&error.code==='MODEL_INVALID' ? error.message :
      'Правка не поместилась в сохранённую конструкцию. Уточните размер или крепление выбранной детали.';
    if(applying&&/межосев|габариты ручки|требуемая глубина|габариты ящика|для направляющих|получить заданную глубину/iu.test(text)){
      const field=applying.kind==='depth'?'depth':'handleLength';
      const missing={requestNumber:applying.number,field} as const;
      const accepted=values.filter(item=>item.requestNumber!==missing.requestNumber||item.field!==missing.field);
      return askForEditDimension({request,missing:[missing],...(accepted.length&&{values:accepted})},text);
    }
    return {kind:'clarify',execution:'local-parameters',text};
  }
  const source=input.caseworkSource&&structuredClone(input.caseworkSource);
  const saved=source?.layout.blocks.find(block=>block.id===target.id);
  if(source&&saved){
    const next=spec.modules.find(module=>module.id===target.id)!;
    if(target.depth!==next.depth){
      saved.dimensions={...saved.dimensions,depthMm:next.depth};
      source.requestText='Ширина корпуса '+next.width+' мм, высота корпуса '+next.height+' мм, глубина корпуса '+next.depth+' мм.';
    }
  }
  return completed.length?{kind:'propose',execution:'local-parameters',spec,text:formatEditReport(completed),
    ...(source&&{caseworkSource:source,preservedEnvelope:target.depth===spec.modules.find(module=>module.id===target.id)?.depth})}:
    {kind:'answer',execution:'local-parameters',text:'В текущей редакции уже установлены указанные параметры.'};
}

function askForEditDimension(pending:PendingEdit,problem?:string):WebTurnResult {
  const fields=[...new Set(pending.missing.map(item=>item.field))];
  const text=fields.map(field=>field==='depth'?'глубину корпуса с фасадом':'длину ручек');
  return {kind:'clarify',execution:'local-parameters',pendingEdit:pending,
    dimensionPrompt:{missing:fields,canEstimate:false},
    text:[problem,'Укажите '+text.join(' и ')+' в миллиметрах.'].filter(Boolean).join(' ')};
}
