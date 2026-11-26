import type { KitchenOverview } from './kitchen-layout.js';
import { kitchenTallFrontInventory, matchesTallKitchenFrontStock, type KitchenTallFrontStock } from './kitchen-tall-front-stock.js';
import type { RenderedKitchenField } from './kitchen-render-frontage.js';
import type { Scene, ScenePanel, WebSpec } from './spec.js';

export type KitchenPhotoEvidence = {
  images:readonly {image:number;sha256:string}[];
  overview:KitchenOverview;
  lower: {runId:string;fields:readonly RenderedKitchenField[];framed?:boolean;matteEnamel?:boolean};
  glazing: {runId:string;proportions:readonly number[]};
  island: {runId:string;lengthInCooktops:number;cooktopFraction:number;screen?:boolean};
  stackRun: string;
  stackFromCorner?:number;
  tallFrontStock?:KitchenTallFrontStock;
};

const bounds=(parts:readonly Pick<ScenePanel,'min'|'max'>[],axis:number)=>
  [Math.min(...parts.map(p=>p.min[axis])),Math.max(...parts.map(p=>p.max[axis]))] as const;
const centre=(part:Pick<ScenePanel,'min'|'max'>,axis:number)=>(part.min[axis]+part.max[axis])/2;

/** Close a complete photographic comparison with actual part and fixture geometry. */
export function verifyMeasuredKitchen(scene:Scene,spec:WebSpec,overview:KitchenOverview,
  evidence:Pick<KitchenPhotoEvidence,'lower'|'glazing'|'island'|'stackRun'|'stackFromCorner'|'tallFrontStock'>) {
  const plan=(id:string)=>overview.plans.find(row=>row.id===id);
  const low=plan(evidence.lower.runId),glass=plan(evidence.glazing.runId),island=plan(evidence.island.runId),tall=plan(evidence.stackRun);
  if(!low||!glass||!island||!tall||overview.plans.length!==4||low.kind!=='lower'||glass.kind!=='upper'||
    island.kind!=='island'||tall.kind!=='tall'||(low.yaw-tall.yaw)%180===0||(low.yaw-island.yaw)%180!==0)return;
  const highFronts=evidence.tallFrontStock?kitchenTallFrontInventory(spec,scene):[];
  if(evidence.tallFrontStock&&(!highFronts.length||
    highFronts.some(front=>!matchesTallKitchenFrontStock(front,evidence.tallFrontStock!))))return;
  const indexes=new Map(spec.modules.map(module=>[module.id,module.kitchenRow?.id]));
  const row=(id:string)=>scene.panels.filter(part=>indexes.get(part.moduleId)===id);
  const bodies=(id:string)=>scene.solids?.filter(part=>indexes.get(part.moduleId)===id)??[];
  const moving=new Set(scene.motions?.flatMap(motion=>motion.tracks.flatMap(track=>track.partIds)));
  const lowParts=row(low.id);
  const fronts=lowParts.filter(part=>part.role==='front'||part.role==='drawer-front');
  const drawers=fronts.filter(part=>part.role==='drawer-front');
  const fields=evidence.lower.fields;
  const count=fields.reduce((total,field)=>total+(field.type==='drawer-stack'?(field.drawers??0):1),0);
  if(fronts.length!==count||fronts.some(p=>!moving.has(p.id))||
    drawers.length!==fields.reduce((total,field)=>total+(field.drawers??0),0))return;
  if(evidence.lower.framed&&fronts.some(part=>!part.milling?.some(cut=>cut.path.length>1&&cut.profile.some(point=>point[1]>0))))return;
  if(evidence.lower.matteEnamel&&fronts.some(part=>!part.materialId.startsWith('front-enamel-')))return;
  const x=low.yaw%180===0?0:2,y=1;
  const forward=low.yaw===0||low.yaw===270?1:-1;
  const byWidth=[...fronts].sort((a,b)=>forward*(centre(a,x)-centre(b,x)));
  const [f0,f1]=bounds(byWidth,x),[y0,y1]=bounds(fronts,y);
  const sum=fields.reduce((total,field)=>total+field.relativeWidth,0);
  let start=0,partIndex=0;
  for(const field of fields){
    const expected=field.relativeWidth/sum,end=start+expected;
    const group=byWidth.slice(partIndex,partIndex+(field.drawers??1));
    if(group.some(part=>part.role!==(field.drawers?'drawer-front':'front')))return;
    for(const [j,part] of [...group].sort((a,b)=>b.max[1]-a.max[1]).entries()){
      const u0=(forward===1?part.min[x]-f0:f1-part.max[x])/(f1-f0);
      const u1=(forward===1?part.max[x]-f0:f1-part.min[x])/(f1-f0);
      const v0=(y1-part.max[1])/(y1-y0),v1=(y1-part.min[1])/(y1-y0),vertical=field.drawers??1;
      if(Math.abs(u0-start)>.028||Math.abs(u1-end)>.028||Math.abs(v0-j/vertical)>.045||Math.abs(v1-(j+1)/vertical)>.045)return;
    }
    start=end;partIndex+=group.length;
  }
  const gx=glass.yaw%180===0?0:2;
  const glassDirection=glass.yaw===0||glass.yaw===270?1:-1;
  const materialNames=new Map(scene.materials.map(m=>[m.id,m.name]));
  const glazed=row(glass.id).filter(part=>part.role==='front'&&/стекл|glass/iu.test(materialNames.get(part.materialId)??''));
  if(glazed.length!==evidence.glazing.proportions.length||glazed.some(part=>!moving.has(part.id)))return;
  const gwidth=glazed.sort((a,b)=>glassDirection*(centre(a,gx)-centre(b,gx))).map(part=>part.max[gx]-part.min[gx]);
  const glassWidth=gwidth.reduce((total,value)=>total+value,0);
  if(evidence.glazing.proportions.some((value,i)=>Math.abs(value-gwidth[i]/glassWidth)>.025))return;
  const islandWorktop=scene.panels.filter(part=>part.role==='countertop'&&
    (indexes.get(part.moduleId)===island.id||spec.sharedRuns?.some(run=>run.id===part.moduleId&&
      run.moduleIds.some(id=>indexes.get(id)===island.id))));
  const ix=island.yaw%180===0?0:2;
  const depth=ix===0?2:0;
  const hob=bodies(island.id).filter(part=>part.role==='appliance-envelope'&&part.id.endsWith('-device-glass/solid'));
  if(islandWorktop.length!==1||hob.length!==1||
    bodies(island.id).some(part=>part.role==='appliance-envelope'&&part.id.endsWith('-device-walls/solid')))return;
  const [top]=islandWorktop,[a,b]=bounds(islandWorktop,ix);
  if(evidence.island.screen){
    const screen=bodies(island.id).filter(part=>part.role==='island-screen');
    if(screen.length!==1||Math.abs(screen[0].min[1]-top.max[1])>.1||screen[0].max[1]-screen[0].min[1]<125||
      ![0,2].every(axis=>screen[0].min[axis]>=top.min[axis]&&screen[0].max[axis]<=top.max[axis]))return;
  }
  const cladding=scene.panels.filter(part=>part.role==='fixed-fascia'&&part.max[1]-part.min[1]>(island.height??top.min[1])*.60&&
    Math.abs(part.max[1]-top.min[1])<45&&part.min[ix]>=a-45&&part.max[ix]<=b+45&&part.max[depth]-part.min[depth]<45&&
    Math.min(Math.abs(centre(part,depth)-top.min[depth]),Math.abs(centre(part,depth)-top.max[depth]))<45);
  if(!cladding.length)return;
  const [outer0,outer1]=bounds(cladding,ix);
  const length=b-a,hobWidth=hob[0].max[ix]-hob[0].min[ix],fraction=(centre(hob[0],ix)-a)/length;
  const preferredSide=centre(top,depth)-low.origin[depth];
  if(!cladding.some(part=>preferredSide*(centre(part,depth)-centre(top,depth))>0))return;
  if(outer1-outer0<length*.965||Math.abs(length/hobWidth-evidence.island.lengthInCooktops)>.27||
    Math.min(Math.abs(fraction-evidence.island.cooktopFraction),Math.abs(1-fraction-evidence.island.cooktopFraction))>.21)return;
  const sink=bodies(low.id).filter(part=>part.role==='appliance-envelope'&&part.id.endsWith('-device-walls/solid'));
  const sill=scene.panels.find(part=>part.name==='Подоконник');
  if(sink.length!==1||!sill||Math.min(sill.max[x],sink[0].max[x])-Math.max(sill.min[x],sink[0].min[x])<=0)return;
  const hardware=bodies(tall.id).filter(part=>part.role==='appliance-envelope'&&part.id.endsWith('-device-box/solid'));
  const oven=hardware.filter(part=>/духов\p{L}*\s+шкаф|oven/iu.test(part.name)&&!/компактн|свч|микроволн/iu.test(part.name));
  const compact=hardware.filter(part=>/компактн|свч|микроволн|microwave/iu.test(part.name));
  if(oven.length!==1||compact.length!==1)return;
  const wide=tall.yaw%180===0?0:2;
  const gap=compact[0].min[1]-oven[0].max[1];
  if(gap<0||gap>240||Math.abs(centre(compact[0],wide)-centre(oven[0],wide))>16)return;
  const [near,far]=bounds(glazed,wide),anchor=centre(sink[0],wide);
  const reverse=Math.abs(anchor-near)>Math.abs(anchor-far);
  const stackFractions=[oven[0],compact[0]].map(part=>{
    const actual=(centre(part,wide)-near)/(far-near);
    return reverse?1-actual:actual;
  });
  if(evidence.stackFromCorner!==undefined&&stackFractions.some(fraction=>Math.abs(fraction-evidence.stackFromCorner!)>.028))return;
  return {fronts:count,panes:glazed.length,islandLength:Math.round(length),applianceGap:Math.round(gap),stackFractions,
    ...(highFronts.length ? {veneeredFronts:highFronts.length} : {})};
}
