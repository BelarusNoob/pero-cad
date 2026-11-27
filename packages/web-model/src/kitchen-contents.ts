import { createHash } from 'node:crypto';
import { line, rectangle, transformPath } from './contours.js';
import { compileScene } from './scene.js';
import { material, modelError, type FreeSolid, type Motion, type ScenePanel, type Vec2, type Vec3, type WebSpec } from './spec.js';
import { kitchenSectionId, type KitchenOverview, type KitchenRun } from './kitchen-layout.js';
import type { signedKitchenContents } from './kitchen-requirements.js';

type Contents = ReturnType<typeof signedKitchenContents>;
type Bounds = Pick<ScenePanel,'min'|'max'>;
type Slide = Extract<Motion['tracks'][number],{type:'slide'}>;
const reject=(message:string):never=>{throw modelError('MODEL_INVALID',message);};
const rejectWaste=(message:string):never=>{throw Object.assign(modelError('MODEL_INVALID',message),{kitchenConstraint:'waste-clearance'});};
const wasteName=/мусор|вед[её]р|waste|trash/iu;
const shelfName=/(?<!\p{L})(?:полк\p{L}*|полок|shel(?:f|ves))(?!\p{L})/iu;
type WastePlan=Pick<KitchenOverview['plans'][number],'id'|'depth'|'height'>;
type Cabinet=KitchenRun['modules'][number];
type Section=Cabinet|NonNullable<Cabinet['zones']>[number];
type WasteOptions={estimatedInterior?:boolean;preserveShelves?:boolean};

function wasteClearance(width:number,depth:number,rise:number,count:number) {
  const available=(Math.max(width,depth)-18)/count;
  const radius=Math.min(102,available/2-7,Math.min(width,depth)/2-18);
  const height=Math.min(248,rise-24);
  return radius>=48&&height>=105?{radius,height,available}:undefined;
}

/** Try the feasible lower cabinet fields in order, preserving their exterior front lines. */
export function* kitchenWastePlacements(rows:KitchenRun[],lowerPlans:readonly WastePlan[],count:number|undefined,options:WasteOptions) {
  if(!count){yield {rows,wasteId:undefined};return;}
  const lower=rows.flatMap(row=>{
    const plan=lowerPlans.find(value=>value.id===row.runId);
    return plan?[{row,plan}]:[];
  });
  const sites=lower.flatMap(({row,plan})=>row.modules.flatMap((cabinet,index)=>{
    const sinkDistance=Math.min(...row.modules.flatMap((module,i)=>(module.zones??[module])
      .some(section=>section.kind==='sink')?[Math.abs(i-index)]:[]),row.modules.length);
    return (cabinet.zones??[cabinet]).map((section,zone)=>({row,plan,cabinet,section,zone,index,sinkDistance}));
  }));
  const usable=(section:Section)=>!section.equipment&&!section.drawers&&!section.drawerBox&&!section.hanging&&
    !section.hardware?.length&&(section.kind==='doors'&&(!section.shelves||options.estimatedInterior&&!options.preserveShelves&&!shelfName.test(section.name))||
    section.kind==='pullout'&&section.shelves!==0)&&section.front!=='lift'&&section.front!=='glass';
  const measure=({row,plan,cabinet,section,zone}:typeof sites[number],width:number,trays:number)=>{
    const finish={...row.finishes,...cabinet.finishes,...section.finishes};
    const t=material(finish.boardMaterial??'board-light-laminate-18').thickness;
    const front=material(finish.frontMaterial??'front-enamel-ivory').thickness;
    const back=material(finish.backMaterial??'back-white').thickness;
    const depth=section.depth??cabinet.depth??plan.depth??620;
    const worktop=(!cabinet.zones||zone===cabinet.zones.length-1)&&row.worktop!==null;
    const top=worktop?(row.worktop?.thickness??material(row.worktop?.materialId??finish.topMaterial??'worktop-quartz-light-20').thickness):0;
    const height=section.height??cabinet.height??plan.height??900, plinth=zone?0:(row.plinth??100);
    const step=(height-plinth-top-2*t)/trays;
    const rise=trays>1?step-t:height-top-plinth-3*t-8;
    return [width-2*(t+12),depth-(worktop?15:0)-front-back-20,rise] as const;
  };
  const rank=({section}:typeof sites[number])=>wasteName.test(section.name)?section.kind==='pullout'?0:1:section.kind==='doors'?2:3;
  const candidates=sites.filter(site=>usable(site.section)).flatMap(site=>{
    const {section,cabinet}=site;
    const leaves=section.kind==='pullout'?1:section.doors??(cabinet.width>=700?2:1);
    if(leaves>1&&(!options.estimatedInterior||section!==cabinet||site.row.modules.length>=24))return [];
    const trays=section.kind==='pullout'?section.shelves??1:1;
    const width=Math.round(cabinet.width/leaves*10)/10;
    return [{site,leaves,trays,width,clear:measure(site,width,trays)}];
  }).sort((a,b)=>Number(a.leaves>1)-Number(b.leaves>1)||rank(a.site)-rank(b.site)||
    Number(Boolean(a.site.section.kind==='doors'&&a.site.section.shelves))-Number(Boolean(b.site.section.kind==='doors'&&b.site.section.shelves))||
    a.site.sinkDistance-b.site.sinkDistance||b.width-a.width);
  const eligible=candidates.filter(({clear:[width,depth,rise]})=>wasteClearance(width,depth,rise,count));
  if(!eligible.length){
    const size=candidates[0]?.clear.map(value=>Math.max(0,Math.round(value*10)/10));
    return rejectWaste('Для выдвижного блока с вёдрами нужен свободный нижний отсек за отдельным фасадом.'+
      (size?` В рассматриваемом проёме ${size.join(' × ')} мм (ширина × глубина × высота). Для ${count} ёмкостей нужны просветы от ${18+110*count} и 132 мм в плане и от 129 мм по высоте.`:''));
  }
  for(const {site,leaves,trays,width} of eligible){
    const copy=structuredClone(rows);
    const row=copy.find(item=>item.runId===site.row.runId)!;
    const cabinet=row.modules[site.index],candidate=cabinet.zones?.[site.zone]??cabinet;
    const zoneId=cabinet.zones?candidate.id:undefined;
    let cabinetId=cabinet.id;
    if(leaves>1){
      // A grouped opaque frontage uses equal leaves already. Reserve one field
      // inside the same span and keep the other visible leaves intact.
      const ids=new Set(row.modules.map(module=>module.id));
      let id=cabinet.id.slice(0,14)+'-bins';
      for(let n=2;ids.has(id);n++)id=cabinet.id.slice(0,12)+'-bins-'+n;
      const carrier:Cabinet={...cabinet,id,width,doors:1};
      cabinet.width=Math.round((cabinet.width-width)*10)/10;
      cabinet.doors=leaves-1;
      row.modules.splice(site.index,0,carrier);
      cabinetId=id;
    }
    const carrier=leaves>1?row.modules[site.index]:candidate;
    if(carrier.kind==='doors'&&carrier.shelves)row.assumptions=[...new Set([...(row.assumptions??[]),
      'В закрытом нижнем отсеке эскизное полочное наполнение заменено на выдвижной носитель для вёдер по ТЗ.'])];
    for(const option of eligible)if(option.site!==site&&option.site.section.kind==='pullout'&&wasteName.test(option.site.section.name)){
      const otherRow=copy.find(item=>item.runId===option.site.row.runId)!;
      const otherCabinet=otherRow.modules.find(item=>item.id===option.site.cabinet.id)!;
      const other=otherCabinet.zones?.[option.site.zone]??otherCabinet;
      other.kind='doors';other.name='Шкаф нижнего ряда';
    }
    carrier.kind='pullout';carrier.name='Выдвижной блок с мусорными вёдрами';
    carrier.shelves=trays;carrier.doors=1;
    yield {rows:copy,wasteId:kitchenSectionId(row.runId,cabinetId,zoneId)};
  }
}

function innerBox(parts:ScenePanel[],axis:0|2) {
  const relative=(suffix:string)=>parts.find(part=>part.id.endsWith(suffix));
  const floor=relative('-floor'),left=relative('-left'),right=relative('-right');
  const front=relative('-inner-front'),rear=relative('-rear');
  if(!floor||!left||!right||!front||!rear)return;
  const min=[...floor.min] as Vec3,max=[...floor.max] as Vec3;
  for(const [walls,i] of [[[left,right],axis===0?2:0],[[front,rear],axis]] as const){
    const [a,b]=[...walls].sort((one,two)=>one.min[i]-two.min[i]);
    min[i]=a.max[i];max[i]=b.min[i];
  }
  min[1]=floor.max[1];max[1]=Math.min(left.max[1],right.max[1],front.max[1],rear.max[1]);
  return {min,max};
}

function slottedInsert(id:string,groupId:string,box:Bounds,axis:0|2,kind:'cutlery'|'dryer'):FreeSolid {
  const rack=kind==='dryer',width=box.max[0]-box.min[0]-18,depth=box.max[2]-box.min[2]-18;
  const rise=rack?32:45;
  if(Math.min(width,depth)<95||box.max[1]-box.min[1]<rise+5)
    return reject('Внутренний вкладыш из технической карточки не помещается в ящик.');
  const count=rack?9:4;
  const across=axis===2?width:depth,along=axis===2?depth:width;
  const divideDepth=rack,span=divideDepth?along:across,spanOther=divideDepth?across:along;
  const step=(span-16)/count;
  const rib=rack?Math.max(7,step*.44):Math.max(8,step*.12);
  const openings=Array.from({length:count},(_,i)=>transformPath(rectangle(step-rib,spanOther-18),([u,v])=>{
    const x=8+step*i+(rib/2)+u,y=9+v;
    const [a,b]=divideDepth?[y,x]:[x,y];
    return axis===2?[a,b]:[b,a];
  }));
  return {id,groupId,role:rack?'drawer-drying-rack':'cutlery-insert',
    name:rack?'Сушка нижнего крепления':'Вкладыш для столовых приборов',
    materialId:rack?'component-drawer-drying-rack':'component-cutlery-insert',
    x:box.min[0]+9,y:box.min[1]+rise,z:box.min[2]+9,
    rotation:[Math.SQRT1_2,0,0,Math.SQRT1_2],
    geometry:{kind:'extrusion',height:rise,contours:[rectangle(width,depth),...openings]},
  };
}

function binsInside(panel:ScenePanel,ceiling:number,groupId:string,count:number):FreeSolid[] {
  const width=panel.max[0]-panel.min[0],depth=panel.max[2]-panel.min[2];
  const along=width>depth?0:2;
  const result=wasteClearance(width,depth,ceiling-panel.max[1],count);
  if(!result)return rejectWaste('Выдвижная полка по глубине или высоте не вмещает указанное количество вёдер.');
  const {radius,height,available}=result;
  const bottom=radius*.81;
  const profile:Vec2[]=[[0,0],[bottom,0],[radius,height],[radius-3,height],[bottom-3,4],[0,4]];
  return Array.from({length:count},(_,i)=>{
    const location=panel.min.map((v,a)=>v+(panel.max[a]-v)/2);
    location[along]=panel.min[along]+9+available*(i+.5);
    return {id:groupId.slice(0,51)+'-bin-'+(i+1),name:'Съёмное мусорное ведро '+(i+1),role:'waste-bin',
      groupId,materialId:'component-kitchen-waste-bin',x:location[0],y:panel.max[1],z:location[2],
      rotation:[-Math.SQRT1_2,0,0,Math.SQRT1_2],
      geometry:{kind:'turned',profile:profile.map((point,j)=>line(point,profile[(j+1)%profile.length]))},
    };
  });
}

function safeMotionId(motionId:string) {
  const clean=motionId.replace(/\//gu,'-');
  return clean.length<=51?clean:clean.slice(0,38)+'-'+createHash('sha256').update(motionId).digest('hex').slice(0,12);
}

/** Attach purchased inserts to the same physical translation as their real drawers. */
export function installKitchenContents(source:WebSpec,contents:Contents,wasteId?:string) {
  if(!contents.cutlery&&!contents.dryers&&!contents.bins&&!contents.drawerBrand)return {spec:source,notes:[]};
  const spec=structuredClone(source),scene=compileScene(spec),notes:string[]=[];
  const lower=new Set(spec.modules.filter(module=>module.kitchenRow?.kind==='lower').map(module=>module.id));
  const panels=new Map(scene.panels.map(panel=>[panel.id,panel]));
  const candidates=(scene.motions??[]).flatMap(motion=>{
    const track=motion.tracks.find((item):item is Slide=>item.type==='slide'&&item.partIds.some(id=>{
      const panel=panels.get(id);return panel?.role==='drawer-front'&&lower.has(panel.moduleId);
    }));
    if(!track)return [];
    const moving=track.partIds.flatMap(id=>panels.get(id)??[]);
    const front=moving.find(panel=>panel.role==='drawer-front')!;
    const axis:0|2=Math.abs(track.offset[0])>Math.abs(track.offset[2])?0:2;
    const box=innerBox(moving,axis);
    return [{motion,track,front,box,axis}];
  }).sort((a,b)=>b.front.max[1]-a.front.max[1]);
  const requests=[...Array.from({length:contents.cutlery??0},()=> 'cutlery' as const),
    ...Array.from({length:contents.dryers??0},()=> 'dryer' as const)];
  if(candidates.filter(candidate=>candidate.box).length<requests.length)
    return reject('Для заявленных вкладышей и сушек не хватает отдельных нижних ящиков.');
  const remaining=[...requests];
  const additions:FreeSolid[]=[];
  for(const {motion,track,front,box,axis} of candidates){
    const type=box&&remaining.shift();
    if(!type&&!contents.drawerBrand)continue;
    const id=safeMotionId(motion.id), groupId=id;
    const solid=type&&box?slottedInsert(id+'-insert',groupId,box,axis,type):undefined;
    if(solid)additions.push(solid);
    (spec.groups??=[]).push({id:groupId,name:front.name,moduleId:front.moduleId,
      ...(contents.drawerBrand&&{properties:{PERO_HARDWARE_BRAND:contents.drawerBrand,PERO_MECHANISM_TYPE:'drawer-slide' as const}})});
    spec.motions=[...(spec.motions??[]).filter(existing=>existing.id!==motion.id),
      {...motion,id,tracks:motion.tracks.map(item=>item===track&&solid?
        {...track,partIds:[...track.partIds,solid.id+'/solid']}:item)}];
  }
  if(contents.bins){
    const carrier=spec.motions?.find(motion=>motion.kind==='drawer'&&motion.tracks.some(track=>track.partIds.some(id=>{
      const part=panels.get(id);return part?.role==='front'&&lower.has(part.moduleId)&&
        (wasteId===undefined?wasteName.test(part.name):part.moduleId===wasteId);
    })));
    const track=carrier?.tracks.find((item):item is Slide=>item.type==='slide');
    const trays=track?.partIds.flatMap(id=>{
      const part=panels.get(id);return part?.role==='shelf'?[part]:[];
    }).sort((a,b)=>a.min[1]-b.min[1]);
    const cabinet=trays?.length&&spec.modules.find(module=>module.id===trays[0].moduleId);
    if(!track||!trays?.length||!cabinet)return rejectWaste('Для мусорных вёдер не найден движущийся носитель нижнего блока.');
    const [ceiling,tray]=trays.map((panel,i)=>[trays[i+1]?.min[1]??cabinet.y+cabinet.height-(cabinet.worktopThickness??0),panel] as const)
      .find(([top,panel])=>wasteClearance(panel.max[0]-panel.min[0],panel.max[2]-panel.min[2],top-panel.max[1],contents.bins!))??[];
    if(ceiling===undefined||!tray?.groupId)return rejectWaste('Выдвижные полки по глубине или высоте не вмещают указанное количество вёдер.');
    const bins=binsInside(tray,ceiling,tray.groupId,contents.bins);
    track.partIds.push(...bins.map(part=>part.id+'/solid'));additions.push(...bins);
  }
  if(additions.length)(spec.solids??=[]).push(...additions);
  const rebuilt=compileScene(spec);
  for(const solid of additions){
    const placed=rebuilt.solids?.find(part=>part.id===solid.id+'/solid');
    const owner=rebuilt.motions?.filter(motion=>motion.tracks.some(track=>track.type==='slide'&&track.partIds.includes(solid.id+'/solid')));
    if(!placed||owner?.length!==1||placed.max.some((v,i)=>v-placed.min[i]<0.5))
      return reject('Вкладыш или ведро не следует за назначенным выдвижным блоком.');
  }
  if(requests.length||contents.bins)notes.push('Вкладыши, нижние сушки и ёмкости показаны в монтажных размерах. Подбор артикулов, креплений и нагрузку следует подтвердить.');
  if(contents.drawerBrand)notes.push('Для нижних ящиков указаны комплекты '+contents.drawerBrand+' по технической карточке. Серия и присадка требуют уточнения.');
  return {spec,notes};
}
