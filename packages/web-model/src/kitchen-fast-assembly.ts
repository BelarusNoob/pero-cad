import { z } from 'zod';
import { rotateY, yawMatrix } from '@bazis/geometry';
import { kitchenModuleSchema, kitchenRunHeaderSchema, kitchenRunSchema, buildKitchenLayout, type KitchenRun } from './kitchen-layout.js';
import { kitchenPhotoPlacementSchema, placeKitchenPhotoOverview } from './kitchen-placement.js';
import { applyKitchenFrontRequirement, requiredKitchenFront, signedLowerKitchenEnamel } from './kitchen-front-requirement.js';
import { signedTallKitchenFrontStock, verifyTallKitchenFrontStock } from './kitchen-tall-front-stock.js';
import { selectKitchenPullout, verifyKitchenCargo } from './kitchen-cargo.js';
import { hasSpecifiedLowerShelves, ordinaryDrawers, requiredDrawerCount, requiredPulloutColumnWidth, signedKitchenContents, signedShowcaseLighting } from './kitchen-requirements.js';
import { installKitchenContents, kitchenWastePlacements } from './kitchen-contents.js';
import { resolveKitchenCornerMotions } from './kitchen-corner-motions.js';
import { fitKitchenStackElevation, kitchenApplianceStackPlacements, placeKitchenCornerNiche, type KitchenStackPosition } from './kitchen-appliance-position.js';
import { installKitchenIslandScreen } from './kitchen-island-screen.js';
import { setKitchenIslandFace } from './kitchen-revision-fronts.js';
import { kitchenSillChangeSchema, reviseKitchenSill } from './kitchen-revision-sill.js';
import { rebuildBank } from './kitchen-revision-bank.js';
import type { SourceNote } from './reference-context.js';
import { compileScene } from './scene.js';
import { material, modelError, type Vec3, type WebSpec } from './spec.js';
import { measureGlassMullionProfile, measureGlassMullions, specifiedGlazingFrame, type GlassFrontEdges, type GlassQuad } from './kitchen-glazing-optics.js';

const moduleFields = { id:true,name:true,kind:true,height:true,doors:true,drawers:true,shelves:true,
  front:true,glass:true,glazingFrame:true,finishes:true,lightingK:true,equipment:true,handle:true } as const;
const simpleSection = kitchenModuleSchema.pick(moduleFields).extend({
  equipment: kitchenModuleSchema.shape.equipment.unwrap().pick({kind:true,slideOut:true,width:true,height:true,surround:true,faucet:true}).optional(),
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
const screen=z.object({aspect:z.number().min(1.18).max(2.8),heightInGlazing:z.number().min(.4).max(1.6),
  fromTall:z.number().min(.2).max(.8),widthInWorktop:z.number().min(.2).max(.72),heightInIsland:z.number().min(.17).max(.55).optional()}).strict();
const run = kitchenRunHeaderSchema.omit({worktop:true}).extend({
  modules:z.array(layoutModule).min(1).max(24),worktop:worktop.nullable().optional(),
  outer:outer.optional(),sill:sill.optional(),screen:screen.optional(),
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
type Treatments = Pick<Packet['runs'][number],'runId'|'outer'|'sill'|'screen'>[];

const invalid = (text:string):never => { throw modelError('MODEL_INVALID',text); };
type SectionFacts = Pick<KitchenRun['modules'][number],'front'|'equipment'>;
const sections = (row:KitchenRun) => row.modules.flatMap<SectionFacts>(module=>module.zones??[module]);

function orientIslandService(overview:ReturnType<typeof placeKitchenPhotoOverview>,packet:Packet,treatments:Treatments) {
  for(const {runId,outer} of treatments){
    if(outer?.side!=='back')continue;
    const reference=packet.layout.plans.find(row=>row.id===runId)?.placement;
    if(reference?.type!=='island'||!reference.parallelTo)continue;
    const island=overview.plans.find(plan=>plan.id===runId),lower=overview.plans.find(plan=>plan.id===reference.parallelTo&&plan.kind==='lower');
    if(!island||!lower||island.length===undefined||island.depth===undefined||lower.length===undefined||lower.depth===undefined||
      (island.yaw-lower.yaw)%180!==0)continue;
    const midpoint=(plan:typeof island)=>rotateY([plan.length!/2,0,plan.depth!/2],yawMatrix(plan.yaw))
      .map((value,i)=>value+plan.origin[i]);
    const [ix,,iz]=midpoint(island),[lx,,lz]=midpoint(lower);
    const [nx,,nz]=rotateY([0,0,-1],yawMatrix(island.yaw));
    if((lx-ix)*nx+(lz-iz)*nz>=0)continue;
    const opposite=rotateY([island.length,0,island.depth],yawMatrix(island.yaw));
    island.origin=island.origin.map((value,i)=>value+opposite[i]) as Vec3;
    island.yaw=((island.yaw+180)%360) as typeof island.yaw;
  }
}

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
    !module.equipment&&!module.drawers&&module.front!=='glass'&&module.front!=='lift'&&distance<=total*.14)
    .sort((a,b)=>a.distance-b.distance)[0]?.module;
}

/** Scale the measured top to an explicitly provisional four-zone appliance width. */
export function fitDrawnIsland(run:Packet['runs'][number],reading:{lengthInCooktops:number;cooktopFraction:number},reverse=false) {
  const cooktopNominalWidth=560;
  const standardWidths=reading.lengthInCooktops*cooktopNominalWidth/600;
  const extended=extendObservedIsland(run,standardWidths);
  const existing=run.modules.filter(module=>module.equipment?.kind==='cooktop');
  if(existing.length>1)return {extended,resized:extended,standardWidths,cooktop:false};
  const position=reverse?1-reading.cooktopFraction:reading.cooktopFraction;
  const bay=existing[0]??observedCooktopBay(run,position);
  if(!bay)return {extended,resized:extended,standardWidths,cooktop:false};
  const target=Math.round(600*standardWidths/10)*10;
  const present=run.modules.reduce((sum,module)=>sum+module.width,0);
  const minima=run.modules.map(module=>module===bay?Math.min(module.width,cooktopNominalWidth+32):
    module.zones||module.equipment||module.kind==='pullout'?module.width:
      Math.min(module.width,Math.max(220,(module.doors??1)*190,module.kind==='drawers'?320:0)));
  const reserved=minima.reduce((sum,value)=>sum+value,0);
  const contracted=present>target+55&&target>=reserved;
  if(contracted){
    const weights=run.modules.map((module,i)=>module.width-minima[i]);
    const total=present-reserved,extra=target-reserved;
    const widths=weights.map((weight,index)=>Math.round((minima[index]+extra*weight/total)*10)/10);
    const last=weights.reduce((index,weight,i)=>weight>0?i:index,0);
    widths[last]=Math.round((widths[last]+target-widths.reduce((sum,width)=>sum+width,0))*10)/10;
    run.modules.forEach((module,i)=>{module.width=widths[i];});
  }
  if(!bay.equipment)bay.equipment={kind:'cooktop'};
  if(bay.width>=cooktopNominalWidth+32)bay.equipment.width??=cooktopNominalWidth;
  return {extended,resized:extended||contracted,standardWidths,cooktop:true};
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
  options:{maskedDishwasher?:boolean;measured?:boolean}={}) {
  let unconfirmedDishwasher=false;
  const totalSpan=run.modules.reduce((sum,module)=>sum+module.width,0);
  const modules=options.measured?run.modules.flatMap(module=>{
    if(!module.zones)return [module];
    // The raster supplies the exterior. Recover technical donors from a hypothesis that grouped several visible fields in one bay.
    const distinct=module.zones.filter(section=>section.kind!=='open'||section.equipment);
    return distinct.map((section,i)=>({...section,id:(module.id.slice(0,14)+'-p'+(i+1)),width:module.width,
      height:undefined,depth:module.depth,finishes:{...module.finishes,...section.finishes}}));
  }):run.modules;
  const source=modules.map(module=>{
    if(options.maskedDishwasher&&module.equipment?.kind==='dishwasher'&&!module.zones){
      unconfirmedDishwasher=true;
      const {equipment:_,...cabinet}=module;
      return {...cabinet,name:'Глухой фасад нижнего ряда',kind:'doors' as const,doors:1,front:'frame' as const};
    }
    return options.measured&&module.kind==='open'&&!module.equipment&&!module.zones?
      {...module,kind:'doors' as const,doors:1,front:'frame' as const}:module;
  });
  if(source.some(module=>module.zones||module.kind==='appliance'||module.kind==='open'||
    module.kind!=='drawers'&&module.drawers))return false;
  const moving=source.filter(module=>module.kind==='drawers');
  const fixed=source.filter(module=>module.kind!=='drawers');
  if(options.measured)fixed.sort((a,b)=>Number(b.kind==='sink'||b.kind==='pullout')-Number(a.kind==='sink'||a.kind==='pullout'));
  const total=fields.reduce((sum,field)=>sum+(field.type==='drawer-stack'?(field.drawers??0):0),0);
  if(!total||!options.measured&&total!==moving.reduce((sum,module)=>sum+(module.drawers??3),0))return false;
  const weights=fields.map(field=>field.relativeWidth??100);
  const widthSum=weights.reduce((sum,value)=>sum+value,0);
  const physicalMinimum=options.measured?Math.max(...fields.map((field,index)=>
    (field.type==='drawer-stack'?320:260)*widthSum/weights[index])):0;
  const pitch=Math.max(totalSpan,Math.ceil(physicalMinimum/10)*10);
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
      if(matching&&(matching.drawers??3)!==item.drawers&&moving.length>1&&!options.measured)return false;
      const model=matching??moving.at(-1)??{name:'Выдвижные ящики',kind:'drawers' as const,front:'frame' as const};
      const width=widths[index];
      result.push({...model,id:matching?.id??newId('visible-drawers'),width,drawers:item.drawers,doors:undefined,
        handle:'handle' in model&&model.handle?nominalKitchenPull(width):undefined});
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
    let count=options.measured||model.kind==='pullout'?1:model.doors??1;
    if(model.kind==='sink'&&widths[index]<465&&!item.drawers&&fields[index+1]?.type==='door')
      count=Math.max(2,count);
    if(count>1&&fields.slice(index,index+count).filter(field=>field.type==='door').length!==count)return false;
    const width=widths.slice(index,index+count).reduce((sum,value)=>sum+value,0);
    result.push({...model,width,doors:count,handle:model.handle&&nominalKitchenPull(width,count)});
    index+=count-1;
  }
  if(fixed.slice(fixedIndex).some(module=>!options.measured||module.equipment||module.zones||module.kind==='pullout')||
    !options.measured&&drawerIndex<moving.length)return false;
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

type GlazingFrame=NonNullable<Packet['runs'][number]['modules'][number]['glazingFrame']>;
const tenth=(mm:number)=>Math.round(mm*10)/10;

function registeredGlazing(edges:GlassFrontEdges,width:number) {
  const stops=[0,...edges.mullions.map(([left,right])=>(left+right)/2),1].map(fraction=>tenth(width*fraction));
  const widths=stops.slice(1).map((end,i)=>tenth(end-stops[i]));
  const frames=widths.map((_,i):GlazingFrame=>{
    const a=i?edges.mullions[i-1][1]:edges.left,b=i<edges.mullions.length?edges.mullions[i][0]:edges.right;
    return {source:'photo',...(a!==undefined&&{left:tenth(a*width-stops[i]-2)}),
      ...(b!==undefined&&{right:tenth(stops[i+1]-2-b*width)})};
  });
  if(frames.some(({left,right},i)=>(left!==undefined&&left<4)||(right!==undefined&&right<4)||
    (left??28)+(right??28)+4>=widths[i]))return;
  const openings=widths.map((bay,i)=>bay-(frames[i].left??28)-(frames[i].right??28)-4);
  const total=openings.reduce((sum,value)=>sum+value,0);
  return {widths,frames,proportions:openings.map(value=>value/total)};
}

export async function refineKitchenGlazing(packet:Packet, targets:ReadonlyMap<number,Buffer>, signedPanes?:number,
  provenCounts?:ReadonlyMap<string,number>,alternateQuads?:ReadonlyMap<string,{image:number;quad:GlassQuad}>,profileLocked=false) {
  const output=structuredClone(packet);
  const measured: Array<{runId:string;proportions:number[]}>= [];
  for(const view of output.glazing??[]){
    const image=targets.get(view.image);
    const row=output.runs.find(item=>item.runId===view.runId);
    const plan=output.layout.plans.find(item=>item.id===view.runId);
    if(!image||!row||plan?.kind!=='upper'||row.modules.some(module=>module.zones||module.front!=='glass')||
      output.glazing?.filter(item=>item.runId===view.runId).length!==1)continue;
    const panes=row.modules.reduce((sum,module)=>sum+(module.doors??1),0);
    const proven=signedPanes??provenCounts?.get(view.runId);
    const reading=await measureGlassMullionProfile(image,view.quad,proven??panes,Boolean(provenCounts?.has(view.runId)));
    let proportions=reading?.ratios;
    let edges=profileLocked||row.modules.some(module=>module.glazingFrame?.source==='specified')?undefined:reading?.edges;
    const alternate=alternateQuads?.get(view.runId);
    if(proven&&alternate?.image===view.image){
      const other=await measureGlassMullionProfile(image,alternate.quad,proven,true);
      if(other&&proportions&&other.ratios.every((share,i)=>Math.abs(proportions![i]-share)<.036))
        proportions=other.ratios.map((share,i)=>(share+proportions![i])/2);
      if(edges&&other?.edges&&other.edges.mullions.some(([l,r],i)=>
        Math.abs(l-edges!.mullions[i][0])>.017||Math.abs(r-edges!.mullions[i][1])>.017))edges=undefined;
    }
    if(!proportions&&proven===undefined){
      const alternatives: number[][]=[];
      for(const candidate of [2,3,4,5,6,7,8].filter(value=>value!==panes)){
        const read=await measureGlassMullions(image,view.quad,candidate);
        if(read)alternatives.push(read);
        if(alternatives.length>1)break;
      }
      if(alternatives.length===1)proportions=alternatives[0];
    }
    if(!proportions)continue;
    const width=row.modules.reduce((sum,module)=>sum+module.width,0);
    const geometry=edges&&registeredGlazing(edges,width);
    const rim=!geometry&&provenCounts?.has(view.runId)&&width/proportions.length>140?30:0;
    const widths=geometry?.widths??proportions.map((ratio,i)=>tenth((width-2*rim)*ratio+(i===0||i===proportions!.length-1?rim:0)));
    widths[widths.length-1]=tenth(width-widths.slice(0,-1).reduce((sum,part)=>sum+part,0));
    if(widths.some(part=>part<100))continue;
    const baySize=(index:number)=>({width:widths[index],...(geometry&&{glazingFrame:geometry.frames[index]})});
    if(proportions.length!==panes){
      const old=row.modules;
      row.modules=widths.map((_,index)=>{
        const module=old[Math.min(old.length-1,Math.floor(index*old.length/widths.length))];
        return {...module,id:module.id.slice(0,15)+'-s'+(index+1),doors:1,...baySize(index)};
      });
    }else{
      let i=0;
      row.modules=row.modules.flatMap(module=>(module.doors??1)===1?[{...module,...baySize(i++)}]:
        Array.from({length:module.doors!},(_,index)=>({...module,id:module.id.slice(0,16)+'-g'+(index+1),
          name:module.name.slice(0,150)+' · '+(index+1),doors:1,...baySize(i++)})));
    }
    if(new Set(row.modules.map(part=>part.id)).size!==row.modules.length)return {packet,measured:[]};
    if(geometry)row.assumptions=[...new Set([...(row.assumptions??[]),
      'Лицевые ширины профилей витрин рассчитаны по видимым границам стекла. Монтажное сечение уточняется.'])];
    measured.push({runId:row.runId,proportions:geometry?.proportions??proportions});
  }
  return {packet:output,measured};
}

export function fitFastKitchenPacket(packet:Packet, brief:string, notes:SourceNote[],stackPosition?:KitchenStackPosition) {
  const front=requiredKitchenFront(brief,notes);
  const enamel=signedLowerKitchenEnamel(brief,notes);
  const tallFrontStock=signedTallKitchenFrontStock(brief,notes);
  const lighting=signedShowcaseLighting(brief,notes);
  const glazingStock=specifiedGlazingFrame(brief,notes);
  const written=[brief,...notes.filter(note=>note.role==='specification').flatMap(note=>note.requirements)].join('\n');
  const contents=signedKitchenContents(brief,notes);
  const exactQuartz=/\bAVANT\s*[-–:]?\s*5800\b/iu.test(written)&&/кварц|quartz|травертин|travertin/iu.test(written)?
    'worktop-avant-5800-travertin-supp-20-sketch':undefined;
  const egger=/\bEGGER\b/iu.test(written)&&/ЛДСП|ламинирован\p{L}*\s+дсп/iu.test(written)?'board-egger-light-18-sketch':undefined;
  const ids=new Set(packet.layout.plans.map(plan=>plan.id));
  if(packet.runs.length!==ids.size||new Set(packet.runs.map(row=>row.runId)).size!==ids.size||
    packet.runs.some(row=>!ids.has(row.runId))||ids.size!==packet.layout.plans.length)
    invalid('У каждого объявленного ряда должен быть ровно один состав с тем же идентификатором.');
  const treatments: Treatments = [];
  const rows=packet.runs.map(({outer,sill,screen,...short})=>{
    const plan=packet.layout.plans.find(item=>item.id===short.runId)!;
    if(outer && plan.kind!=='island')invalid('Отдельная облицовка острова должна относиться к ряду острова.');
    if(screen && plan.kind!=='island')invalid('Вертикальная панель должна опираться на столешницу острова.');
    if(sill && plan.kind!=='lower')invalid('Подоконник нужно привязать к нижнему ряду под окном.');
    if(outer||sill||screen)treatments.push({runId:short.runId,
      outer:outer&&exactQuartz&&/quartz|travertine/iu.test(outer.materialId)?{...outer,materialId:exactQuartz}:outer,sill,screen});
    const modules=short.modules.map(module=>module.zones&&!module.height ?
      {...module,height:module.zones.reduce((height,zone)=>height+zone.height,0)}:module);
    const fittedStock=exactQuartz&&short.worktop&&(!short.worktop.thickness||short.worktop.thickness===20)?
      {...short.worktop,materialId:exactQuartz}:short.worktop;
    const parsed=kitchenRunSchema.parse({...short,worktop:fittedStock,modules});
    if(egger)for(const module of parsed.modules){
      if(!module.finishes?.boardMaterial||module.finishes.boardMaterial==='board-light-laminate-18')
        module.finishes={...module.finishes,boardMaterial:egger};
      for(const zone of module.zones??[])if(!zone.finishes?.boardMaterial||zone.finishes.boardMaterial==='board-light-laminate-18')
        zone.finishes={...zone.finishes,boardMaterial:egger};
    }
    if(plan.kind==='upper')for(const module of parsed.modules)
      for(const section of module.zones??[module])if(section.front==='glass'){
        if(lighting!==undefined)section.lightingK=lighting;
        const width=glazingStock.width;
        if(width!==undefined)section.glazingFrame={left:width,right:width,rail:width,source:'specified'};
        else if(glazingStock.locked&&section.glazingFrame?.source==='photo')delete section.glazingFrame;
      }
    const fitted=applyKitchenFrontRequirement(parsed,plan,front);
    if(fitted.assumption)fitted.run.assumptions=[...new Set([...(fitted.run.assumptions??[]),fitted.assumption])];
    if(plan.kind==='lower'&&enamel){
      const signedEnamel=(id:string|undefined)=>id?.startsWith('front-enamel-')?id:'front-enamel-ivory';
      fitted.run.finishes={...fitted.run.finishes,frontMaterial:signedEnamel(fitted.run.finishes?.frontMaterial)};
      for(const module of fitted.run.modules){
        const surfaces=module.zones??[module];
        for(const surface of surfaces)if(surface.kind!=='appliance'&&surface.kind!=='open'&&surface.front!=='glass')
          surface.finishes={...surface.finishes,frontMaterial:signedEnamel(surface.finishes?.frontMaterial??fitted.run.finishes.frontMaterial)};
      }
    }
    return fitted.run;
  });
  const cargo=requiredPulloutColumnWidth(brief,notes);
  const tallRows=rows.filter(row=>packet.layout.plans.some(plan=>plan.id===row.runId&&plan.kind==='tall'));
  const column=cargo===undefined?undefined:selectKitchenPullout(tallRows.flatMap(row=>row.modules.filter(module=>Math.abs(module.width-cargo)<.05)));
  if(cargo!==undefined&&!column)invalid('В ряду пеналов не удалось однозначно привязать высокую выдвижную колонну шириной '+cargo+' мм.');
  if(column)column.kind='pullout';
  const cargoRun=tallRows.find(row=>column&&row.modules.includes(column))?.runId;
  const lowerPlans=packet.layout.plans.filter(plan=>plan.kind==='lower');
  const wasteOptions={estimatedInterior:packet.layout.room?.estimated===true,preserveShelves:hasSpecifiedLowerShelves(brief,notes)};
  const span=(row:KitchenRun)=>row.modules.reduce((sum,module)=>sum+module.width,0);
  const resolveOverview=()=>{
    const byRun=new Map(rows.map(row=>[row.runId,row]));
    return placeKitchenPhotoOverview({...packet.layout,plans:packet.layout.plans.map(plan=>({
      ...plan,length:span(byRun.get(plan.id)!),
    }))});
  };
  let overview=resolveOverview();
  let candidates=[rows];
  if(stackPosition){
    let tall=overview.plans.find(plan=>plan.id===stackPosition.tallRunId&&plan.kind==='tall');
    let lower=overview.plans.find(plan=>plan.id===stackPosition.lowerRunId&&plan.kind==='lower');
    const index=rows.findIndex(row=>row.runId===stackPosition.tallRunId);
    const upper=overview.plans.find(plan=>plan.kind==='upper'&&packet.layout.plans.some(source=>source.id===plan.id&&
      source.placement.type==='above'&&source.placement.aboveRun===stackPosition.tallRunId));
    const signedApplianceHeight=/(?:духов|компактн|микроволн|свч)[^.\n;]{0,48}(?:от\s+пола|отметк|на\s+высоте|высотой)\p{L}*[^.\n;]{0,16}\d|(?:отметк|высот)\p{L}*\s+(?:монтажа\s+)?(?:духов|микроволн|свч)\p{L}*[^.\n;]{0,24}\d/iu.test(written) ||
      notes.some(note=>note.role==='specification'&&note.measured.some(item=>/духов|микроволн|свч|компактн/iu.test(item.label)));
    if(tall&&upper&&index>=0&&packet.layout.room?.estimated&&!signedApplianceHeight){
      const corrected=fitKitchenStackElevation(rows[index],tall,upper,stackPosition.bottomBelowGlazing);
      if(corrected!==rows[index]){
        rows[index]=corrected;
        overview.assumptions.push('Отметка пары приборов оценена по видимому низу духовки относительно верхней витрины. Монтажный размер уточняется.');
      }
    }
    const niche=stackPosition.niche&&tall&&lower&&upper&&index>=0&&
      placeKitchenCornerNiche(rows[index],tall,lower,upper,stackPosition.niche);
    if(stackPosition.niche&&!niche)invalid('У края пеналов не удалось сохранить свободную нишу под коротким верхним фасадом.');
    if(niche&&upper&&Math.abs(span(niche.row)-span(rows[index]))>.051){
      const crown=rows.find(row=>row.runId===upper.id)!;
      const adjusted=span(niche.row),before=span(crown);
      const registered=crown.modules.every(module=>module.glazingFrame?.source==='photo');
      const rim=registered?0:30, scale=(adjusted-2*rim)/(before-2*rim);
      const widths=crown.modules.map(module=>tenth((module.width-rim*(crown.modules[0]===module||crown.modules.at(-1)===module?1:0))*scale));
      widths[0]+=rim;widths[widths.length-1]+=rim;
      widths[widths.length-1]=Math.round((widths[widths.length-1]+adjusted-widths.reduce((sum,width)=>sum+width,0))*10)/10;
      crown.modules=crown.modules.map((module,i)=>{
        const frame=module.glazingFrame;
        if(registered&&frame){
          const factor=widths[i]/module.width;
          if(frame.left!==undefined)frame.left=tenth((frame.left+2)*factor-2);
          if(frame.right!==undefined)frame.right=tenth((frame.right+2)*factor-2);
        }
        return {...module,width:widths[i]};
      });
      rows[index]=niche.row;
      overview=resolveOverview();
      tall=overview.plans.find(plan=>plan.id===stackPosition.tallRunId);
      lower=overview.plans.find(plan=>plan.id===stackPosition.lowerRunId);
      overview.assumptions.push('Ширина пеналов на фото не подписана. В компоновке учтена видимая ниша с глухим полем рядом.');
    }
    const aligned=tall&&lower&&index>=0?kitchenApplianceStackPlacements(niche?niche.row:rows[index],tall,lower,
      stackPosition.fromCornerFraction,niche?niche.lockedId:undefined):[];
    if(!aligned.length)invalid('Не удалось привязать пару встроенных приборов к видимой колонне без изменения согласованных размеров и рабочих проходов.');
    candidates=aligned.slice(0,8).map(row=>rows.map((item,i)=>i===index?row:item));
    overview.assumptions.push('Встроенная техника привязана к наблюдаемому месту относительно края пеналов у нижнего ряда. Габариты установки эскизные.');
  }
  orientIslandService(overview,packet,treatments);
  const flat=rows.flatMap(sections), count=requiredDrawerCount(brief,notes);
  if(count!==undefined && rows.reduce((sum,row)=>sum+ordinaryDrawers(row),0)!==count)
    invalid('В технической карточке обычных выдвижных ящиков — '+count+'. Карго, мусорный блок и лоток под технику не входят в это число.');
  const signedGlass=/стекл|glaz|glass/iu.test(written)&&/фасад|витрин|front/iu.test(written);
  if(signedGlass&&!flat.some(section=>section.front==='glass'))
    invalid('В составе нет остеклённых створок, указанных в технической карточке.');
  const signedCoffee=/выдвижн\p{L}*\s+(?:секци|полк|лот)\p{L}*\s+(?:под|для)\s+кофемашин/iu.test(written);
  if(signedCoffee&&
    !flat.some(section=>section.equipment?.kind==='coffee-machine'&&section.equipment.slideOut))
    invalid('Кофемашина по технической карточке должна стоять на выдвижной секции.');
  const signedLift=/подъ[её]мн\p{L}*\s+фасад/iu.test(written);
  const assemble=(layout:KitchenRun[],waste?:string)=>{
    let built=finishKitchenPhotoPlan(buildKitchenLayout(overview,layout,tallFrontStock),treatments);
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
    const installed=installKitchenContents(built.spec,contents,waste);
    const corners=resolveKitchenCornerMotions(installed.spec);
    verifyKitchenCargo(corners.spec,corners.scene,cargo,cargoRun);
    return {layout,scene:corners.scene,built:{spec:corners.spec,text:[built.text,...installed.notes,...corners.notes,
      ...(/\bBLUM\b/iu.test(written)?['Фурнитура BLUM предусмотрена технической карточкой. Серии и артикулы подлежат согласованию.']:[])].join('\n')}};
  };
  let checked:ReturnType<typeof assemble>|undefined;
  let obstacle:string|undefined;
  for(const candidate of candidates){
    for(const {rows:fitted,wasteId} of kitchenWastePlacements(candidate,lowerPlans,contents.bins,wasteOptions)){
      try{
        const result=assemble(fitted,wasteId);
        const warnings=result.scene.motionWarnings??[];
        if(wasteId&&warnings.length){
          const ids=new Set(result.scene.solids?.filter(part=>part.role==='waste-bin').map(part=>part.id));
          const motion=result.scene.motions?.find(move=>move.tracks.some(track=>track.partIds.some(id=>ids.has(id))));
          const blocked=warnings.find(item=>item.motionId===motion?.id);
          if(blocked){obstacle??=blocked.message;continue;}
        }
        if(!stackPosition||!warnings.length)checked=result;
        else obstacle??=warnings[0].message;
        break;
      }catch(error){
        if(!(error instanceof Error)||!('code' in error)||error.code!=='MODEL_INVALID')throw error;
        obstacle??=error.message;
        if(wasteId&&'kitchenConstraint' in error&&error.kitchenConstraint==='waste-clearance')continue;
        if(!stackPosition)throw error;
        break;
      }
    }
    if(checked)break;
  }
  if(!checked)return invalid((stackPosition?'В наблюдаемой позиции приборов не удалось сохранить свободные ходы примыкающих фасадов и выдвижных секций. ':
    'В проверенных нижних отсеках не удалось освободить ход выдвижного блока с вёдрами. ')+(obstacle??''));
  const {built,scene:finished,layout}=checked,motions=finished.motions??[];
  verifyTallKitchenFrontStock(built.spec,finished,tallFrontStock);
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
  return {overview,rows:layout,treatments,built};
}

export function finishKitchenPhotoPlan(result:{spec:WebSpec;text:string}, treatments:Treatments) {
  let spec=result.spec;
  const notes:string[]=[];
  for(const {runId,outer,sill,screen} of treatments){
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
    if(screen){
      spec=installKitchenIslandScreen(spec,runId,screen);
      notes.push('Вертикальная светлая панель острова воспроизведена по целевому виду. Её толщина эскизная. Назначение, крепление и механизм требуют уточнения.');
    }
  }
  if(treatments.length)compileScene(spec);
  return {spec,text:[result.text,...notes].join('\n')};
}
