import { z } from 'zod';
import { kitchenModuleSchema, kitchenRunHeaderSchema, kitchenRunSchema, buildKitchenLayout, type KitchenRun } from './kitchen-layout.js';
import { kitchenPhotoPlacementSchema, placeKitchenPhotoOverview } from './kitchen-placement.js';
import { applyKitchenFrontRequirement, requiredKitchenFront } from './kitchen-front-requirement.js';
import { ordinaryDrawers, requiredDrawerCount, requiredPulloutColumnWidth, signedShowcaseLighting } from './kitchen-requirements.js';
import { setKitchenIslandFace } from './kitchen-revision-fronts.js';
import { kitchenSillChangeSchema, reviseKitchenSill } from './kitchen-revision-sill.js';
import { rebuildBank } from './kitchen-revision-bank.js';
import type { SourceNote } from './reference-context.js';
import { compileScene } from './scene.js';
import { material, modelError, type WebSpec } from './spec.js';
import { measureGlassMullions } from './kitchen-glazing-optics.js';

const moduleFields = { id:true,name:true,kind:true,height:true,doors:true,drawers:true,shelves:true,
  front:true,glass:true,finishes:true,lightingK:true,equipment:true,handle:true } as const;
const simpleSection = kitchenModuleSchema.pick(moduleFields).extend({
  equipment: kitchenModuleSchema.shape.equipment.unwrap().pick({kind:true,slideOut:true,height:true,surround:true}).optional(),
});
const layoutModule = simpleSection.extend({
  width:kitchenModuleSchema.shape.width,
  depth:kitchenModuleSchema.shape.depth,
  zones:z.array(simpleSection.extend({height:kitchenModuleSchema.shape.height.unwrap()})).min(2).max(8).optional(),
});
const worktop = kitchenRunHeaderSchema.shape.worktop.unwrap().unwrap().omit({windowSill:true});
const sill = kitchenSillChangeSchema.pick({start:true,width:true,depth:true,topOffset:true}).required({start:true,width:true,depth:true});
const outer = z.object({side:z.enum(['front','back']),materialId:worktop.shape.materialId.unwrap(),
  wrapEnds:z.enum(['start','end','both']).optional()}).strict();
const run = kitchenRunHeaderSchema.omit({worktop:true}).extend({
  modules:z.array(layoutModule).min(1).max(24),worktop:worktop.nullable().optional(),
  outer:outer.optional(),sill:sill.optional(),
}).strict();

const shortPlan = kitchenPhotoPlacementSchema.shape.plans.element.omit({length:true});
const shortPlacement = kitchenPhotoPlacementSchema.extend({plans:z.array(shortPlan).min(1).max(12)});
const pixel = z.tuple([z.number().min(0).max(1000),z.number().min(0).max(1000)]);
const glazedView = z.object({runId:run.shape.runId,image:z.number().int().positive(),
  quad:z.tuple([pixel,pixel,pixel,pixel])}).strict();
export const kitchenFastAssemblySchema = z.object({
  layout:shortPlacement,
  runs:z.array(run).min(1).max(12),
  glazing:z.array(glazedView).max(6).optional(),
}).strict();
type Packet = z.infer<typeof kitchenFastAssemblySchema>;
type Treatments = Pick<Packet['runs'][number],'runId'|'outer'|'sill'>[];

const invalid = (text:string):never => { throw modelError('MODEL_INVALID',text); };
type SectionFacts = Pick<KitchenRun['modules'][number],'front'|'equipment'>;
const sections = (row:KitchenRun) => row.modules.flatMap<SectionFacts>(module=>module.zones??[module]);

export function nominalKitchenPull(width:number,leaves=1) {
  const length=Math.min(128,Math.floor(width/Math.max(1,leaves)-24));
  return kitchenModuleSchema.shape.handle.unwrap().parse({
    length,centers:Math.max(24,length-32),projection:24,barDiameter:10,postDiameter:10,materialId:'metal-stainless',
  });
}

export function extendObservedIsland(run:Packet['runs'][number],standardWidths:number) {
  const span=run.modules.reduce((sum,bay)=>sum+bay.width,0), estimated=Math.round(600*standardWidths/10)*10;
  const shortage=estimated-span;
  if(shortage<Math.max(180,span*.16))return false;
  const sections=Math.ceil(shortage/900), width=Math.round(shortage/sections*10)/10;
  if(run.modules.length+sections>24)return false;
  const ids=new Set(run.modules.map(bay=>bay.id));
  for(let index=0;index<sections;index++){
    let id='span-support-'+(index+1);
    for(let n=2;ids.has(id);n++)id='span-support-'+(index+1)+'-'+n;
    ids.add(id);
    run.modules.push({id,name:'Опорная секция столешницы острова',kind:'open',shelves:0,width});
  }
  return true;
}

export function observedCooktopBay(run:Packet['runs'][number],fraction:number) {
  const total=run.modules.reduce((sum,module)=>sum+module.width,0),target=fraction*total;
  let start=0;
  return run.modules.map(module=>{
    const end=start+module.width, distance=Math.max(0,start-target,target-end);
    start=end;
    return {module,distance};
  }).filter(({module,distance})=>['doors','open'].includes(module.kind)&&module.width>=480&&!module.zones&&
    !module.equipment&&!module.drawers&&!module.front&&!module.shelves&&distance<=total*.14)
    .sort((a,b)=>a.distance-b.distance)[0]?.module;
}

export function retainObservedCooktop(run:Packet['runs'][number],source:Packet['runs'][number]) {
  const before=source.modules.find(module=>module.equipment?.kind==='cooktop');
  if(!before||run.modules.some(module=>(module.zones??[module]).some(item=>item.equipment?.kind==='cooktop')))return;
  const total=source.modules.reduce((sum,module)=>sum+module.width,0);
  const from=source.modules.slice(0,source.modules.indexOf(before)).reduce((sum,module)=>sum+module.width,0);
  const target=observedCooktopBay(run,(from+before.width/2)/total);
  if(target){target.equipment=structuredClone(before.equipment);return;}
  // Keep the verified island supports if a visual correction discarded the only suitable cooktop bay.
  run.modules=structuredClone(source.modules);
}

type FrontageField={type:'drawer-stack'|'door';drawers?:number;relativeWidth?:number};

/** Match visible facade fields to the actual signed drawer count and existing technical bays. */
export function fitObservedLowerFrontage(run:Packet['runs'][number],fields:readonly FrontageField[],
  options:{maskedDishwasher?:boolean}={}) {
  let unconfirmedDishwasher=false;
  const source=run.modules.map(module=>{
    if(!options.maskedDishwasher||module.equipment?.kind!=='dishwasher'||module.zones)return module;
    unconfirmedDishwasher=true;
    const {equipment:_,...cabinet}=module;
    return {...cabinet,name:'Глухой фасад нижнего ряда',kind:'doors' as const,doors:1,front:'frame' as const};
  });
  if(source.some(module=>module.zones||module.kind==='appliance'||module.kind==='open'||
    module.kind!=='drawers'&&module.drawers))return false;
  const moving=source.filter(module=>module.kind==='drawers'), fixed=source.filter(module=>module.kind!=='drawers');
  const total=fields.reduce((sum,field)=>sum+(field.type==='drawer-stack'?(field.drawers??0):0),0);
  if(!moving.length||!total||total!==moving.reduce((sum,module)=>sum+(module.drawers??3),0))return false;
  const pitch=source.reduce((sum,module)=>sum+module.width,0), weights=fields.map(field=>field.relativeWidth??100);
  const widthSum=weights.reduce((sum,value)=>sum+value,0);
  const widths=weights.map(value=>Math.round(pitch*value/widthSum*10)/10);
  widths[widths.length-1]=Math.round((pitch-widths.slice(0,-1).reduce((sum,value)=>sum+value,0))*10)/10;
  if(widths.some(width=>width<190))return false;
  const ids=new Set(source.map(module=>module.id)), used=new Set<string>();
  const newId=(base:string)=>{
    let id=base.slice(0,17),n=2;
    while(ids.has(id)||used.has(id))id=base.slice(0,15)+'-'+n++;
    used.add(id);
    return id;
  };
  const result:typeof source=[];
  let drawerIndex=0,fixedIndex=0;
  for(let index=0;index<fields.length;index++){
    const item=fields[index];
    if(item.type==='drawer-stack'){
      if(!item.drawers)return false;
      const matching=moving[drawerIndex++];
      if(matching&&(matching.drawers??3)!==item.drawers&&moving.length>1)return false;
      const model=matching??moving.at(-1)!;
      const width=widths[index];
      result.push({...model,id:matching?.id??newId('visible-drawers'),width,drawers:item.drawers,doors:undefined,
        handle:model.handle&&nominalKitchenPull(width)});
      continue;
    }
    const model=fixed[fixedIndex++];
    if(!model){
      const parent=fixed.find(module=>module.finishes||module.handle);
      const width=widths[index];
      result.push({id:newId('visible-door'),name:'Шкаф нижнего ряда',kind:'doors',width,doors:1,
        front:'frame',finishes:parent?.finishes,handle:parent?.handle&&nominalKitchenPull(width)});
      continue;
    }
    let count=model.kind==='pullout'?1:model.doors??1;
    if(model.kind==='sink'&&widths[index]<465&&!item.drawers&&fields[index+1]?.type==='door')
      count=Math.max(2,count);
    if(count>1&&fields.slice(index,index+count).filter(field=>field.type==='door').length!==count)return false;
    const width=widths.slice(index,index+count).reduce((sum,value)=>sum+value,0);
    result.push({...model,width,doors:count,handle:model.handle&&nominalKitchenPull(width,count)});
    index+=count-1;
  }
  if(fixedIndex<fixed.length||drawerIndex<moving.length)return false;
  if(run.sill){
    let start=0;
    const sink=result.find(module=>{
      if(module.kind==='sink')return true;
      start+=module.width;
      return false;
    });
    if(sink){
      const common=Math.max(0,Math.min(start+sink.width,run.sill.start+run.sill.width)-Math.max(start,run.sill.start));
      if(common<Math.min(sink.width,run.sill.width)*.35)
        run.sill={...run.sill,start:Math.max(0,Math.min(pitch-run.sill.width,start+(sink.width-run.sill.width)/2))};
    }
  }
  run.modules=result;
  if(unconfirmedDishwasher){
    run.assumptions=[...new Set([...(run.assumptions??[]),
      'За непрозрачным фасадом не видно оборудования. Его назначение следует уточнить перед изготовлением.'])];
  }
  return true;
}

export async function refineKitchenGlazing(packet:Packet, targets:ReadonlyMap<number,Buffer>, signedPanes?:number) {
  const output=structuredClone(packet);
  const measured: Array<{runId:string;proportions:number[]}>= [];
  for(const view of output.glazing??[]){
    const image=targets.get(view.image);
    const row=output.runs.find(item=>item.runId===view.runId);
    const plan=output.layout.plans.find(item=>item.id===view.runId);
    if(!image||!row||plan?.kind!=='upper'||row.modules.some(module=>module.zones||module.front!=='glass')||
      output.glazing?.filter(item=>item.runId===view.runId).length!==1)continue;
    const panes=row.modules.reduce((sum,module)=>sum+(module.doors??1),0);
    let proportions=await measureGlassMullions(image,view.quad,panes);
    if(!proportions&&signedPanes===undefined&&panes!==row.modules.length&&row.modules.length>=2){
      proportions=await measureGlassMullions(image,view.quad,row.modules.length);
      if(proportions)for(const module of row.modules)module.doors=1;
    }
    if(!proportions)continue;
    const width=row.modules.reduce((sum,module)=>sum+module.width,0);
    const widths=proportions.map(ratio=>Math.round(width*ratio*10)/10);
    widths[widths.length-1]=Math.round((width-widths.slice(0,-1).reduce((sum,part)=>sum+part,0))*10)/10;
    if(widths.some(part=>part<100))continue;
    let i=0;
    row.modules=row.modules.flatMap(module=>(module.doors??1)===1?[{...module,width:widths[i++]}]:
      Array.from({length:module.doors!},(_,index)=>({...module,id:module.id.slice(0,16)+'-g'+(index+1),
        name:module.name.slice(0,150)+' · '+(index+1),doors:1,width:widths[i++]})));
    if(new Set(row.modules.map(part=>part.id)).size!==row.modules.length)return {packet,measured:[]};
    measured.push({runId:row.runId,proportions});
  }
  return {packet:output,measured};
}

export function fitFastKitchenPacket(packet:Packet, brief:string, notes:SourceNote[]) {
  const front=requiredKitchenFront(brief,notes);
  const lighting=signedShowcaseLighting(brief,notes);
  const ids=new Set(packet.layout.plans.map(plan=>plan.id));
  if(packet.runs.length!==ids.size||new Set(packet.runs.map(row=>row.runId)).size!==ids.size||
    packet.runs.some(row=>!ids.has(row.runId))||ids.size!==packet.layout.plans.length)
    invalid('У каждого объявленного ряда должен быть ровно один состав с тем же идентификатором.');
  const treatments: Treatments = [];
  const rows=packet.runs.map(({outer,sill,...short})=>{
    const plan=packet.layout.plans.find(item=>item.id===short.runId)!;
    if(outer && plan.kind!=='island')invalid('Отдельная облицовка острова должна относиться к ряду острова.');
    if(sill && plan.kind!=='lower')invalid('Подоконник нужно привязать к нижнему ряду под окном.');
    if(outer||sill)treatments.push({runId:short.runId,outer,sill});
    const modules=short.modules.map(module=>module.zones&&!module.height ?
      {...module,height:module.zones.reduce((height,zone)=>height+zone.height,0)}:module);
    const parsed=kitchenRunSchema.parse({...short,modules});
    if(plan.kind==='upper'&&lighting!==undefined)for(const module of parsed.modules)
      for(const section of module.zones??[module])if(section.front==='glass')section.lightingK=lighting;
    const fitted=applyKitchenFrontRequirement(parsed,plan,front);
    if(fitted.assumption)fitted.run.assumptions=[...new Set([...(fitted.run.assumptions??[]),fitted.assumption])];
    return fitted.run;
  });
  const byRun=new Map(rows.map(row=>[row.runId,row]));
  const overview=placeKitchenPhotoOverview({...packet.layout,plans:packet.layout.plans.map(plan=>({
    ...plan,length:byRun.get(plan.id)!.modules.reduce((sum,module)=>sum+module.width,0),
  }))});
  const flat=rows.flatMap(sections), count=requiredDrawerCount(brief,notes);
  if(count!==undefined && rows.reduce((sum,row)=>sum+ordinaryDrawers(row),0)!==count)
    invalid('В технической карточке обычных выдвижных ящиков — '+count+'. Карго, мусорный блок и лоток под технику не входят в это число.');
  const cargo=requiredPulloutColumnWidth(brief,notes);
  if(cargo!==undefined && !rows.some(row=>overview.plans.find(plan=>plan.id===row.runId)?.kind==='tall' &&
    row.modules.some(module=>module.kind==='pullout'&&Math.abs(module.width-cargo)<.05)))
    invalid('В ряду пеналов нет высокой выдвижной колонны шириной '+cargo+' мм.');
  const written=[brief,...notes.filter(note=>note.role==='specification').flatMap(note=>note.requirements)].join('\n');
  const signedGlass=/стекл|glaz|glass/iu.test(written)&&/фасад|витрин|front/iu.test(written);
  if(signedGlass&&!flat.some(section=>section.front==='glass'))
    invalid('В составе нет остеклённых створок, указанных в технической карточке.');
  const signedCoffee=/выдвижн\p{L}*\s+(?:секци|полк|лот)\p{L}*\s+(?:под|для)\s+кофемашин/iu.test(written);
  if(signedCoffee&&
    !flat.some(section=>section.equipment?.kind==='coffee-machine'&&section.equipment.slideOut))
    invalid('Кофемашина по технической карточке должна стоять на выдвижной секции.');
  const signedLift=/подъ[её]мн\p{L}*\s+фасад/iu.test(written);
  let built=finishKitchenPhotoPlan(buildKitchenLayout(overview,rows),treatments);
  if(signedCoffee&&signedLift){
    const scene=compileScene(built.spec);
    const coffee=new Set(scene.solids?.filter(part=>part.role==='appliance-envelope'&&/кофемашин|coffee/iu.test(part.name))
      .map(part=>part.moduleId).filter((value):value is string=>!!value));
    if(coffee.size!==1)invalid('В составе отсутствует указанное место подъёмного фасада.');
    const [moduleId]=coffee;
    const opening=flat.some(section=>section.front==='lift')?'door':'lift';
    const enclosed=rebuildBank(built.spec,{conceal:[{moduleId,opening}]});
    built={spec:enclosed.spec,text:built.text+'\nВыкатная полка для кофемашины закрыта фасадом в цвет пеналов.'};
  }
  const finished=compileScene(built.spec), motions=finished.motions??[];
  const slides=motions.filter(motion=>motion.kind==='drawer')
    .flatMap(motion=>motion.tracks.filter(track=>track.type==='slide'&&Math.hypot(...track.offset)>0));
  const sliding=new Set(slides.flatMap(track=>track.partIds));
  if(count!==undefined&&finished.panels.filter(part=>part.role==='drawer-front'&&sliding.has(part.id)).length!==count)
    invalid('В CAD не подтверждено выдвижение всех '+count+' обычных ящиков.');
  if(signedCoffee&&!finished.solids?.some(part=>part.role==='appliance-envelope'&&sliding.has(part.id)&&/кофе|coffee/iu.test(part.name)))
    invalid('Выдвижение ниши техники не связано с фактической секцией под кофемашину.');
  if(signedLift&&!motions.some(motion=>motion.kind==='door'&&motion.tracks.some(track=>track.type==='hinge'&&Math.abs(track.axis[1])<.001)))
    invalid('В CAD не подтверждён подъёмный фасад на горизонтальной оси.');
  if(lighting!==undefined&&signedGlass&&!finished.solids?.some(part=>part.role==='lighting'&&part.name.includes(String(lighting))))
    invalid('В CAD отсутствует предусмотренная ТЗ подсветка верхних витрин '+lighting+' К.');
  return {overview,rows,treatments,built};
}

export function finishKitchenPhotoPlan(result:{spec:WebSpec;text:string}, treatments:Treatments) {
  let spec=result.spec;
  const notes:string[]=[];
  for(const {runId,outer,sill} of treatments){
    const modules=spec.modules.filter(module=>module.kitchenRow?.id===runId);
    if(!modules.length)invalid('Отделка привязана к отсутствующему ряду '+runId+'.');
    if(outer){
      const stock=material(outer.materialId);
      spec=setKitchenIslandFace(spec,{...outer,moduleIds:modules.map(module=>module.id),
        service:outer.side==='front'?'openBack':'keep',thickness:stock.thickness});
      notes.push('Внешняя сторона острова закрыта отдельной облицовкой.');
    }
    if(sill){
      const shared=spec.sharedRuns?.find(run=>run.kind==='countertop'&&run.moduleIds.some(id=>modules.some(module=>module.id===id)));
      const module=modules.find(row=>row.countertop);
      const worktopId=shared?.id??module?.id;
      if(!worktopId)invalid('Для отдельного подоконника отсутствует столешница опорного ряда.');
      ({spec}=reviseKitchenSill(spec,{mode:'separate',...sill,worktopId}));
      notes.push('Подоконник сделан отдельной деталью.');
    }
  }
  if(treatments.length)compileScene(spec);
  return {spec,text:[result.text,...notes].join('\n')};
}
