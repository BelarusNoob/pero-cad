import { isDeepStrictEqual } from 'node:util';
import { geometryTarget, type EditObjectsPatch } from './edit-plan.js';
import { editActionText, type EditKind, type EditRequest } from './edit-request.js';
import { explicitEnvelope } from './dimensions.js';
import type { SceneEdit } from './scene-edits-schema.js';
import { modelError, type Scene, type WebSpec } from './spec.js';

type Operation = EditObjectsPatch['operations'][number];
type Address = Operation['target'];
export type ScopedEditIntent = {
  number: number;
  targets: readonly Address[];
  actions: readonly Operation['action'][];
  parameters?: readonly string[];
};
type ScopeRequest = EditRequest | ScopedEditIntent;
type Part = Scene['panels'][number] | NonNullable<Scene['solids']>[number];
type Members = { parts: Set<string>; groups: Set<string>; modules: Set<string> };
const sourceFields = { module:'modules', assembly:'assemblies', panel:'panels', solid:'solids', profile:'profiles',group:'groups' } as const;
const sourceRow = (spec:WebSpec, address:Address) => address.kind==='part'?undefined:
  spec[sourceFields[address.kind]]?.find(item=>item.id===address.id);
// An archive is JSON, so absent optional fields and in-memory undefined fields
// describe the same published object.
export const samePublishedShape = (left:unknown,right:unknown) => isDeepStrictEqual(
  JSON.parse(JSON.stringify(left??null)),JSON.parse(JSON.stringify(right??null)));
const same = samePublishedShape;
const moved = ['translate','rotate','align','moveTo','relocateMount'];
const select = ():Members => ({parts:new Set(),groups:new Set(),modules:new Set()});
const accumulate = (target:Members, source:Members) => {
  for (const field of ['parts','groups','modules'] as const)
    for (const id of source[field]) target[field].add(id);
};
const intersects = (a:Set<string>,b:Set<string>) => [...a].some(id=>b.has(id));
const error = (text:string) => modelError('MODEL_INVALID',text);

function sceneIndex(scene:Scene,spec:WebSpec) {
  const parts = new Map<string,Part>([...scene.panels,...scene.solids??[]].map(part=>[part.id,part]));
  const groups = new Map((scene.groups??[]).map(group=>[group.id,group]));
  const modules = new Map(scene.modules.map(module=>[module.id,module]));
  const motions = new Map((scene.motions??[]).map(motion=>[motion.id,motion]));
  const materials = new Map(scene.materials.map(material=>[material.id,material]));
  const children = new Map<string,string[]>();
  for (const group of groups.values()) {
    if (group.parentId) children.set(group.parentId,[...children.get(group.parentId)??[],group.id]);
  }
  function members(address:Address) {
    const result = select();
    if (address.kind==='group') {
      for (const queue=[address.id];queue.length;) {
        const id=queue.pop()!;
        if (result.groups.has(id)) continue;
        result.groups.add(id);
        queue.push(...children.get(id)??[]);
      }
    } else if (address.kind==='module'||address.kind==='assembly') {
      result.modules.add(address.id);
      for (const group of groups.values()) if (group.moduleId===address.id) result.groups.add(group.id);
    } else {
      result.parts.add(geometryTarget(spec,address).id);
    }
    for (const part of parts.values())
      if (result.modules.has(part.moduleId)||part.groupId&&result.groups.has(part.groupId)) result.parts.add(part.id);
    return result;
  }
  return {parts,groups,modules,motions,materials,members};
}

function changedIds<T>(before:Map<string,T>,after:Map<string,T>,equal:(a:T|undefined,b:T|undefined)=>boolean=same) {
  return new Set([...new Set([...before.keys(),...after.keys()])].filter(id=>!equal(before.get(id),after.get(id))));
}

function operationRecords(op:Operation, input:WebSpec): { now:Operation; was?: SceneEdit } {
  if(op.action!=='changeFeature'&&op.action!=='removeFeature') return {now:op};
  const old=typeof op.params.index==='number'?input.objectEdits?.[op.params.index]:undefined;
  if(!old)return {now:op};
  const {action,target,...params}=old;
  const update=op.action==='changeFeature'&&op.params.parameters&&typeof op.params.parameters==='object'?op.params.parameters:{};
  return {now:{...op,action,target,params:{...params,...update}},was:old};
}

function parameterKind(field:string): EditKind | undefined {
  if (['width','height','depth','uSize','vSize','thickness'].includes(field)) return 'size';
  if (['x','y','z','yaw','rotation','frame','translation'].includes(field)) return 'move';
  if (/material|finish|color|texture/iu.test(field)) return 'material';
  if (/edge|band/iu.test(field)) return 'edge';
  if (/shelv/iu.test(field)) return 'shelf';
  if (/handle|pull/iu.test(field)) return 'handle';
  if (/hole|fitting|fasten/iu.test(field)) return 'drill';
  if (/mill/iu.test(field)) return 'mill';
  if (/radius|chamfer|corner/iu.test(field)) return 'corner';
  if (field==='configuration') return 'open';
  if (field==='name') return 'name';
}

function effectKinds(op:Operation, before:Part[], after:Part[]):EditKind[] {
  switch(op.action){
    case 'setParameters': return [...new Set(Object.keys(op.params).flatMap(key=>
      parameterKind(key)??(['doors','drawers','partitions','drawerLayout','dividers'].includes(key)?['add','remove'] as const:[])))];
    case 'translate': case 'moveTo': case 'rotate': case 'align': return ['move',...(before.some(part=>part.role==='handle')?['handle' as const]:[])];
    case 'relocateMount': return ['move','drill','handle'];
    case 'setMaterial': case 'setAppearance': return ['material',...(after.some(part=>part.role==='handle')?['handle' as const]:[])];
    case 'setEdge': return ['edge'];
    case 'resizePanel': return ['size'];
    case 'treatCorners': return ['corner'];
    case 'replaceContours': return ['corner','size'];
    case 'addHole': case 'replaceHoles': return ['drill'];
    case 'addMilling': case 'replaceMilling': return ['mill','handle'];
    case 'removeSource': case 'addSource': {
      const affected=op.action==='addSource'?after:before;
      return [op.action==='addSource'?'add':'remove',
        ...(affected.some(part=>part.role==='shelf')?['shelf' as const]:[]),
        ...(affected.some(part=>part.role==='handle')?['handle' as const]:[])];
    }
    default: return [];
  }
}

function selectedFields(action:string,part:Part|undefined) {
  if (!part) return;
  const panel='edges' in part?part:undefined;
  if (action==='setMaterial'||action==='setAppearance') return part.materialId;
  if (action==='setEdge') return panel?.edges;
  if (action==='addHole'||action==='replaceHoles') return panel?.holes;
  if (action==='addMilling'||action==='replaceMilling') return panel?.milling;
  if (action==='replaceContours'||action==='treatCorners') return panel?.contours;
  if (action==='resizePanel'||moved.includes(action)) return [part.min,part.max,part.frame,panel?.bend];
  return part;
}

function explicitAddresses(text:string, before:Scene, spec:WebSpec) {
  // The reference item in “align A relative to B” is an anchor, not a second item to move.
  const subject=editActionText(text).split(/(?<!\p{L})(?:относительно|параллельно|напротив|relative to)\s+/iu)[0];
  const words=new Set((subject.match(/[A-Za-z0-9][A-Za-z0-9_.~:/-]*/gu)??[]).map(word=>word.replace(/[.:]+$/u,'')));
  const addresses:Address[]=[];
  const names=[...subject.matchAll(/«([^»]+)»|"([^"\n]+)"/gu)].map(match=>(match[1]??match[2]).toLocaleLowerCase('ru'));
  for(const [kind,field] of Object.entries(sourceFields) as [keyof typeof sourceFields,typeof sourceFields[keyof typeof sourceFields]][])
    for(const row of spec[field]??[]) if(words.has(row.id)) addresses.push({kind,id:row.id});
  for(const part of [...before.panels,...before.solids??[]])
    if(words.has(part.id)&&!addresses.some(address=>(address.kind==='panel'||address.kind==='solid'||address.kind==='profile')&&geometryTarget(spec,address).id===part.id))
      addresses.push({kind:'part',id:part.id});
  for(const item of before.groups??[]) if(words.has(item.id)&&!addresses.some(address=>address.id===item.id)) addresses.push({kind:'group',id:item.id});
  for(const name of names){
    const owners=[
      ...before.modules.map(row=>({...row,kind:'module' as const})),
      ...(before.groups??[]).map(row=>({...row,kind:'group' as const})),
      ...[...before.panels,...before.solids??[]].map(row=>({...row,kind:'part' as const})),
    ].filter(row=>row.name.toLocaleLowerCase('ru')===name);
    if(owners.length===1&&!addresses.some(address=>address.id===owners[0].id))addresses.push({kind:owners[0].kind,id:owners[0].id});
  }
  return addresses;
}

function explicitParameterMismatch(request:EditRequest, fields:Record<string,unknown>) {
  const text=editActionText(request.text);
  const dimensions=explicitEnvelope(text);
  if(!Object.keys(dimensions).length)return;
  for(const key of ['width','height','depth'] as const){
    if(!(key in fields))continue;
    if(dimensions[key]===undefined||typeof fields[key]!=='number'||Math.abs(fields[key]-dimensions[key])>.1)return key;
  }
}

const namedFinishSurfaces: [RegExp,RegExp][] = [
  [/(?:фасад|створк|дверц)[\p{L}]*/u,/^(?:front|drawer-front|fixed-fascia)$/u],
  [/(?:ручк|рукоят|ручек)[\p{L}]*/u,/handle/u],
  [/(?:полк|полок)[\p{L}]*/u,/^shelf$/u],
  [/(?:столешниц|подоконник)[\p{L}]*/u,/^(?:countertop|windowsill)$/u],
];
function validateFinish(request:ScopeRequest, operation:Operation, before:Part[], after:Part[], index:ReturnType<typeof sceneIndex>) {
  if(!['setParameters','setMaterial','setAppearance'].includes(operation.action))return;
  const source=operation.params.frontMaterial??operation.params.boardMaterial??operation.params.materialId;
  if(operation.action==='setMaterial'&&typeof source==='string'&&after.some(part=>
    part.materialId!==source&&index.materials.get(part.materialId)?.baseMaterialId!==source))
    throw error('Материал по пункту '+request.number+' перекрыт другой операцией.');
  if(operation.action==='setAppearance'&&typeof operation.params.color==='string'&&after.some(part=>
    index.materials.get(part.materialId)?.color.toLowerCase()!==String(operation.params.color).toLowerCase()))
    throw error('Цвет по пункту '+request.number+' перекрыт другой операцией.');
  if (!('text' in request)) return;
  const text=editActionText(request.text);
  const material=typeof source==='string'?index.materials.get(source):undefined;
  const explicit=[...new Set((text.match(/[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+/gu)??[]).filter(id=>index.materials.has(id)))];
  if(material&&explicit.length===1&&source!==explicit[0])throw error('Материал для пункта '+request.number+' отличается от указанного.');
  const color=/#([a-f0-9]{6})(?![a-f0-9])/iu.exec(text)?.[0].toLowerCase();
  if(color&&operation.action!=='setParameters'&&after.some(part=>index.materials.get(part.materialId)?.color.toLowerCase()!==color))
    throw error('Цвет для пункта '+request.number+' отличается от указанного.');
  if (!request.kinds.includes('material')) return;
  const surface=/(?:перекрась|покрась|материал|цвет|оттенок|декор|текстур[уаы])\s+(?:всех\s+|все\s+|только\s+|у\s+|на\s+){0,3}([^.!?;,]{1,70})/iu.exec(text)?.[1]
    ?.split(/\s+(?:из|на|в|под|как|для|у|над|при|по)\s+/iu)[0]?.toLowerCase();
  if(!surface)return;
  const roles=namedFinishSurfaces.filter(([noun])=>noun.test(surface)).map(([,roles])=>roles);
  if(!roles.length)return;
  const old=new Map(before.map(part=>[part.id,part.materialId]));
  if(after.some(part=>old.has(part.id)&&old.get(part.id)!==part.materialId&&!roles.some(role=>role.test(part.role??''))))
    throw error('Отделка по пункту '+request.number+' затрагивает другие поверхности. Выберите нужные детали.');
}

/**
 * Scope a typed transaction to this turn, compare the compiled scenes, and
 * keep only effects that survived materialization. The caller still owns
 * publication and can retry with the unchanged base after a rejected patch.
 */
export function scopeObjectEdits(input:WebSpec, before:Scene, spec:WebSpec, after:Scene, patch:EditObjectsPatch,
  requests:readonly ScopeRequest[]):EditObjectsPatch & { skipped:number } {
  const original=sceneIndex(before,input), next=sceneIndex(after,spec);
  const altered = {
    parts:changedIds(original.parts,next.parts,(left,right)=>same(left,right)&&
      (!left||!right||same(original.materials.get(left.materialId),next.materials.get(right.materialId)))),
    groups:changedIds(original.groups,next.groups), modules:changedIds(original.modules,next.modules),
  };
  const authorities=select();
  const pair = (address:Address) => {
    const members=original.members(address);
    accumulate(members,next.members(address));
    return members;
  };
  const selected = new Map(requests.map(item=>[item.number,('targets' in item?item.targets:explicitAddresses(item.text,before,input)).map(address=>({
    address,members:pair(address),
  }))]));
  const coverage = new Map<number,{ kinds:Set<EditKind>; ids:Set<string>; actions:Set<string>; parameters:Set<string> }>();
  const transforms = new Map<number,Set<string>>();
  const effective:Operation[]=[];
  let skipped=0;
  const operations=patch.operations.flatMap(operation=>{
    if(operation.action!=='setParameters'||operation.request!==undefined||requests.length<2)return [operation];
    const fields=Object.entries(operation.params);
    if(fields.length<2)return [operation];
    const groups=new Map<number|undefined,Record<string,unknown>>();
    for(const [field,value] of fields){
      const kind=parameterKind(field);
      const candidates=kind?requests.filter(item=>'kinds' in item&&item.kinds.includes(kind)):[];
      const number=candidates.length===1?candidates[0].number:undefined;
      groups.set(number,{...groups.get(number),[field]:value});
    }
    return [...groups].map(([request,params])=>({...operation,request,params}));
  });
  for(const operation of operations){
    const {now,was}=operationRecords(operation,input);
    const members=pair(now.target);
    const oldParts=[...members.parts].flatMap(id=>original.parts.get(id)??[]);
    const newParts=[...members.parts].flatMap(id=>next.parts.get(id)??[]);
    const sourceChange=now.action==='setParameters'||now.action==='addSource'||now.action==='removeSource';
    const previous=sourceChange?sourceRow(input,now.target):undefined, current=sourceChange?sourceRow(spec,now.target):undefined;
    const fields=Object.fromEntries(Object.entries(now.params).filter(([key])=>now.action!=='setParameters'||
      !same(previous?.[key as keyof typeof previous],current?.[key as keyof typeof current])));
    const kinds=effectKinds(now,oldParts,newParts);
    const matching = requests.filter(item=>{
      const addresses=selected.get(item.number)!;
      const typed='actions' in item;
      const inScope=typed?item.actions.includes(operation.action):!item.kinds.length||kinds.some(kind=>item.kinds.includes(kind));
      return inScope&&
        (!addresses.length||addresses.some(({address,members:selection})=>(address.id===now.target.id&&(!typed||address.kind===now.target.kind))||
          intersects(selection.parts,members.parts)||intersects(selection.groups,members.groups)));
    });
    const chosen=operation.request===undefined?(matching.length===1?matching[0]:undefined):
      matching.find(item=>item.number===operation.request);
    if(!chosen)throw error('Не удалось связать операцию «'+now.action+'» для «'+now.target.id+
      '» с одним пунктом текущей просьбы. Укажите номер пункта и подходящее действие.');
    const addresses=selected.get(chosen.number)!;
    if(addresses.length){
      const allowed=new Set(addresses.flatMap(({members:selection})=>[...selection.parts]));
      if([...members.parts].some(id=>!allowed.has(id)&&altered.parts.has(id)))
        throw error('Операция для «'+now.target.id+'» охватывает детали вне пункта '+chosen.number+'.');
    }
    if('kinds' in chosen&&moved.includes(now.action)){
      const prior=transforms.get(chosen.number)??new Set<string>();
      if(intersects(prior,members.parts))throw error('Преобразования в пункте '+chosen.number+' повторно затрагивают те же детали. Укажите одну общую операцию.');
      for(const id of members.parts)prior.add(id);
      transforms.set(chosen.number,prior);
    }
    if(now.action==='setParameters'&&'actions' in chosen){
      const unexpected=Object.keys(now.params).find(key=>!chosen.parameters?.includes(key));
      if(unexpected)throw error('Параметр «'+unexpected+'» выходит за пределы пункта '+chosen.number+'.');
    }
    if(now.action==='setParameters'&&'kinds' in chosen&&chosen.kinds.length){
      const unexpected=Object.keys(fields).find(key=>{
        const kind=parameterKind(key);
        return kind ? !chosen.kinds.includes(kind) : !chosen.kinds.includes('add')&&!chosen.kinds.includes('remove');
      });
      if(unexpected)throw error('Параметр «'+unexpected+'» выходит за пределы пункта '+chosen.number+'.');
      const mismatch=explicitParameterMismatch(chosen,now.params);
      if(mismatch)throw error('Размер в параметре «'+mismatch+'» не соответствует пункту '+chosen.number+'.');
    }
    if(operation.action!=='removeFeature')validateFinish(chosen,now,oldParts,newParts,next);
    accumulate(authorities,members);
    if(now.action==='relocateMount'){
      if(typeof now.params.host==='string')authorities.parts.add(now.params.host);
      for(const fastener of (now.params.fasteners??[]) as Address[]) accumulate(authorities,pair(fastener));
    }
    if(sourceChange&&now.target.kind==='module')
      for(const run of [...input.sharedRuns??[],...spec.sharedRuns??[]])
        if(run.moduleIds.includes(now.target.id))accumulate(authorities,pair({kind:'module',id:run.id}));
    const state = coverage.get(chosen.number) ?? {kinds:new Set(),ids:new Set(),actions:new Set(),parameters:new Set()};
    const physical = sourceChange ? !same(previous,current)||intersects(members.parts,altered.parts) :
      [...members.parts].some(id=>!same(selectedFields(now.action,original.parts.get(id)),selectedFields(now.action,next.parts.get(id))))||
        (now.action==='relocateMount'&&typeof now.params.host==='string'&&altered.parts.has(now.params.host));
    const fieldsChanged = now.action!=='setParameters'||Object.keys(fields).length>0;
    if(physical&&fieldsChanged){
      const applied=operation.action==='setParameters'?{...operation,params:fields}:operation;
      effective.push({...applied,request:chosen.number});
    } else skipped++;
    // An explicitly requested parameter already at its target counts as satisfied. It has no report row.
    const coherent = physical||['setParameters','moveTo','align','setMaterial','setAppearance','resizePanel','setEdge',
      'replaceHoles','replaceMilling','replaceContours'].includes(now.action)||
      'actions' in chosen&&['translate','rotate'].includes(now.action);
    if(coherent){
      for(const kind of kinds)state.kinds.add(kind);
      state.actions.add(operation.action);
      if(now.action==='setParameters')for(const field of Object.keys(now.params))state.parameters.add(field);
      for(const {address,members:entry} of addresses)
        if(address.id===now.target.id||intersects(entry.parts,members.parts))state.ids.add(address.id);
    }
    coverage.set(chosen.number,state);
    if (was?.action==='relocateMount') {
      authorities.parts.add(was.host);
      for(const fastener of was.fasteners??[])accumulate(authorities,pair(fastener));
    }
  }

  // The existing CAD ledger can align another part to the point being moved.
  // Authorize that distinct dependent transform without opening up its material or machining.
  const linked=new Set<string>();
  for(const feature of spec.objectEdits??[])if(feature.action==='align'&&'target' in feature.to&&
    intersects(pair(feature.to.target).parts,authorities.parts))
    for(const id of pair(feature.target).parts)linked.add(id);
  for(const id of altered.parts)if(!authorities.parts.has(id)){
    const a=original.parts.get(id),b=next.parts.get(id);
    if(linked.has(id)&&a&&b&&same({...a,min:b.min,max:b.max,frame:b.frame},b))continue;
    throw error('За пределами текущей правки изменилась деталь «'+(a?.name??b?.name??id)+'».');
  }
  for(const key of ['groups','modules'] as const) for(const id of altered[key])
    if(!authorities[key].has(id))throw error('За пределами текущей правки изменился узел «'+id+'».');
  for(const id of changedIds(original.motions,next.motions)){
    const parts=[...original.motions.get(id)?.tracks??[],...next.motions.get(id)?.tracks??[]].flatMap(track=>track.partIds);
    if(!parts.some(part=>authorities.parts.has(part)||linked.has(part)))
      throw error('За пределами текущей правки изменился механизм «'+id+'».');
  }
  for(const request of requests){
    const applied=coverage.get(request.number);
    const omitted=selected.get(request.number)?.filter(({address})=>!applied?.ids.has(address.id));
    // A semantic subject such as “move a shelf” is context for the movement.
    // These independently measurable changes must all be represented when actually requested in one item.
    const primary='kinds' in request?request.kinds.filter(kind=>kind==='size'||kind==='material'||kind==='edge'||kind==='corner'||kind==='drill'||kind==='mill'):[];
    const materialized=applied&&('actions' in request?request.actions.every(action=>applied.actions.has(action))&&
      (request.parameters??[]).every(field=>applied.parameters.has(field)):
      (!request.kinds.length||applied.kinds.size>0)&&
      (primary.length<2||primary.every(kind=>applied.kinds.has(kind))||!/[;,]|\sи\s/iu.test(request.text)));
    if(!materialized||omitted?.length)
      throw error('Пункт '+request.number+' не выполнен'+(omitted?.length?' для '+omitted.map(({address})=>'«'+address.id+'»').join(', '):'')+
        '. Нужна одна полная транзакция по текущей просьбе.');
  }
  return {operations:effective,skipped};
}
