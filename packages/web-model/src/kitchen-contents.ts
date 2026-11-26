import { createHash } from 'node:crypto';
import { line, rectangle, transformPath } from './contours.js';
import { compileScene } from './scene.js';
import { modelError, type FreeSolid, type Motion, type ScenePanel, type Vec2, type Vec3, type WebSpec } from './spec.js';
import type { KitchenRun } from './kitchen-layout.js';
import type { signedKitchenContents } from './kitchen-requirements.js';

type Contents = ReturnType<typeof signedKitchenContents>;
type Bounds = Pick<ScenePanel,'min'|'max'>;
type Slide = Extract<Motion['tracks'][number],{type:'slide'}>;
const reject=(message:string):never=>{throw modelError('MODEL_INVALID',message);};
const wasteName=/мусор|вед[её]р|waste|trash/iu;

/** Keep an exact facade field when fitting a specified waste pull-out behind it. */
export function reserveKitchenWaste(rows:KitchenRun[],lowerIds:ReadonlySet<string>,count:number|undefined) {
  if(!count)return;
  const cabinets=rows.filter(row=>lowerIds.has(row.runId)).flatMap(row=>row.modules);
  const eligible=cabinets.map((module,index)=>({module,index})).filter(({module})=>!module.zones&&!module.equipment&&!module.drawers&&
    (module.kind==='doors'||module.kind==='pullout')&&module.front!=='lift'&&module.front!=='glass'&&
    (module.doors??1)===1&&module.width>=240);
  const sinks=cabinets.flatMap((module,index)=>module.kind==='sink'?[index]:[]);
  const rank=({module}:typeof eligible[number])=>wasteName.test(module.name)?module.kind==='pullout'?0:1:module.kind==='doors'?2:3;
  const sinkDistance=({index}:typeof eligible[number])=>Math.min(...sinks.map(sink=>Math.abs(index-sink)),cabinets.length);
  eligible.sort((a,b)=>rank(a)-rank(b)||sinkDistance(a)-sinkDistance(b)||b.module.width-a.module.width);
  const candidate=eligible[0]?.module;
  if(!candidate)
    return reject('Для выдвижного блока с вёдрами нужен свободный нижний отсек за отдельным фасадом.');
  for(const {module} of eligible.slice(1))if(module.kind==='pullout'&&wasteName.test(module.name)){
    module.kind='doors';module.name='Шкаф нижнего ряда';module.shelves=undefined;
  }
  candidate.kind='pullout';candidate.name='Выдвижной блок с мусорными вёдрами';
  candidate.shelves=1;candidate.doors=1;
  return candidate.id;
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
  const along=width>depth?0:2,spans=[width,0,depth], available=(spans[along]-18)/count;
  const radius=Math.min(102,available/2-7,spans[along===0?2:0]/2-18);
  const height=Math.min(248,ceiling-panel.max[1]-24);
  if(radius<48||height<105)reject('Выдвижная полка по глубине или высоте не вмещает указанное количество вёдер.');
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
        (part.moduleId.endsWith('-'+wasteId)||wasteName.test(part.name));
    })));
    const track=carrier?.tracks.find((item):item is Slide=>item.type==='slide');
    const tray=track?.partIds.map(id=>panels.get(id)).find(part=>part?.role==='shelf');
    const cabinet=tray&&spec.modules.find(module=>module.id===tray.moduleId);
    if(!track||!tray?.groupId||!cabinet)return reject('Для мусорных вёдер не найден движущийся носитель нижнего блока.');
    const bins=binsInside(tray,cabinet.y+cabinet.height-(cabinet.worktopThickness??0),tray.groupId,contents.bins);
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
