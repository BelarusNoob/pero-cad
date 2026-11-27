import { z } from 'zod';
import { kitchenFastAssemblySchema, nominalKitchenPull } from './kitchen-fast-assembly.js';
import { kitchenModuleSchema, kitchenRunDefaults } from './kitchen-layout.js';
import { requiredKitchenFront } from './kitchen-front-requirement.js';
import { selectKitchenPullout } from './kitchen-cargo.js';
import { requiredDrawerCount, requiredPulloutColumnWidth, soleDrawerRow } from './kitchen-requirements.js';
import { mentionedKitchenEquipment } from './kitchen-slot.js';
import type { RenderedKitchenField } from './kitchen-render-frontage.js';
import type { SourceNote } from './reference-context.js';
import { modelError } from './spec.js';

const short = kitchenModuleSchema.shape;
const ratio = z.number().min(10).max(1000);
const section = z.object({
  id:short.id,name:short.name,kind:short.kind,doors:short.doors,drawers:short.drawers,
  shelves:short.shelves,front:short.front,glass:short.glass,
  equipment:short.equipment.unwrap().pick({kind:true,slideOut:true,faucet:true}).extend({exposed:z.literal(true).optional()}).optional(),
  relativeHeight:ratio.optional(),
}).strict();
const module = section.omit({relativeHeight:true}).extend({
  relativeWidth:ratio.optional(),
  relativeHeight:ratio.optional(),
  zones:z.array(section).min(1).max(8).optional(),
});
const side=z.enum(['back','left','right','front']);
const placement=z.discriminatedUnion('type',[
  z.object({type:z.literal('wall'),wall:side,separate:z.literal(true).optional()}).strict(),
  z.object({type:z.literal('above'),aboveRun:short.id}).strict(),
  z.object({type:z.literal('island'),parallelTo:short.id.optional()}).strict(),
]);
const observedRow=z.object({
  id:short.id,name:short.name,kind:z.enum(['lower','tall','upper','island']),placement:placement.optional(),aboveRun:short.id.optional(),
  modules:z.array(module).min(1).max(24),
  finish:z.enum(['light-enamel','oak-veneer','neutral']).optional(),
  outer:z.union([z.enum(['front','back']),z.boolean()]).optional(),
  sill:z.object({start:z.number().min(0).max(1000),width:ratio}).strict().optional(),
  glassLight:z.boolean().optional(),
}).strict();
export const kitchenPhotoObservationSchema=z.object({
  name:short.name,rows:z.array(observedRow).min(1).max(12),
  glazing:kitchenFastAssemblySchema.shape.glazing,
  glassLight:z.boolean().optional(),
}).strict();
export const kitchenPhotoDetailSchema=z.object({
  glazing:kitchenFastAssemblySchema.shape.glazing,
  island:z.object({runId:short.id,visibleSide:z.enum(['closed','doors','unclear']),
    estimatedStandardWidths:z.number().min(1).max(6).optional(),lengthImage:z.number().int().positive().optional()}).strict().optional(),
  hob:z.object({runId:short.id,image:z.number().int().positive(),position:z.number().min(0).max(1000).optional()}).strict().optional(),
  frontage:z.object({runId:short.id,image:z.number().int().positive(),
    quad:z.array(z.tuple([z.number().min(0).max(12000),z.number().min(0).max(12000)])).length(4)
      .transform(value=>value as [[number,number],[number,number],[number,number],[number,number]]).optional(),
    fields:z.array(z.object({type:z.enum(['drawer-stack','door']),drawers:z.number().int().min(1).max(12).optional(),
      relativeWidth:ratio.optional()}).strict()).min(2).max(20).optional()}).strict().optional(),
  stack:z.object({runId:short.id,image:z.number().int().positive(),upper:z.enum(['oven','microwave','compact-device'])}).strict().optional(),
  corner:z.object({lowerRunId:short.id,tallRunId:short.id,image:z.number().int().positive(),
    lowerSide:z.enum(['left','right'])}).strict().optional(),
}).strict();
const repairRow=observedRow.pick({id:true,modules:true,placement:true,finish:true,outer:true,sill:true,glassLight:true})
  .partial().required({id:true}).strict();
export const kitchenPhotoRepairSchema=z.object({rows:z.array(repairRow).min(1).max(12)}).strict();
type Observation=z.infer<typeof kitchenPhotoObservationSchema>;
type Module=Observation['rows'][number]['modules'][number];
const compactTallField=z.union([z.literal('stack'),z.literal('narrow'),z.object({doors:short.doors.unwrap()}).strict()]);
export const measuredKitchenFactsSchema=z.discriminatedUnion('status',[
  z.object({status:z.literal('seen'),tall:z.array(compactTallField).min(1).max(24),
    island:z.union([z.literal('absent'),z.literal('closed'),z.object({doors:short.doors.unwrap()}).strict()])}).strict(),
  z.object({status:z.literal('other')}).strict(),
]);
export type MeasuredKitchenFacts=z.infer<typeof measuredKitchenFactsSchema>;
export type MeasuredKitchenAnchors={corner:'left'|'right';target:number;glazing:NonNullable<Observation['glazing']>[number]['quad'];
  panes:number;upper:'microwave'|'compact-device';islandMeasured:boolean};
type PhotoDetail=z.infer<typeof kitchenPhotoDetailSchema>;
type Repair=z.infer<typeof kitchenPhotoRepairSchema>;
type ReviewIssue={runId:string;scope:'row'|'placement';instruction:string};
const fail=(message:string):never=>{throw modelError('MODEL_INVALID',message);};
const mm=(value:number)=>Math.round(value*10)/10;
const namedHighColumn=(value:string)=>/карго|выдвижн\p{L}*\s+(?:высок\p{L}*\s+)?колонн|(?:tall\s+)?pull.?out\s+column/iu.test(value);
const secondSink=/(?<![\p{L}\p{N}])(?:2|две|двух)\s+мой|втор\p{L}*\s+мойк|мойк\p{L}*\s+(?:стоит\s+|будет\s+)?на\s+остров|на\s+остров\p{L}*\s+(?:есть\s+|будет\s+)?мойк/iu;
const noSink=/без\s+мойк|мойк\p{L}*\s+не\s+нужн/iu;

export function measuredKitchenRequirementsCovered(brief:string,notes:readonly SourceNote[]) {
  const text=[brief,...notes.filter(note=>note.role==='specification').flatMap(note=>note.requirements)].join('\n');
  return !secondSink.test(text)&&!noSink.test(text)&&
    !mentionedKitchenEquipment(text).some(kind=>kind==='refrigerator'||kind==='dishwasher');
}

/** Translate only visible roles. The ordinary kitchen recipe allocates the signed interior functions. */
export function measuredKitchenObservation(facts:MeasuredKitchenFacts,anchors:MeasuredKitchenAnchors,
  brief:string,notes:readonly SourceNote[]):Observation|undefined {
  if(facts.status!=='seen'||facts.tall.filter(field=>field==='stack').length!==1||
    (facts.island!=='absent')!==anchors.islandMeasured)return;
  const cargo=requiredPulloutColumnWidth(brief,notes),narrow=facts.tall.filter(field=>field==='narrow').length;
  if(cargo!==undefined&&narrow>1)return;
  const tall:Module[]=facts.tall.map((field,i)=>{
    const id='field-'+(i+1);
    if(field==='stack')return {id,name:'Колонна с видимой парой приборов',kind:'appliance',zones:[
      {id:'oven',name:'Духовой шкаф',kind:'appliance',equipment:{kind:'oven'}},
      {id:'upper-device',name:'Компактный встроенный прибор',kind:'appliance',equipment:{kind:anchors.upper}},
    ]};
    if(field==='narrow'&&cargo!==undefined)return {id,name:'Высокая выдвижная колонна',kind:'pullout'};
    return {id,name:'Пенал с глухими фасадами',kind:'doors',front:'slab',doors:field==='narrow'?1:field.doors};
  });
  const rows:Observation['rows']=[
    {id:'lower-row',name:'Нижний ряд с мойкой',kind:'lower',placement:{type:'wall',wall:anchors.corner},modules:[
      {id:'sink',name:'Мойка по принятому виду',kind:'sink',equipment:{kind:'sink'}}]},
    {id:'tall-row',name:'Ряд пеналов',kind:'tall',placement:{type:'wall',wall:'back'},modules:tall},
    {id:'glazed-row',name:'Верхние витрины',kind:'upper',placement:{type:'above',aboveRun:'tall-row'},
      modules:Array.from({length:anchors.panes},(_,i)=>({id:'glass-'+(i+1),name:'Витринная секция',kind:'doors',front:'glass',doors:1}))},
  ];
  if(facts.island!=='absent')rows.push({id:'island-row',name:'Остров',kind:'island',placement:{type:'island',parallelTo:'lower-row'},
    ...(facts.island==='closed'&&{outer:'back' as const}),modules:[{id:'island-body',name:'Корпус острова',kind:'doors',
      doors:typeof facts.island==='object'?facts.island.doors:1}]});
  const result=kitchenPhotoObservationSchema.safeParse({name:'Кухня',rows,glazing:[{runId:'glazed-row',image:anchors.target,quad:anchors.glazing}]});
  return result.success?result.data:undefined;
}

/** A complete ruled auxiliary view can disambiguate an island from a duplicate hypothesis. */
export function reconcileDrawnKitchen(source:Observation,proof:{corner?:'left'|'right';island?:{completeTop:boolean};sink?:{centreFraction:number};
  fields?:readonly RenderedKitchenField[]},
  brief:string,notes:readonly SourceNote[],image:number) {
  let result=structuredClone(source);
  const written=[brief,...notes.filter(note=>note.role==='specification').flatMap(note=>note.requirements)].join('\n');
  const sink=(module:Module)=>module.kind==='sink'||module.equipment?.kind==='sink';
  let lower=result.rows.filter(row=>row.kind==='lower');
  const tall=result.rows.filter(row=>row.kind==='tall');
  const drawerCount=requiredDrawerCount(brief,notes);
  const lowerDrawers=proof.fields?.reduce((sum,field)=>sum+(field.type==='drawer-stack'?(field.drawers??0):0),0);
  if(!lower.length&&tall.length===1&&tall[0].placement?.type==='wall'&&proof.corner&&proof.sink&&drawerCount&&drawerCount===lowerDrawers&&
    soleDrawerRow(brief,notes)==='lower'&&proof.fields?.some(field=>field.type==='door')&&
    !secondSink.test(written)&&!noSink.test(written)){
    let id='observed-lower-row';
    for(let n=2;result.rows.some(row=>row.id===id);n++)id='observed-lower-'+n;
    const wall=tall[0].placement.wall;
    const side=proof.corner==='left'?0:1;
    const position=({back:['left','right'],front:['right','left'],left:['front','back'],right:['back','front']} as const)[wall][side];
    const missing:Observation['rows'][number]={id,name:'Нижний ряд по видимым фасадам',kind:'lower',placement:{type:'wall',wall:position},
      modules:[{id:'observed-sink',name:'Мойка по вспомогательному виду',kind:'sink',equipment:{kind:'sink'},front:'frame'}]};
    result.rows.push(missing);
    lower=[missing];
  }
  if(proof.corner&&proof.island?.completeTop&&!secondSink.test(written)&&lower.length===2){
    const duplicates=lower.filter(row=>row.modules.length===1&&!row.modules[0].zones&&sink(row.modules[0]));
    const complete=lower.filter(row=>row.modules.length>=2&&row.modules.some(sink));
    if(duplicates.length===1&&complete.length===1){
      const [repeated]=duplicates,[actual]=complete;
      if(/окн|window/iu.test(repeated.name)&&!/окн|window/iu.test(actual.name)){
        actual.name=repeated.name;
        if(repeated.placement?.type==='wall')actual.placement=repeated.placement;
      }
      result.rows=result.rows.filter(row=>row!==repeated);
      for(const row of result.rows){
        if(row.aboveRun===repeated.id)row.aboveRun=actual.id;
        if(row.placement?.type==='above'&&row.placement.aboveRun===repeated.id)row.placement.aboveRun=actual.id;
        if(row.placement?.type==='island'&&row.placement.parallelTo===repeated.id)row.placement.parallelTo=actual.id;
      }
      lower=[actual];
    }
  }
  if(proof.corner&&lower.length===1&&tall.length===1)
    result=completeObservedKitchenPlacement(result,{corner:{lowerRunId:lower[0].id,tallRunId:tall[0].id,
      lowerSide:proof.corner,image}},[image]);
  if(proof.sink&&lower.length===1&&!noSink.test(written)&&
     !lower[0].modules.some(module=>sink(module)||module.zones?.some(sink))){
    const run=result.rows.find(row=>row.id===lower[0].id)!;
    let id='observed-sink';
    for(let n=2;run.modules.some(module=>module.id===id);n++)id='observed-sink-'+n;
    run.modules.push({id,name:'Мойка по вспомогательному виду',kind:'sink',equipment:{kind:'sink'},front:'frame'});
  }
  if(proof.sink&&lower.length===1&&!/без\s+смесител|смесител\p{L}*\s+не\s+нуж/iu.test(written)){
    const actual=result.rows.find(row=>row.id===lower[0].id)!;
    const bowls=actual.modules.flatMap<z.infer<typeof section>>(module=>module.zones??[module]).filter(item=>
      item.kind==='sink'||item.equipment?.kind==='sink');
    if(bowls.length===1)bowls[0].equipment={...bowls[0].equipment,kind:'sink',faucet:'arched-dark'};
  }
  if(!proof.island?.completeTop||secondSink.test(written)||lower.length!==1||
    !lower[0].modules.some(sink))return result;
  const islands=result.rows.filter(row=>row.kind==='island');
  const physical=islands.filter(row=>row.placement?.type==='island'||!row.placement);
  if(physical.length!==1)return result;
  const [island]=physical;
  if(!/остров\p{L}*[^.;\n]{0,50}(?:перпендикуляр|под\s+углом|попер[её]к)/iu.test(written))
    island.placement={...island.placement,type:'island',parallelTo:lower[0].id};
  const ghost=islands.filter(row=>row!==island&&row.placement?.type==='wall'&&
    row.modules.every(module=>!module.zones&&(module.kind==='sink'||module.equipment?.kind==='sink')));
  result.rows=result.rows.filter(row=>!ghost.includes(row));
  for(const module of island.modules){
    if(module.zones||module.kind!=='sink'&&module.equipment?.kind!=='sink')continue;
    module.kind='doors';module.name='Опорный шкаф острова';module.doors??=1;
    delete module.equipment;
  }
  return result;
}

export function completeObservedKitchenPlacement(observation:Observation,details:PhotoDetail,permitted:readonly number[],verifiedPair=false) {
  const result=structuredClone(observation);
  if(details.corner&&permitted.includes(details.corner.image)){
    const lower=result.rows.find(row=>row.id===details.corner?.lowerRunId&&row.kind==='lower');
    const tall=result.rows.find(row=>row.id===details.corner?.tallRunId&&row.kind==='tall');
    if(lower?.placement?.type==='wall'&&tall?.placement?.type==='wall'){
      const along=(wall:string)=>wall==='left'||wall==='right';
      if(along(lower.placement.wall)===along(tall.placement.wall)){
        const wall=tall.placement.wall;
        lower.placement.wall=wall==='back'?details.corner.lowerSide:
          wall==='front'?details.corner.lowerSide==='left'?'right':'left':
          wall==='left'?(details.corner.lowerSide==='left'?'front':'back'):
          (details.corner.lowerSide==='left'?'back':'front');
      }
      delete lower.placement.separate;delete tall.placement.separate;
    }
  }
  if(details.stack&&details.stack.upper!=='oven'&&permitted.includes(details.stack.image)){
    const row=result.rows.find(item=>item.id===details.stack?.runId&&item.kind==='tall');
    const cabinets=row?.modules.flatMap(module=>(module.zones??[module]).map(zone=>({module,zone})))??[];
    const ovens=cabinets.filter(({zone})=>zone.equipment?.kind==='oven');
    const compacts=cabinets.filter(({zone})=>zone.equipment?.kind==='microwave'||zone.equipment?.kind==='compact-device');
    if(verifiedPair&&ovens.length>=1&&compacts.length>=1&&ovens.length+compacts.length>2&&
      [...ovens,...compacts].every(item=>item.module===ovens[0].module)&&ovens[0].module.zones){
      const zones=ovens[0].module.zones;
      const lower=ovens.find(item=>/нижн/iu.test(item.zone.name))??ovens.find(item=>!/верхн/iu.test(item.zone.name))??ovens[0];
      const placeholder=(name:string)=>/ниша\s*\/\s*отсек|(?:отсек|ниша)\p{L}*\s+(?:под|над)\s+техник|storage|хранен/iu.test(name);
      const ranked=[...compacts].sort((a,b)=>Number(placeholder(a.zone.name))-Number(placeholder(b.zone.name))||
        Number(Boolean(b.zone.equipment?.exposed))-Number(Boolean(a.zone.equipment?.exposed)));
      const [upper]=ranked;
      const extras=[...ovens.filter(item=>item!==lower),...ranked.slice(1)];
      if(extras.some(item=>item.zone.equipment?.exposed))return result;
      for(const {zone} of extras){
        delete zone.equipment;zone.kind='doors';zone.name=placeholder(zone.name)?zone.name:'Глухое хранение';
        zone.doors=1;zone.front='slab';
      }
      zones.splice(zones.indexOf(upper.zone),1);
      zones.splice(zones.indexOf(lower.zone)+1,0,upper.zone);
    }else if(ovens.length===2&&compacts.length===0&&ovens[0].module===ovens[1].module){
      const lower=ovens.find(item=>/нижн/iu.test(item.zone.name))??ovens[0];
      const upper=ovens.find(item=>item!==lower)!;
      upper.zone.equipment={...upper.zone.equipment!,kind:details.stack.upper};
      upper.zone.name='Ниша компактного прибора';
    }else if(ovens.length+compacts.length===2&&ovens.length>0&&
      new Set([...ovens,...compacts].map(item=>item.module.id)).size===2){
      const lower=ovens.find(item=>/нижн/iu.test(item.zone.name))??ovens[0];
      const upper=compacts[0]??ovens.find(item=>item!==lower)!;
      const zones=lower.module.zones??[{id:'oven',name:lower.zone.name,kind:'appliance' as const,
        equipment:lower.zone.equipment,relativeHeight:630}];
      const index=lower.module.zones?zones.indexOf(lower.zone):0;
      let newId='visible-compact';
      for(let n=2;zones.some(item=>item.id===newId);n++)newId='visible-compact-'+n;
      if(zones.length<8&&index>=0){
        zones.splice(index+1,0,{id:newId,name:'Ниша компактного прибора',kind:'appliance',
          equipment:{...upper.zone.equipment,kind:details.stack.upper},relativeHeight:440});
        delete lower.module.equipment;
        lower.module.kind='open';lower.module.zones=zones;
        if(upper.module.zones)upper.module.zones=upper.module.zones.filter(zone=>zone!==upper.zone);
        if(!upper.module.zones?.length){
          delete upper.module.zones;delete upper.module.equipment;
          upper.module.kind='doors';upper.module.name='Глухой пенал';upper.module.front='slab';
        }
      }
    }else if(ovens.length===1&&compacts.length===0){
      const {module,zone}=ovens[0];
      const zones=module.zones??[{id:'oven',name:module.name,kind:'appliance' as const,equipment:module.equipment,relativeHeight:630}];
      const index=module.zones?zones.indexOf(zone):0;
      let id='visible-compact';
      for(let n=2;zones.some(item=>item.id===id);n++)id='visible-compact-'+n;
      if(zones.length<8&&index>=0){
        zones.splice(index+1,0,{id,name:'Ниша компактного прибора',kind:'appliance',
          relativeHeight:440,equipment:{kind:details.stack.upper}});
        delete module.equipment;
        module.kind='open';module.zones=zones;
      }
    }
  }
  return result;
}

function object(raw:unknown):Record<string,unknown>|undefined {
  return raw!==null&&typeof raw==='object'&&!Array.isArray(raw)?raw as Record<string,unknown>:undefined;
}

/** Some tool implementations wrap a JSON array in a JSON string. Decode only known container fields. */
export function decodeKitchenObservationLists(raw:unknown):unknown {
  const record=object(raw);
  if(!record)return raw;
  const asList=(value:unknown)=>{
    if(typeof value!=='string'||value.length>200_000||!value.trimStart().startsWith('['))return value;
    try {const parsed:unknown=JSON.parse(value);return Array.isArray(parsed)?parsed:value;}
    catch {return value;}
  };
  const typed=(value:Record<string,unknown>)=>{
    if(value.kind!==undefined)return value;
    const equipment=object(value.equipment);
    const kind=equipment?.kind==='sink'?'sink':equipment?'appliance':
      value.doors!==undefined||value.front!==undefined||value.glass!==undefined?'doors':
      value.drawers!==undefined?'drawers':undefined;
    return kind?{...value,kind}:value;
  };
  const sectionStyle=(value:Record<string,unknown>)=>{
    const {finish,...core}=value;
    if(typeof finish==='string'&&!core.front){
      if(/стекл|glass/iu.test(finish)&&core.kind==='doors')core.front='glass';
      else if(/рамоч|framed/iu.test(finish))core.front='frame';
    }
    return typed(core);
  };
  const rows=asList(record.rows);
  return {...record,rows:Array.isArray(rows)?rows.map(rawRow=>{
    const row=object(rawRow);
    if(!row)return rawRow;
    const {zones:rowZones,...outer}=row;
    const modules=asList(row.modules??rowZones);
    const kept=row.modules===undefined?outer:row;
    return {...kept,modules:Array.isArray(modules)?modules.map(rawModule=>{
      const module=object(rawModule);
      if(!module)return rawModule;
      const zones=asList(module.zones);
      const duplicate=Array.isArray(module.equipment)&&Array.isArray(zones)&&
        JSON.stringify(module.equipment.map(item=>object(item)?.kind).sort())===
          JSON.stringify(zones.flatMap(value=>{
            const kind=object(object(value)?.equipment)?.kind;
            return kind?[kind]:[];
          }).sort());
      const devices=Array.isArray(module.equipment)?module.equipment.map(item=>object(item)):[];
      const verticalPair=zones===undefined&&devices.length===2&&devices.every(device=>
        device&&['oven','microwave','compact-device'].includes(String(device.kind)))&&devices.some(device=>device?.kind==='oven');
      if(verticalPair)return sectionStyle({...module,kind:'open',equipment:undefined,zones:devices.map((device,i)=>({
        id:'device-'+(i+1),name:device?.kind==='oven'?'Ниша духового шкафа':'Ниша компактного прибора',
        kind:'appliance',equipment:device,
      }))});
      return sectionStyle({...module,...(duplicate&&{equipment:undefined}),zones:Array.isArray(zones)?zones.map(rawZone=>{
        const zone=object(rawZone);
        return zone?sectionStyle(zone):rawZone;
      }):zones});
    }):modules};
  }):rows,...(Object.hasOwn(record,'glazing')&&{glazing:asList(record.glazing)})};
}

export function reviseKitchenObservation(source:Observation,repair:Repair,issues:readonly ReviewIssue[]):Observation {
  const expected=new Set(issues.map(issue=>issue.runId));
  if(repair.rows.length!==expected.size||new Set(repair.rows.map(row=>row.id)).size!==expected.size||
    repair.rows.some(row=>!expected.has(row.id)))fail('Нужно уточнить ровно перечисленные ряды кухни.');
  return {...source,rows:source.rows.map(previous=>{
    const change=repair.rows.find(row=>row.id===previous.id);
    if(!change)return previous;
    const allowed=issues.filter(issue=>issue.runId===previous.id);
    const changesPlacement=allowed.some(issue=>issue.scope==='placement');
    const changesRow=allowed.some(issue=>issue.scope==='row');
    const {id:_,placement,...body}=change;
    const defined=changesRow?Object.fromEntries(Object.entries(body).filter(([,value])=>value!==undefined)):{};
    const location=changesPlacement?placement:undefined;
    if(!location&&!Object.keys(defined).length)
      fail('Не получено уточнение указанного расхождения.');
    return {...previous,...defined,...(location&&{placement:location})};
  })};
}

function resolveSignedDrawers(source:Observation,brief:string,notes:SourceNote[]) {
  const observation=structuredClone(source),count=requiredDrawerCount(brief,notes);
  if(count===undefined||count<1)return observation;
  const cabinets=observation.rows.flatMap(row=>row.modules.flatMap<z.infer<typeof section>>(module=>module.zones??[module])
    .map(item=>({item,row:row.kind})));
  const drawerName=/выдвижн\p{L}*\s+ящик|(?<!\p{L})ящик\p{L}*|(?<!\p{L})drawers?(?!\p{L})/iu;
  const candidates=cabinets.filter(({item})=>item.kind==='drawers'||item.kind==='doors'&&
    (item.drawers!==undefined||drawerName.test(item.name)));
  const row=soleDrawerRow(brief,notes);
  const assigned=row?candidates.filter(item=>item.row===row):candidates;
  if(row==='lower'&&!assigned.length){
    const lowers=observation.rows.filter(item=>item.kind==='lower');
    const stray=observation.rows.flatMap(item=>item.kind==='lower'?[]:item.modules)
      .filter(module=>module.kind==='drawers'&&!module.equipment&&!module.zones);
    if(lowers.length===1&&stray.length&&candidates.length===stray.length&&
      stray.reduce((sum,module)=>sum+(module.drawers??3),0)===count){
      const [target]=lowers, ids=new Set(target.modules.map(module=>module.id));
      for(const slot of stray){
        let id=slot.id;
        for(let n=2;ids.has(id);n++)id=slot.id.slice(0,16)+'-'+n;
        ids.add(id);
        target.modules.unshift({...slot,id,name:'Обычные ящики нижнего ряда по ТЗ'});
        slot.kind='doors';slot.name='Глухой шкаф острова';delete slot.drawers;delete slot.front;
      }
      return observation;
    }
  }
  const observed=assigned.length?assigned:candidates;
  if(row&&assigned.length)for(const {item,row:kind} of candidates)if(kind!==row&&item.kind==='drawers'){
    item.kind='doors';delete item.drawers;delete item.front;
  }
  const qty=observed.reduce((sum,{item})=>sum+(item.drawers??(item.kind==='drawers'?3:0)),0);
  if(qty===count||!observed.length||observed.length>count||count>12*observed.length)return observation;
  // Signed total outranks approximate counts over positively identified drawer bays.
  const weights=observed.map(({item})=>item.drawers??(item.kind==='drawers'?3:1));
  const chosen=divide(count,weights,weights.map(()=>1));
  const whole=chosen.map(Math.floor);
  for(const {index} of chosen.map((part,index)=>({index,remainder:part-whole[index]}))
    .sort((a,b)=>b.remainder-a.remainder).slice(0,count-whole.reduce((sum,n)=>sum+n,0)))whole[index]++;
  if(whole.some(quantity=>quantity>12))return observation;
  for(const [i,{item}] of observed.entries()){
    item.drawers=whole[i];
    if(item.kind==='doors'&&!item.doors&&drawerName.test(item.name))item.kind='drawers';
  }
  return observation;
}

function divide(total:number,weights:number[],minima:number[]) {
  const reserve=minima.reduce((sum,value)=>sum+value,0);
  if(total<reserve)fail('Для отдельно показанных отсеков недостаточно места. Уточните общий габарит или расположение приборов.');
  const free=total-reserve,sum=weights.reduce((acc,v)=>acc+v,0);
  const sizes=minima.map((min,index)=>mm(min+free*weights[index]/sum));
  sizes[sizes.length-1]=mm(total-sizes.slice(0,-1).reduce((acc,v)=>acc+v,0));
  return sizes;
}

function widthOf(module:Module) {
  if(module.kind==='pullout')return 350;
  if(module.kind==='sink')return 640;
  if(module.kind==='open'&&!module.equipment&&!module.zones)return 450;
  return 600+Math.max(0,(module.doors??1)-1)*225;
}

function heightOf(zone:z.infer<typeof section>) {
  const kind=zone.equipment?.kind;
  if(kind==='oven'||kind==='dishwasher')return 640;
  if(kind==='refrigerator')return 1450;
  if(kind==='coffee-machine')return 460;
  if(kind==='compact-device')return 500;
  if(kind==='microwave')return 430;
  return zone.kind==='drawers'?Math.max(145,(zone.drawers??1)*125):140;
}

const nominalApplianceHeight={oven:595,microwave:380,'compact-device':455,'coffee-machine':385} as const;
function estimatedAppliance<T extends {equipment?:z.infer<typeof section>['equipment']}>(slot:T) {
  const kind=slot.equipment?.kind;
  const height=kind&&Object.hasOwn(nominalApplianceHeight,kind)?
    nominalApplianceHeight[kind as keyof typeof nominalApplianceHeight]:undefined;
  return height?{...slot,equipment:{...slot.equipment!,height,
    ...((kind==='oven'||kind==='microwave'||kind==='compact-device')&&{surround:true})}}:slot;
}

function signedArrangement(observation:Observation,facts:string,pulloutWidth:number|undefined) {
  const notes:string[]=[];
  const tallRows=observation.rows.filter(row=>row.kind==='tall');
  const namedColumn=namedHighColumn;
  const markedRows=tallRows.filter(row=>row.modules.some(module=>(module.zones??[module])
    .some(zone=>zone.kind==='pullout'||namedColumn(zone.name))));
  const crownTargets=new Set(observation.rows.filter(row=>row.kind==='upper')
    .map(row=>row.placement?.type==='above'?row.placement.aboveRun:row.aboveRun).filter(Boolean));
  const underCrown=tallRows.filter(row=>crownTargets.has(row.id));
  const tall=tallRows.length===1?tallRows[0]:markedRows.length===1?markedRows[0]:underCrown.length===1?underCrown[0]:undefined;
  if(tall&&pulloutWidth!==undefined){
    const annotated=tall.modules.flatMap(module=>(module.zones??[module]).filter(zone=>zone.kind==='pullout'||namedColumn(zone.name))
      .map(zone=>({module,zone})));
    if(annotated.length===1){
      const {module:parent,zone}=annotated[0];
      if(parent!==zone){
        const retained=parent.zones!.filter(item=>item!==zone);
        if(zone.equipment)retained.push({id:zone.id,name:zone.name+' · техника',kind:'appliance',
          equipment:zone.equipment,relativeHeight:zone.relativeHeight});
        if(namedColumn(parent.name)&&retained.length)parent.name=retained.some(item=>item.equipment?.kind==='coffee-machine')?
          'Пенал с секцией под кофемашину':'Пенал с оставшимися отделениями';
        parent.zones=retained.length>=2?retained:undefined;
        if(retained.length===1){
          const {id:_,name:__,relativeHeight:___,...remaining}=retained[0];
          Object.assign(parent,remaining);
        }
        let id='signed-column';
        for(let n=2;tall.modules.some(item=>item.id===id);n++)id='signed-column-'+n;
        tall.modules.splice(tall.modules.indexOf(parent),retained.length===0?1:0,
          {id:retained.length===0?parent.id:id,name:zone.name,kind:'pullout',shelves:zone.shelves});
      }else if(zone.equipment){
        let id='column-equipment';
        for(let n=2;tall.modules.some(item=>item.id===id);n++)id='column-equipment-'+n;
        tall.modules.splice(tall.modules.indexOf(parent)+1,0,{id,name:'Секция техники',kind:'appliance',equipment:zone.equipment});
        delete zone.equipment;
      }
      if(parent===zone){
        zone.kind='pullout';
        delete zone.doors;delete zone.drawers;delete zone.front;delete zone.glass;
      }else notes.push('Высокая выдвижная колонна выделена в самостоятельный корпус шириной '+pulloutWidth+' мм по ТЗ.');
    }
  }
  const compiled=tallRows.flatMap(row=>row.modules);
  const bySection=()=>compiled.flatMap<z.infer<typeof section>>(module=>module.zones??[module]);
  if(tall&&pulloutWidth!==undefined&&!compiled.some(item=>item.kind==='pullout'&&!item.zones&&!item.equipment)){
    const marked=compiled.filter(item=>!item.equipment&&!item.zones&&namedColumn(item.name));
    if(marked.length===1){
      const [item]=marked;
      item.kind='pullout';delete item.doors;delete item.drawers;delete item.front;delete item.glass;
    }else if(!marked.length){
      let id='signed-column';
      for(let n=2;compiled.some(item=>item.id===id);n++)id='signed-column-'+n;
      tall.modules.unshift({id,name:'Высокая выдвижная колонна',kind:'pullout'});
      notes.push('Место выдвижной колонны из ТЗ принято для эскиза; ширина '+pulloutWidth+' мм сохранена.');
    }
  }
  const requiresCoffee=/выдвижн\p{L}*\s+(?:секци|полк|лот)\p{L}*\s+(?:под|для)\s+кофемашин/iu.test(facts);
  const requiresLift=/подъ[её]мн\p{L}*\s+фасад/iu.test(facts);
  const coffee=bySection().filter(item=>item.equipment?.kind==='coffee-machine');
  const lifted=bySection().some(item=>item.front==='lift');
  if(requiresCoffee&&coffee.length===1)coffee[0].equipment!.slideOut=true;
  if(requiresLift&&!lifted&&coffee.length===1){
    const host=compiled.find(item=>item===coffee[0]||item.zones?.includes(coffee[0]));
    if(host&&(!host.zones||host.zones.length<8)){
      if(!host.zones){
        host.zones=[{id:'coffee-support',name:'Глухое отделение под кофемашиной',kind:'doors',front:'slab',doors:1,relativeHeight:650},
          {id:'coffee',name:host.name,kind:'appliance',equipment:host.equipment,relativeHeight:450}];
        delete host.equipment;
        host.kind='open';
      }
      let id='lift';
      for(let n=2;host.zones.some(item=>item.id===id);n++)id='lift-'+n;
      host.zones.push({id,name:'Подъёмный фасад',kind:'doors',front:'lift',relativeHeight:250});
      notes.push('Точное положение подъёмного фасада из ТЗ в пенальном ряду требует согласования.');
    }
  }
  if(tall&&requiresCoffee&&!coffee.length){
    const empty=compiled.filter(item=>!item.equipment&&!item.zones&&!item.drawers);
    const open=empty.filter(item=>item.kind==='open'&&!item.doors);
    const closed=empty.filter(item=>item.kind==='doors'&&item.front!=='glass');
    const item=open.length===1?open[0]:closed.find(item=>/одинарн|одностворчат|single/iu.test(item.name))??closed[0];
    if(item){
      const surface=item.kind==='doors'?'doors':'open';
      const doors=surface==='doors'?item.doors:undefined;
      item.zones=[
        {id:'storage',name:item.name,kind:surface,shelves:item.shelves,doors,relativeHeight:300},
        {id:'coffee',name:'Выдвижная ниша для кофемашины',kind:'appliance',relativeHeight:300,
          equipment:{kind:'coffee-machine',slideOut:true}},
        ...(surface==='doors'?[{id:'upper-storage',name:'Верхнее глухое отделение',kind:'doors' as const,doors,relativeHeight:220}]:
          requiresLift&&!lifted?[{id:'lift',name:'Подъёмный фасад',kind:'doors' as const,front:'lift' as const,relativeHeight:150}]:[]),
      ];
      delete item.shelves;delete item.front;delete item.doors;
      notes.push('Кофемашина с выдвижением и подъёмный фасад построены для согласования. Положение внутри пенального ряда оценочное.');
    }else{
      let id='signed-coffee';
      for(let n=2;tall.modules.some(module=>module.id===id);n++)id='signed-coffee-'+n;
      tall.modules.push({id,name:'Пенал с выдвижной кофемашиной',kind:'open',zones:[
        {id:'storage',name:'Глухое хранение',kind:'doors',doors:1,relativeHeight:690},
        {id:'coffee',name:'Выдвижная ниша для кофемашины',kind:'appliance',relativeHeight:340,
          equipment:{kind:'coffee-machine',slideOut:true}},
        {id:'upper',name:requiresLift&&!lifted?'Короткий подъёмный фасад над кофемашиной':'Верхнее хранение',kind:'doors',
          doors:1,relativeHeight:170,...(requiresLift&&!lifted&&{front:'lift' as const})},
      ]});
      notes.push('Для предусмотренной ТЗ выдвижной секции под кофемашину добавлено отдельное место. Её положение и монтажные размеры эскизные.');
    }
  }
  return notes;
}

function leaveClearPullout(row:Observation['rows'][number],widths:number[],lower:Observation['rows'][number]|undefined,
  cargo:number|undefined,facts:string) {
  if(row.kind!=='tall'||!cargo||row.placement?.type!=='wall'||lower?.placement?.type!=='wall'||
    /(?:карго|колонн)\p{L}*[^.;\n]{0,32}(?:слева|справа|в\s+углу)|(?:слева|справа|углов)\p{L}*[^.;\n]{0,20}(?:карго|колонн)/iu.test(facts))return;
  const neighbors={back:['left','right'],front:['right','left'],left:['front','back'],right:['back','front']} as const;
  const adjacent:readonly string[]=neighbors[row.placement.wall], side=adjacent.indexOf(lower.placement.wall);
  if(side<0)return;
  const candidates=row.modules.flatMap((module,index)=>module.kind==='pullout'&&!module.zones&&widths[index]===cargo?[index]:[]);
  if(candidates.length!==1)return;
  const [index]=candidates, ordered=row.modules.map((cabinet,i)=>({cabinet,width:widths[i]}));
  if(side===1)ordered.reverse();
  const from=side===0?index:ordered.length-1-index;
  const cutoff=kitchenRunDefaults.lower.depth+30;
  if(ordered.slice(0,from).reduce((sum,item)=>sum+item.width,0)>=cutoff)return;
  const [item]=ordered.splice(from,1);
  let distance=0,at=0;
  while(at<ordered.length&&distance<cutoff)distance+=ordered[at++].width;
  if(distance<cutoff)return;
  ordered.splice(at,0,item);
  if(side===1)ordered.reverse();
  ordered.forEach(({cabinet,width},i)=>{row.modules[i]=cabinet;widths[i]=width;});
  return 'Положение выдвижной колонны принято в стороне от примыкающего нижнего ряда. Крепёж и окончательный размер прохода требуют обмера.';
}

/** Convert observed topology to a documented preliminary cabinet layout. No projected pixel is a millimetre measurement. */
export function assembleKitchenObservation(source:Observation,brief:string,notes:SourceNote[]){
  const flattened=structuredClone(source);
  const facts=[brief,...notes.filter(note=>note.role==='specification').flatMap(note=>note.requirements)].join('\n');
  for(const row of flattened.rows)for(const cabinet of row.modules)if(cabinet.zones?.length===1){
    const {id:_,name:__,relativeHeight:___,...zone}=cabinet.zones[0];
    Object.assign(cabinet,zone);
    delete cabinet.zones;
  }
  for(const row of flattened.rows)for(const cabinet of row.modules)for(const item of cabinet.zones??[cabinet]){
    if(item.equipment?.kind==='refrigerator'&&notes.some(note=>note.role==='specification')&&
      !item.equipment.exposed&&!/холодильни|refrigerator|fridge/iu.test(facts)){
      item.kind='doors';item.doors??=1;
      item.name='Глухой пенал';item.front='slab';
      delete item.equipment;
    }
    if(item.equipment)delete item.equipment.exposed;
    if(item.equipment&&item.equipment.kind!=='sink'&&item.equipment.kind!=='cooktop'&&
      (item.kind!=='pullout'||item.equipment.kind==='coffee-machine')&&
      !item.drawers){
      item.kind='appliance';
      delete item.doors;delete item.shelves;delete item.front;delete item.glass;
      continue;
    }
    if(item.kind!=='appliance'&&item.kind!=='open')continue;
    if(!item.equipment&&(item.front==='lift'||item.front==='glass'||item.front==='frame'||
      /подъ[её]мн\p{L}*\s+фасад/iu.test(item.name))){
      item.kind='doors';
      item.front??='lift';
    }else if((item.front==='slab'||item.front==='lift'&&item.equipment?.kind==='coffee-machine')&&!item.doors&&!item.drawers){
      delete item.front;
    }
  }
  for(const row of flattened.rows)for(const cabinet of row.modules)if(cabinet.zones&&cabinet.front==='slab'){
    for(const zone of cabinet.zones)if(zone.kind==='doors'||zone.kind==='drawers')zone.front??='slab';
    delete cabinet.front;
  }
  for(const row of flattened.rows)for(const cabinet of row.modules)if(cabinet.zones&&cabinet.equipment){
    const {kind,slideOut}=cabinet.equipment;
    if(cabinet.zones.some(zone=>zone.equipment?.kind===kind&&
      (slideOut===undefined||slideOut===zone.equipment.slideOut)))delete cabinet.equipment;
    else if(kind==='refrigerator'&&!cabinet.equipment.exposed&&!/холодильни|refrigerator|fridge/iu.test(facts))delete cabinet.equipment;
    else delete cabinet.equipment.exposed;
  }
  for(const row of flattened.rows)for(const cabinet of row.modules)if(cabinet.zones&&cabinet.kind==='pullout')cabinet.kind='open';
  for(const row of flattened.rows)for(const cabinet of row.modules)if(cabinet.zones&&cabinet.shelves!==undefined){
    if(cabinet.shelves===0){
      for(const zone of cabinet.zones)zone.shelves??=0;
      delete cabinet.shelves;
    }else if(row.kind==='tall'&&cabinet.zones.length<8&&cabinet.zones.every(zone=>zone.kind==='appliance'&&zone.equipment)){
      let id='top-storage';
      for(let n=2;cabinet.zones.some(item=>item.id===id);n++)id='top-storage-'+n;
      cabinet.zones.push({id,name:'Верхнее отделение с полками',kind:'doors',doors:1,shelves:cabinet.shelves,relativeHeight:250});
      delete cabinet.shelves;
    }
  }
  const observation=resolveSignedDrawers(flattened,brief,notes);
  const lock=requiredPulloutColumnWidth(brief,notes), frame=requiredKitchenFront(brief,notes);
  const locateColumn=()=>lock===undefined?undefined:selectKitchenPullout(observation.rows.filter(row=>row.kind==='tall').flatMap(row=>row.modules));
  const observedColumn=locateColumn();
  if(observedColumn)observedColumn.kind='pullout';
  const lowerColumnWritten=/нижн\p{L}*[^.;\n]{0,34}(?:карго|выдвижн\p{L}*\s+колонн)|(?:карго|колонн\p{L}*)[^.;\n]{0,32}нижн/iu.test(facts);
  if(lock!==undefined&&!lowerColumnWritten)for(const row of observation.rows){
    if(row.kind!=='lower'&&row.kind!=='island')continue;
    for(const module of row.modules)if(module.kind==='pullout'&&!module.equipment&&!module.zones&&namedHighColumn(module.name)){
      module.kind='doors';module.name='Шкаф нижней зоны';module.doors=1;module.shelves=undefined;
    }
  }
  const quartz=/травертин|(?:quartz|кварц)\p{L}*\s+агломерат|\bAVANT\s+5800\b/iu.test(facts);
  const ovenAbove=/духов\p{L}*[^.\n;]{0,30}\s+над\s+(?:свч|микроволн|компактн)|(?:свч|микроволн)\p{L}*[^.\n;]{0,30}\s+под\s+духов/iu.test(facts);
  const sillWritten=/подоконник|window\s+sill/iu.test(facts);
  const light=/([2-6]\d{3})\s*(?:°?\s*[kк])(?:\s|$|[.,;])/iu.exec(facts);
  const lightingK=light?Number(light[1]):undefined;
  const signedGraphite=/стекл\p{L}*\s+(?:цвета\s+)?(?:«|")?графит/iu.test(facts);
  const stagedNotes=signedArrangement(observation,facts,lock);
  const column=locateColumn();
  if(lock!==undefined&&!column)fail('Не удалось однозначно привязать выдвижную колонну из технической карточки к пеналу.');
  const overlays=!!frame&&/накладн\p{L}*\s+ручк/iu.test(facts);
  const placed=new Map<string,{length:number;height:number}>();
  const ids=new Set(observation.rows.map(row=>row.id));
  if(ids.size!==observation.rows.length)fail('Каждый физический ряд должен быть указан один раз.');
  const single=(kind:Observation['rows'][number]['kind'])=>{
    const rows=observation.rows.filter(row=>row.kind===kind);
    return rows.length===1?rows[0]:undefined;
  };
  const lower=single('lower'), tall=single('tall'), upper=single('upper'), island=single('island');
  if(lower&&!lower.placement)lower.placement={type:'wall',wall:tall?.placement?.type==='wall'&&
    (tall.placement.wall==='left'||tall.placement.wall==='right')?'back':'left'};
  if(tall&&!tall.placement)tall.placement={type:'wall',wall:lower?.placement?.type==='wall'&&
    (lower.placement.wall==='back'||lower.placement.wall==='front')?'left':'back'};
  for(const row of observation.rows)if(row.kind==='upper'&&!row.placement&&row.aboveRun)
    row.placement={type:'above',aboveRun:row.aboveRun};
  if(upper&&!upper.placement&&(tall||lower))upper.placement={type:'above',aboveRun:(tall??lower)!.id};
  if(island&&!island.placement&&lower)island.placement={type:'island',parallelTo:lower.id};
  if(observation.rows.some(row=>!row.placement))fail('Положение одного из параллельных рядов не различимо. Укажите стену или опорный ряд.');
  const fitted=observation.rows.map(row=>{
    const base=kitchenRunDefaults[row.kind];
    const hasCrown=observation.rows.some(above=>above.placement?.type==='above'&&above.placement.aboveRun===row.id);
    const support=row.placement?.type==='above'?row.placement.aboveRun:undefined;
    const compactLight=row.kind==='upper'&&observation.rows.find(base=>base.id===support)?.kind==='tall';
    const height=row.kind==='tall'&&hasCrown?2250:compactLight?450:base.height;
    const width=row.modules.map(module=>module===column?lock!:widthOf(module));
    const options=row.modules.map((module,index)=>({module,index})).filter(({module})=>module!==column);
    if(options.length>1&&options.every(({module})=>module.relativeWidth!==undefined)){
      const sizes=divide(options.reduce((sum,{index})=>sum+width[index],0),
        options.map(({module})=>module.relativeWidth!),options.map(({module})=>module.equipment?450:240));
      options.forEach(({index},i)=>{width[index]=sizes[i];});
    }
    const cargoLocation=leaveClearPullout(row,width,lower,lock,facts);
    if(cargoLocation)stagedNotes.push(cargoLocation);
    const length=width.reduce((sum,value)=>sum+value,0);
    placed.set(row.id,{length,height});
    const finishes=row.finish==='oak-veneer'||row.kind==='tall'&&/шпон.{0,30}дуб/iu.test(facts)
      ?{frontMaterial:'front-oak-pale-19'}:
      row.finish==='light-enamel'||row.kind==='lower'&&frame?{frontMaterial:'front-enamel-ivory'}:undefined;
    const top={materialId:quartz?'worktop-quartz-travertine-light-20':'worktop-quartz-light-20'};
    const hasTop=row.kind==='lower'||row.kind==='island';
    const worktop=hasTop?top:undefined;
    const matchesSill=row.kind==='lower'&&(row.sill||sillWritten&&row.modules.some(module=>module.kind==='sink'));
    const sink=row.modules.findIndex(cabinet=>cabinet.kind==='sink');
    const sill=matchesSill?(row.sill?{start:mm(length*row.sill.start/1000),width:mm(length*row.sill.width/1000),depth:250}:
      {start:mm(width.slice(0,sink).reduce((sum,value)=>sum+value,0)),width:width[sink],depth:250}):undefined;
    const outer=row.kind==='island'&&row.outer?{side:row.outer===true?'back':row.outer,materialId:top.materialId,wrapEnds:'both' as const}:undefined;
    const modules=row.modules.map((module,index)=>{
      const {relativeWidth:_,relativeHeight:__,zones,...observed}=module;
      const shownGlass=row.kind==='upper'&&module.kind==='doors'&&(!module.front||module.front==='frame')&&
        (module.glass!==undefined||/витрин|остекл|стекл|glass/iu.test(module.name))&&/стекл|glass/iu.test(facts);
      const front=shownGlass?'glass' as const:module.front;
      const handle=overlays&&row.kind==='lower'&&!zones&&front!=='glass'&&
        (module.kind==='doors'||module.kind==='drawers'||module.kind==='sink')?
        nominalKitchenPull(width[index],module.doors):undefined;
      const adjusted=zones?(()=>{
        const bulky=zones.filter(zone=>zone.kind==='appliance'&&zone.equipment&&
          Object.hasOwn(nominalApplianceHeight,zone.equipment.kind));
        const slots=[...zones];
        const oven=slots.findIndex(zone=>zone.equipment?.kind==='oven');
        const compact=slots.findIndex(zone=>zone.equipment?.kind==='microwave'||zone.equipment?.kind==='compact-device');
        if(oven>=0&&compact>=0&&Math.abs(oven-compact)===1&&((oven>compact)!==ovenAbove))
          [slots[oven],slots[compact]]=[slots[compact],slots[oven]];
        if(row.kind==='tall'&&slots.length===bulky.length&&bulky.length>1&&slots.length<=6){
          // Keep a sensible mounting height. The full height of the bank is not the appliance height.
          const names=new Set(slots.map(zone=>zone.id));
          const next=(key:string)=>{while(names.has(key))key+='-s';return key;};
          slots.unshift({id:next('cabinet-below'),name:'Глухое отделение под техникой',kind:'doors',doors:1,relativeHeight:650});
          slots.push({id:next('cabinet-above'),name:'Глухое отделение над техникой',kind:'doors',doors:1,relativeHeight:330});
        }
        const minima=slots.map((zone,index)=>heightOf(zone)+(!index&&zone.kind==='appliance'?base.plinth:0));
        const lowerOven=slots.findIndex(zone=>zone.equipment?.kind==='oven');
        const otherAppliance=slots.findIndex(zone=>zone.equipment?.kind==='microwave'||zone.equipment?.kind==='compact-device');
        const adjacent=lowerOven>=0&&otherAppliance>=0&&Math.abs(lowerOven-otherAppliance)===1;
        const reserve=slots.some((zone,index)=>index!==lowerOven&&index!==otherAppliance&&zone.kind==='doors'&&zone.front!=='lift');
        const heights=divide(height,slots.map((zone,index)=>adjacent&&reserve&&(index===lowerOven||index===otherAppliance)?0:
          bulky.includes(zone)?25:zone.relativeHeight??150),minima);
        return slots.map(({relativeHeight:_,...zone},i)=>estimatedAppliance({...zone,height:heights[i]}));
      })():undefined;
      if(row.kind==='tall'&&!zones&&front==='lift'&&height>=1500&&!/подъ[её]мн\p{L}*[^.\n;]{0,60}на\s+всю\s+высот/iu.test(facts)){
        const liftHeight=Math.min(580,Math.max(380,Math.round(height*.24)));
        return {id:module.id,name:module.name,kind:'open' as const,width:width[index],front:undefined,zones:[
          {id:'storage-below-lift',name:'Глухое хранение под подъёмным фасадом',kind:'doors' as const,height:height-liftHeight,front:'slab' as const},
          {id:'short-lift',name:'Подъёмный фасад верхней секции',kind:'doors' as const,height:liftHeight,front:'lift' as const,doors:1},
        ]};
      }
      const led=front==='glass'&&(row.glassLight??(row===upper&&observation.glassLight))?lightingK:undefined;
      return {...estimatedAppliance(observed),width:width[index],front,
        ...(front==='glass'&&{doors:module.doors??1}),...(front==='glass'&&row.kind==='upper'&&signedGraphite&&{glass:'graphite'}),
        ...(handle&&{handle}),...(adjusted&&{zones:adjusted}),...((front==='glass'&&
        led)&&{lightingK:led})};
    });
    return {runId:row.id,modules,finishes,worktop,sill,outer};
  });
  // A wall-aligned crown follows its visible supporting bank. Other upper runs retain their own spans.
  for(const row of observation.rows){
    if(row.kind!=='upper'||row.placement?.type!=='above')continue;
    const source=placed.get(row.placement.aboveRun), target=fitted.find(run=>run.runId===row.id);
    if(!source||!target||!target.modules.every(module=>module.front==='glass'))continue;
    const sizes=divide(source.length,target.modules.map(module=>module.width), target.modules.map(()=>100));
    target.modules.forEach((module,i)=>{module.width=sizes[i];});
  }
  const plans=observation.rows.map(row=>({
    id:row.id,name:row.name,kind:row.kind,purpose:'Ряд на исходном общем виде: '+row.name,height:placed.get(row.id)!.height,
    placement:row.placement?.type==='above'?{...row.placement,align:'front' as const}:row.placement,
  }));
  const assumptions=[
    'Общие размеры рядов не подписаны. Ширина и глубина приняты для эскиза по видимым секциям и размещению оборудования.',
    'Паспорта техники, её монтажные размеры, крепёж и зазоры проверяются после обмера. До обмера используются примерные монтажные объёмы.',
    ...stagedNotes,
    ...(overlays?['Размеры накладных ручек приняты для эскиза. Артикул и межосевое расстояние уточняются.']:[]),
  ];
  return kitchenFastAssemblySchema.parse({layout:{name:observation.name,assumptions,room:{estimated:true},plans},
    runs:fitted,glazing:observation.glazing});
}
