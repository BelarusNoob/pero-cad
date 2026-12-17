import { z } from 'zod';
import { explicitEnvelope, statedCaseworkDepthDatum, type Envelope } from './dimensions.js';
import { compileScene } from './scene.js';
import { sceneBounds } from './scene-edits.js';
import { modelError, webSpecSchema, type WebSpec } from './spec.js';

const axes=['width','height','depth'] as const;
const captions={width:'Ширина',height:'Высота',depth:'Глубина'};
const address=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.(?:width|height|depth|x|y|z|uSize|vSize|thickness|plinth|worktopThickness|backThickness|shelfFrontInset|radius|endWidth|(?:from|to)\.[012])$/);
export const relationSchema=z.object({
  target:address,
  terms:z.array(z.object({source:address,factor:z.number().finite().default(1)}).strict()).min(1),
  offsetMm:z.number().finite().default(0),
}).strict();
export type Relation = z.infer<typeof relationSchema>;
export type Parameter = {source:'confirmed'|'calculated'|'standard'|'assumed';value:number|string|boolean;basis:string;
  drawing?:{source?:number;label:string;members?:string[]};scope?:'module'|'block'};
type Parameters = Record<string,Parameter>;
type Scalar = Parameter['value'];

export function mm(value:number) {
  return Math.sign(value)*Math.round((Math.abs(value)+Number.EPSILON*Math.abs(value))*10)/10;
}

export function userEnvelope(instruction:string) {
  const values:Envelope = {};
  for(const line of instruction.split(/\n/u)) Object.assign(values,explicitEnvelope(line));
  // В одной реплике могут быть и общий габарит комплекта, и размеры каждого изделия.
  const entire=instruction.split(/[;!?\n]|[.,](?!\d)/u)
    .filter(part=>/(?:общ\p{L}*|суммарн\p{L}*)\s+(?:габарит|размер)\p{L}*/iu.test(part));
  if(entire.length===1)Object.assign(values,explicitEnvelope(entire[0]));
  const diameter=instruction.match(/(?:[øØ⌀]|диаметр(?:ом)?\s+)\s*(\d+(?:[.,]\d+)?)\s*мм/iu);
  if(diameter && /кругл|цилиндр/iu.test(instruction) && !/сверл|ручк|отверст|труб/iu.test(instruction)) {
    values.width??=Number(diameter[1].replace(',','.'));
    values.depth??=values.width;
  }
  return values;
}

export function requestedMeasurements(instruction:string, labels:string[], known?:Parameters) {
  const stated = userEnvelope(instruction);
  const measured=explicitEnvelope(labels.join(' '));
  const missing=axes.filter(axis=>stated[axis]===undefined&&measured[axis]===undefined&&
    known?.['overall.'+axis]?.source!=='confirmed');
  return missing.map(axis=>({question:captions[axis]+' изделия',unit:'mm' as const}));
}

function invalid(detail:string):never {throw modelError('MODEL_INVALID',detail)}

// Автоматическая привязка возможна лишь при однозначном назначении размера.
function depthStatements(text:string) {
  const rear=new Set<number>(), inset=new Set<number>();
  for(const clause of text.split(/[;!\n]|[.,](?!\d)/u)){
    if(clause.includes('?')||/(?:^|\s)(?:не|без|или|либо|если|примерно|около|возможно)(?:\s|$)/iu.test(clause))continue;
    const back=clause.match(/(?:задн\p{L}*\s+стенк\p{L}*|задник\p{L}*|спинк\p{L}*)\s*(?:[—–:-]\s*)?(?:(?:из\s+)?хдф\s+(?:толщин\p{L}*\s+)?|толщин\p{L}*\s+)(\d+(?:[.,]\d+)?)\s*мм/iu);
    if(back)rear.add(mm(Number(back[1].replace(',','.'))));
    if(/(?:^|\s)пол(?:к\p{L}*|ок)\s+(?:на|во)\s+всю\s+глубину/iu.test(clause))inset.add(0);
    const setback=clause.match(/отступ\s+пол(?:к\p{L}*|ок)\s+(?:от\s+передн\p{L}*\s+(?:края|кромки|грани)\s+)?(\d+(?:[.,]\d+)?)\s*мм/iu);
    if(setback)inset.add(mm(Number(setback[1].replace(',','.'))));
  }
  if(rear.size>1||inset.size>1)invalid('Уточните противоречивые толщины задней стенки или отступы полок.');
  return {backThickness:[...rear][0],shelfFrontInset:[...inset][0]};
}

export function resolveProduct(input:{
  spec:WebSpec;rules:Relation[];instruction:string;previous?:Parameters;labels?:string[];
}){
  const spec=structuredClone(input.spec);
  const solo=spec.modules.length===1 && !spec.panels.length && !spec.assemblies?.length && !spec.solids?.length&&!spec.profiles?.length;
  const confirmed:Parameters={};
  const values=solo?depthStatements(input.instruction):undefined;
  for (const unit of spec.modules){
    for(const field of ['backThickness','shelfFrontInset'] as const){
      const key=unit.id+'.'+field, prior=input.previous?.[key];
      const value=values?.[field];
      if(value!==undefined){
        unit[field]=value;
        confirmed[key]={source:'confirmed',basis:'Сообщение пользователя',value};
      }else if(prior?.source==='confirmed'&&typeof prior.value==='number'&&(field!=='backThickness'||unit.back)){
        if(unit[field]!==undefined&&mm(unit[field])!==prior.value)
          invalid('Изменение нарушает согласованную '+(field==='backThickness'?'толщину задней стенки.':'глубину полок.'));
        unit[field]=prior.value;
        confirmed[key]=prior;
      }
    }
  }
  const nodes=[...spec.modules,...spec.panels,...spec.solids??[],...spec.profiles??[],...spec.groups??[]];
  const references = new Map<string,{read:()=>number;write:(value:number)=>void}>();
  for(const member of spec.profiles??[])for(const field of ['from','to'] as const){
    for(let i=0;i<3;i++){
      const key=member.id+'.'+field+'.'+i;
      member[field][i]=mm(member[field][i]);
      references.set(key,{read:()=>member[field][i],write:value=>{member[field][i]=value;}});
    }
  }
  for (const node of nodes) for (const [field,value] of Object.entries(node)) {
    const key=node.id+'.'+field;
    if (typeof value !== 'number'||!address.safeParse(key).success) continue;
    if (references.has(key))invalid('Повтор идентификатора размера '+key);
    const record:Record<string,unknown>=node;
    record[field]=mm(value);
    references.set(key,{read:()=>record[field] as number,write:value=>{record[field]=value;}});
  }
  const rules=new Map<string,Relation>();
  for (const rule of input.rules) {
    if (!relationSchema.safeParse(rule).success || rules.has(rule.target)) invalid('Неоднозначная зависимость '+rule.target);
    rules.set(rule.target,rule);
  }
  const visiting=new Set<string>(), resolved=new Set<string>();
  function calculate(key:string):number {
    const ref=references.get(key)??invalid('Нет параметра '+key);
    const rule=rules.get(key);
    if(!rule||resolved.has(key))return ref.read();
    if(visiting.has(key))return invalid('Циклическая зависимость '+key);
    visiting.add(key);
    const value=mm(rule.terms.reduce((sum,t)=>sum+calculate(t.source)*t.factor,rule.offsetMm));
    if(!Number.isFinite(value))invalid('Ошибка вычисления '+key);
    ref.write(value);
    resolved.add(key);visiting.delete(key);return value;
  }
  for(const key of rules.keys())calculate(key);
  for(const [key,p] of Object.entries(confirmed))if(calculate(key)!==p.value)
    invalid('Формула нарушает согласованный размер '+key+'.');
  const checked=webSpecSchema.safeParse(spec);
  if(!checked.success)invalid('Неверные размеры изделия '+checked.error.issues[0].path.join('.'));
  const scene=compileScene(checked.data);
  const panelBounds=scene.panels.length ? sceneBounds(scene.panels) : scene.bounds;
  const stated=userEnvelope(input.instruction), drawing=explicitEnvelope((input.labels??[]).join(' '));
  const parameters:Parameters={};
  function remember(key:string,value:Scalar) {
    const previous=input.previous?.[key];
    const rule=rules.get(key);
    if(rule)parameters[key]={source:'calculated',value,basis:rule.terms.map(t=>t.factor+' × '+t.source).join(' + ')+' + '+rule.offsetMm+' мм'};
    else if(previous?.value===value)parameters[key]=previous;
    else parameters[key]={source:'assumed',value,basis:'Предложено в конструкции'};
  }
  function walk(key:string,value:unknown) {
    if(typeof value==='number'||typeof value==='boolean'||typeof value==='string')remember(key,value);
    else if(value && typeof value==='object')for(const [k,v] of Object.entries(value))walk(key+'.'+k,v);
  }
  for (const node of nodes) walk(node.id,node);
  Object.assign(parameters,confirmed);
  for(const [index,axis] of axes.entries()) {
    const key='overall.'+axis;
    const previous=input.previous?.[key];
    const locked=previous?.source==='confirmed' && typeof previous.value==='number'?previous.value:undefined;
    const exact=stated[axis]??locked??drawing[axis];
    const datum=statedCaseworkDepthDatum(input.instruction) ??
      (input.previous?.['overall.depthDatum']?.value==='including-hardware'?'including-hardware':'closed-panels');
    const bounds=axis==='depth' && datum==='closed-panels' && solo?panelBounds:scene.bounds;
    if(axis==='depth')parameters['overall.depthDatum']={source:statedCaseworkDepthDatum(input.instruction)?'confirmed':
      input.previous?.['overall.depthDatum']?.source??'assumed',value:datum,basis:datum==='including-hardware'?'С фурнитурой':'По закрытым панелям'};
    const value=mm(bounds.max[index]-bounds.min[index]);
    if(exact!==undefined && mm(exact)!==value)
      invalid('Не совпадает '+captions[axis].toLowerCase()+' изделия. Требуется '+exact+' мм, получено '+value+' мм.');
    if(exact!==undefined) {
      parameters[key]={source:'confirmed',value,basis:stated[axis]!==undefined?'Сообщение пользователя':locked!==undefined?previous!.basis:'Подпись на чертеже'};
      if(solo && spec.modules[0][axis]===value)parameters[spec.modules[0].id+'.'+axis]=parameters[key];
    }else if(previous?.source==='assumed' && previous.value===value)parameters[key]=previous;
    else parameters[key]={source:'calculated',value,basis:'По габаритам сцены'};
  }
  return {spec:checked.data,parameters,rules:input.rules,scene};
}
