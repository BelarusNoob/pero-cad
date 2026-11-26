import { isDeepStrictEqual } from 'node:util';
import { rotateY, yawMatrix } from '@bazis/geometry';
import { Quaternion, Vector3 } from 'three';
import { readCasterCloseup } from './caster-closeup.js';
import { axleAtPivot, fitMountedCastors } from './caster-mounted-fit.js';
import { readCasterView, type VisibleCasterView } from './caster-mounted-view.js';
import { groupCasterPhotos, type CasterViewGroup } from './caster-photo-sources.js';
import { readNewMountedCasterPhotos } from './caster-photo-observation.js';
import { locateDrawerNotchPlanes } from './casework-drawer-bank-optics.js';
import { ocrLines, recognizeWords } from './local-ocr.js';
import { addPhotoCasters, type MeasuredCasterFit } from './photo-casters.js';
import type { HoodedCaster } from './photo-caster-profile.js';
import type { WebTurnInput, WebTurnResult } from './planner.js';
import { compileScene } from './scene.js';
import type { Scene, Vec2, Vec3, WebSpec } from './spec.js';

type SceneSolid=NonNullable<Scene['solids']>[number];

const castors=/(?<!\p{L})(?:кол[её]с\p{L}*|ролик\p{L}*|cast[eo]rs?|wheels?)(?!\p{L})/iu;
const edit=/замени|измени|переделай|исправь|сделай|уточни|подгони|(?:replace|update|match|refine)/iu;
const picture=/фото|сним|крупн\p{L}*\s+план|как\s+(?:здесь|тут|на\s+карточке)|референс|заводск\p{L}*\s+карт|(?:photo|image|close.?up|datasheet)/iu;

export function requestsCasterPhotoEdit(text:string) {
  return castors.test(text)&&edit.test(text)&&picture.test(text)&&!/^(?:где|какие|сколько|как\s+устроен)/iu.test(text.trim());
}

function unrelatedChange(text:string) {
  return text.split(/[.!?;\n]|,\s*|\s+и\s+(?=(?:исправь|замени|убери|добавь|измени|перекрась|сделай)(?!\p{L}))/iu)
    .some(line=>/(?<!не\s)(?:замени|измени|добавь|сними|убери|перекрась|сделай|уменьши|увеличь)\s+[^.!?;]{0,26}(?:шкаф|корпус|фасад|полк|ящик|двер|ручк|цвет\s+корпуса)/iu.test(line)&&
      !castors.test(line)&&!/(?:без\s+изменений|не\s+трогай)/iu.test(line));
}

function requestsCasterPlacement(text:string) {
  return /ракурс|положени|расположени|посадк|монтажн\p{L}*\s+ос|направлени\p{L}*\s+поворот|\b(?:viewpoint|placement|position|swivel angle)\b/iu.test(text)
    && !casterDiameter(text) && !plateFromText(text);
}

function casterMounts(spec:WebSpec,scene:Scene) {
  const candidates=new Map<string,{id:string;plate:SceneSolid;wheels:SceneSolid[]}[]>();
  for(const group of spec.groups??[]){
    if(!group.moduleId)continue;
    const parts=(scene.solids??[]).filter(part=>part.groupId===group.id&&part.role==='hardware_proxy');
    if(parts.length!==(scene.solids??[]).filter(part=>part.groupId===group.id).length)continue;
    const wheels=parts.filter(part=>part.materialId==='component-caster-tread');
    const plates=parts.filter(part=>/^Монтажная пластина роликовой опоры/u.test(part.name));
    const footprint=spec.panels.some(panel=>panel.groupId===group.id)||(scene.motions??[]).some(motion=>motion.tracks.some(track=>
      parts.some(part=>track.partIds.includes(part.id))));
    if(wheels.length!==2||plates.length!==1||footprint)continue;
    const prior=candidates.get(group.moduleId)??[];
    prior.push({id:group.id,plate:plates[0],wheels});candidates.set(group.moduleId,prior);
  }
  const complete=[...candidates].filter(([,groups])=>groups.length===4);
  if(complete.length!==1||candidates.size!==1)return;
  const [owner,groups]=complete[0],module=spec.modules.find(item=>item.id===owner);
  const bottom=scene.panels.filter(part=>part.moduleId===owner&&part.role==='bottom');
  if(!module||!bottom.length)return;
  const floor=Math.min(...groups.flatMap(group=>group.wheels.map(part=>part.min[1])));
  const lift=Math.min(...bottom.map(part=>part.min[1]))-floor;
  if(floor<-.01||lift<30||lift>150||groups.some(group=>Math.abs(group.plate.max[1]-floor-lift)>.1))return;
  const yaw=yawMatrix(module.yaw),toLocal=(point:Vec3)=>rotateY(point,{c:yaw.c,s:-yaw.s});
  const pivots=groups.map(group=>{
    const plate=group.plate;
    const [x,,z]=toLocal([(plate.min[0]+plate.max[0])/2-module.x,0,(plate.min[2]+plate.max[2])/2-module.z]);
    const axis=new Vector3(0,0,1).applyQuaternion(new Quaternion(...group.wheels[0].frame.rotation));
    const normal=toLocal([axis.x,axis.y,axis.z]);
    const angle=Math.atan2(normal[2],normal[0])*180/Math.PI;
    return {pivot:[x,z] as Vec2,angle};
  }).sort((a,b)=>a.pivot[1]-b.pivot[1]);
  const front=pivots.slice(0,2).sort((a,b)=>a.pivot[0]-b.pivot[0]),rear=pivots.slice(2).sort((a,b)=>a.pivot[0]-b.pivot[0]);
  const shape={ width:module.width, height:module.height, depth:module.depth, lift };
  const side=scene.panels.find(panel=>panel.moduleId===owner&&panel.role==='side-l');
  const stock=side&&Math.min(...side.max.map((edge,i)=>edge-side.min[i]));
  return {module,groups:new Set(groups.map(group=>group.id)),shape,front,rear,stock};
}

function labelledDimension(text:string,pattern:string) {
  const all=[...text.replaceAll('ё','е').matchAll(new RegExp(pattern+String.raw`\s*[:=]?\s*(\d+(?:[.,]\d+)?)\s*(мм|mm|см|cm)(?!\p{L})`,'giu'))];
  const values=new Set(all.map(([,number,unit])=>Number(number.replace(',','.'))*(/см|cm/iu.test(unit)?10:1)));
  return values.size===1?[...values][0]:undefined;
}

function casterDiameter(text:string) {
  const value=labelledDimension(text,String.raw`(?:диаметр\s+(?:шин\p{L}*|колес\p{L}*)|wheel\s+diameter)`) ??
    (castors.test(text)?labelledDimension(text,String.raw`(?:диаметр|diameter)`):undefined);
  const catalogue=/(?:caster|castor)\s+twin\s*[ø⌀Ø]\s*(\d+(?:[.,]\d+)?)(?!\d)/iu.exec(text);
  const known=value??(catalogue?Number(catalogue[1].replace(',','.')):undefined);
  return known!==undefined&&known>=15&&known<=160?known:undefined;
}

function plateFromText(text:string) {
  const square=[...text.matchAll(/(?:площадк\p{L}*|пластин\p{L}*|\bplate\b|\bPL\b)\s*[:=]?\s*(\d+(?:[.,]\d+)?)\s*[×xх]\s*(\d+(?:[.,]\d+)?)(?:\s*мм|\s*mm)?/giu)]
    .map(item=>[Number(item[1].replace(',','.')),Number(item[2].replace(',','.'))])
    .filter(([width,depth])=>width>=15&&width<=180&&Math.abs(width-depth)<.05).map(([width])=>width);
  const sizes=new Set(square),plateWidthMm=sizes.size===1?[...sizes][0]:undefined;
  if(!plateWidthMm)return;
  const absolute=labelledDimension(text,String.raw`(?:межосев\p{L}*(?:\s+расстояни\p{L}*)?|шаг\s+отверстий|hole\s+pitch)`);
  const catalogue=/\b(?:caster|castor)\s+twin\b/iu.test(text)&&/\bcc\s*(\d+(?:[.,]\d+)?)(?!\d)/iu.exec(text);
  const pitchMm=absolute??(catalogue?Number(catalogue[1].replace(',','.')):undefined);
  const diameterMm=labelledDimension(text,String.raw`(?:диаметр\s+отверсти\p{L}*|hole\s+diameter)`);
  // A screw label and a hole diameter are different dimensions. Keep a non-specified cut schematic.
  const plateHoles=pitchMm!==undefined&&diameterMm!==undefined?{pitchMm,diameterMm}:undefined;
  return {plateWidthMm,plateHoles};
}

function cardProfile(text:string):HoodedCaster|undefined {
  if(!/поворотн|swivel/iu.test(text)||!/кожух|hood/iu.test(text))return;
  const diameterMm=casterDiameter(text),axleSpanMm=labelledDimension(text,String.raw`(?:общая\s+)?(?:осевая\s+)?ширина\s+(?:пары|узла)|axial\s+width`);
  const treadWidthMm=labelledDimension(text,String.raw`(?:суммарная\s+)?ширина\s+(?:двух\s+)?шин|combined\s+tread\s+width`);
  const trailMm=labelledDimension(text,String.raw`вынос\s+оси|swivel\s+offset`);
  const plateWidthMm=labelledDimension(text,String.raw`(?:сторона|ширина)\s+площадки|plate\s+width`);
  const hoodOuterRadiusMm=labelledDimension(text,String.raw`(?:наружный|внешний)\s+радиус\s+кожуха|hood\s+outer\s+radius`);
  if(diameterMm===undefined||axleSpanMm===undefined||treadWidthMm===undefined||trailMm===undefined||plateWidthMm===undefined||hoodOuterRadiusMm===undefined)return;
  return {diameterMm,axleSpanMm,treadWidthMm,trailMm,plateWidthMm,hoodOuterRadiusMm};
}

function mountedReferenceIds(input:WebTurnInput) {
  const layout=input.caseworkSource?.layout,original=layout&&input.images[layout.visualImage-1];
  const ids=new Set(layout?.sources.filter(source=>source.role==='appearance'||source.role==='detail'&&
    input.images[source.image-1]?.sourceTurnId===original?.sourceTurnId).map(source=>source.image));
  if(original?.sourceTurnId)input.images.forEach((image,i)=>{
    const role=layout?.sources.find(source=>source.image===i+1)?.role;
    if(image.sourceTurnId===original.sourceTurnId&&(!role||role==='appearance'||role==='detail'))ids.add(i+1);
  });
  return ids;
}

async function installViews(input:WebTurnInput,shape:NonNullable<ReturnType<typeof casterMounts>>['shape'],stock:number|undefined,
  groups:readonly CasterViewGroup[]) {
  const mounted=new Set<CasterViewGroup>(),result:VisibleCasterView[]=[];
  const registered=new Map<CasterViewGroup,VisibleCasterView>();
  const accept=(group:CasterViewGroup,view:VisibleCasterView)=>{result.push(view);mounted.add(group);registered.set(group,view);};
  const base=input.caseworkSource;
  if(!base||base.layout.blocks.length!==1)return {views:result,mounted,registered};
  const layout=base.layout,bank=layout.blocks[0].drawerBank;
  const principal=groups.find(group=>group.members.some(item=>item.index===layout.visualImage&&!item.current));
  if(!bank||!principal)return {views:result,mounted,registered};
  const original=principal.members.find(item=>item.index===layout.visualImage)!,preferred=principal.preferred;
  const bytes=Buffer.from(preferred.image.data,'base64');
  const count=bank.seams.length+1;
  const aperture=bank.frontFit==='inset'&&stock&&stock>=8&&stock<=40&&
    (bank.facadeQuad[1][0]-bank.facadeQuad[0][0])/(bank.facadeQuad[3][1]-bank.facadeQuad[0][1])>shape.width/shape.height*.86;
  const baseline=original.fingerprint, best=preferred.fingerprint;
  const points=baseline&&best?bank.facadeQuad.map(([x,y]):Vec2=>[x*best.width/baseline.width,y*best.height/baseline.height]):bank.facadeQuad;
  const x=points.map(p=>p[0]),y=points.map(p=>p[1]);
  const l=Math.min(...x),r=Math.max(...x),t=Math.min(...y),b=Math.max(...y),w=r-l,h=b-t;
  const tile=2**Math.floor(Math.log2(Math.max(16,w*.32)));
  const outward=(n:number,finish=false)=>tile*(finish?Math.ceil(n/tile):Math.floor(n/tile));
  const search:[number,number,number,number]=[outward(l-w*.64),outward(t-h*.11),outward(r+w*.64,true),outward(b+h*.19,true)];
  const candidates=await locateDrawerNotchPlanes(bytes,search,count).catch(()=>[]);
  const sameFront=candidates.filter(quad=>{
    const approximate=quad.map(p=>p[0]);
    return Math.abs((Math.min(...approximate)+Math.max(...approximate)-l-r)/2)<=w*.14;
  });
  for(const quad of [...sameFront,points]){
    const first=await readCasterView(bytes,quad,aperture?{...shape,frontInset:stock}:shape).catch(()=>undefined);
    if(first){accept(principal,first);break;}
  }
  // Additional original photographs are considered only if the same drawer front can be located in the requested area.
  for(const group of groups){
    if(group===principal||!group.preferred.fingerprint)continue;
    const source=Buffer.from(group.preferred.image.data,'base64');
    const {width,height}=group.preferred.fingerprint;
    const sameTurn=group.members.some(item=>!item.current&&(!original.image.sourceTurnId||item.image.sourceTurnId===original.image.sourceTurnId));
    const lower=sameTurn&&/ближайш\p{L}*[^.!?]{0,40}внизу|нижн\p{L}*\s+(?:экземпляр|тумб|предмет)|\b(?:nearest|lowest)\b/iu.test(base.brief);
    const begin=lower?.52:0, end=lower?.85:1;
    const windows=await locateDrawerNotchPlanes(source,[0,height*begin,width,height*end],count).catch(()=>[]);
    for(const quad of windows){
      const view=await readCasterView(source,quad,shape).catch(()=>undefined);
      if(view){accept(group,view);break;}
    }
  }
  return {views:result,mounted,registered};
}

function need(text:string):WebTurnResult { return {kind:'clarify',execution:'local-parameters',text}; }

const placementPhoto='Профиль опор взят из сохранённой редакции. Пришлите вид установленного ролика сбоку на уровне пола. В кадре нужны стык с дном, целое колесо, линия опоры и линейка рядом с колесом.';
type MountedTarget=NonNullable<ReturnType<typeof casterMounts>>;

async function reviseMountedPlacement(input:WebTurnInput,target:MountedTarget,original:Scene,
  groups:readonly CasterViewGroup[],mounted:Awaited<ReturnType<typeof installViews>>,sources:readonly {index:number}[],
  saved:NonNullable<NonNullable<WebTurnInput['caseworkSource']>['casterRevision']>):Promise<WebTurnResult> {
  const added=groups.filter(group=>group.members.every(item=>item.current)&&group.preferred.fingerprint);
  if(!added.length)return need('Для проверки посадки нужен новый ракурс установленной опоры. '+placementPhoto);
  const previous=mounted.views.filter(view=>!added.some(group=>mounted.registered.get(group)===view));
  const fresh=new Map(added.flatMap(group=>{
    const view=mounted.registered.get(group);
    return view?[[group.preferred.index,view] as const]:[];
  }));
  let usedVision=false;
  const clarify=(text:string):WebTurnResult=>({kind:'clarify',execution:usedVision?'fast-casework':'local-parameters',text});
  const remaining=added.filter(group=>!fresh.has(group.preferred.index));
  if(remaining.length){
    usedVision=true;
    const block=input.caseworkSource?.layout.blocks[0];
    const drawers=block?.drawerBank?.seams.length;
    const located=await readNewMountedCasterPhotos(input,remaining.map(group=>group.preferred),
      {...target.shape,drawers:drawers===undefined?original.motions?.filter(motion=>motion.kind==='drawer').length??0:drawers+1});
    const gaps:string[]=[];
    const why={
        'frame':'Наружные границы выбранного корпуса на новом ракурсе не удалось привязать к исходным размерам.',
        'wheels':'Границы передних роликов на новом фото не отделяются достаточно чётко.',
        'occluded-placement':'На новом фото видны ролики, но места крепления или контакта частично закрыты.',
        'grid-placement':'На новом фото места контакта колёс с решёткой перекрыты, а крепёж скрыт под днищем.',
        'different-item':'На новом фото несколько похожих корпусов. Отметьте, к какому относится уточнение.',
        'body-cropped':'На новом фото не виден наружный периметр корпуса.',
        'casters-cropped':'На новом фото не удалось выделить обе передние опоры выбранного корпуса.',
        'not-a-mounted-view':'Это фото не даёт ракурса установленной опоры вместе с корпусом.',
        'unreadable':'По новому фото не удалось выделить привязку установленных опор.',
      };
    for(const [index,result] of located){
      if('view' in result)fresh.set(index,result.view);
      else if(!gaps.includes(why[result.reason]))gaps.push(why[result.reason]);
    }
    if(!fresh.size)return clarify((gaps[0]??'По новым снимкам положение роликов уточнить не удалось.')+' '+placementPhoto);
  }
  const profile=saved.measured.profile;
  const fit=fitMountedCastors(target.shape,profile,[target.front[0].pivot,target.front[1].pivot],[
    ...previous,...fresh.values(),
  ],true,{prior:saved.measured.frontAxles,fresh:new Set(fresh.values())});
  if(!fit)return clarify('Новый ракурс не уточнил посадку передних роликов с достаточной точностью. '+placementPhoto);
  return finishCasterRevision(input,target,original,sources,{...saved.measured,frontAxles:fit.frontAxles}, {
    appearance:new Set(fresh.keys()),execution:usedVision?'fast-casework':'local-parameters',
    text:'Уточнил положение передних роликов по новому и предыдущим ракурсам. Корпус, ящики и профиль опор сохранены.',
  });
}

function compatibleProfiles(a:HoodedCaster,b:HoodedCaster) {
  const fields=['diameterMm','axleSpanMm','plateWidthMm','trailMm','hoodOuterRadiusMm'] as const;
  return fields.every(field=>{
    const x=a[field],y=b[field];
    return x===undefined||y===undefined||Math.abs(x-y)<=Math.max(3,Math.min(x,y)*.17);
  });
}

async function casterEvidence(groups:readonly CasterViewGroup[],mounted:ReadonlySet<CasterViewGroup>,height:number,diameter?:number) {
  type Macro=NonNullable<Awaited<ReturnType<typeof readCasterCloseup>>>;
  const closeups:{bytes:Buffer;read:Macro;pixels:number}[]=[];
  const cards:{profile:ReturnType<typeof cardProfile>;plate:ReturnType<typeof plateFromText>;diameter:ReturnType<typeof casterDiameter>}[]=[];
  for(const group of groups){
    if(mounted.has(group)||!group.members.some(source=>source.current))continue;
    const source=group.preferred,bytes=Buffer.from(source.image.data,'base64');
    const read=await readCasterCloseup(bytes,height,diameter).catch(()=>undefined);
    if(read){
      const size=source.fingerprint;
      closeups.push({bytes,read,pixels:size?size.width*size.height:0});
      continue;
    }
    const text=(await recognizeWords(bytes,{mode:11}).then(ocrLines).catch(()=>[])).join('\n');
    cards.push({profile:cardProfile(text),plate:plateFromText(text),diameter:casterDiameter(text)});
  }
  const macros=closeups.sort((a,b)=>b.read.views-a.read.views||b.pixels-a.pixels);
  return {macros,cards};
}

/** Replace the mounted hardware on the existing revision. The cabinet itself comes from the published CAD. */
export async function editPhotoCasters(input:WebTurnInput):Promise<WebTurnResult|undefined> {
  if(!input.current||!requestsCasterPhotoEdit(input.text))return;
  if(unrelatedChange(input.text))return need('По этому фото могу заменить роликовые опоры. Уточните отдельно изменение корпуса, фасада или наполнения.');
  if(/(?:только\s+)?(?:одн[уо]|лев\p{L}*|прав\p{L}*)\s+(?:(?:передн|задн)\p{L}*\s+)?(?:ролик\p{L}*|кол[её]с\p{L}*|опор\p{L}*)/iu.test(input.text))
    return need('Эта правка заменяет комплект опор. Если нужна одна опора, уточните её место на модели.');
  const sources=input.images.map((image,index)=>({image,index:index+1})).filter(({image})=>image.source==='current'||
    image.source===undefined&&!input.images.some(other=>other.source==='current'));
  const saved=input.caseworkSource?.casterRevision;
  const positionOnly=!!saved&&requestsCasterPlacement(input.text);
  if(!sources.length)return need(positionOnly?placementPhoto:
    'Приложите крупный план одной роликовой опоры, чтобы были видны колесо, кожух и площадка крепления.');
  const original=compileScene(input.current), target=casterMounts(input.current,original);
  if(!target)return need('Уточните, у какого корпуса заменить опоры. Для этой правки нужен корпус с четырьмя размеченными роликовыми опорами.');
  input.onActivity?.({stage:'detail',title:positionOnly?'Сверяю новый установочный ракурс и сохранённые ролики':
    'Измеряю опору по крупному плану и проверяю основание корпуса'});
  const requestedDiameter=casterDiameter(input.text);
  const groups=await groupCasterPhotos(input.images,mountedReferenceIds(input),new Set(sources.map(source=>source.index)));
  const mounted=await installViews(input,target.shape,target.stock,groups);
  if(positionOnly&&saved.moduleId===target.module.id)return reviseMountedPlacement(input,target,original,groups,mounted,sources,saved);
  const freshMounted=[...mounted.mounted].some(group=>group.members.some(source=>source.current));
  const {macros,cards}=await casterEvidence(groups,mounted.mounted,target.shape.lift,requestedDiameter);
  const exact=cards.flatMap(card=>card.profile?[card.profile]:[]);
  const diameters=new Set(cards.flatMap(card=>card.diameter?[card.diameter]:[]));
  const literalPlate=plateFromText(input.text);
  const documentPlates=cards.flatMap(card=>card.plate?[card.plate]:[]);
  const clearPlate=documentPlates.find(plate=>plate.plateHoles)??documentPlates[0];
  if(exact.length>1&&exact.some(profile=>!compatibleProfiles(exact[0],profile))||
    requestedDiameter===undefined&&diameters.size>1||!literalPlate&&clearPlate&&documentPlates.some(plate=>
      plate.plateWidthMm!==clearPlate.plateWidthMm||plate.plateHoles&&clearPlate.plateHoles&&
        (plate.plateHoles.pitchMm!==clearPlate.plateHoles.pitchMm||plate.plateHoles.diameterMm!==clearPlate.plateHoles.diameterMm)))
    return need('В приложенных карточках указаны разные размеры опоры. Уточните, какая карточка относится к нужному ролику.');
  if(!exact.length&&macros.length>1&&macros.some(item=>!compatibleProfiles(macros[0].read.profile,item.read.profile)))
    return need('На крупных планах получились разные конструкции роликов. Укажите нужную опору или приложите её монтажную карточку.');
  const active=macros[0],declaredDiameter=requestedDiameter??[...diameters][0];
  let profile=exact[0]??active?.read.profile,knownDiameter=Boolean(exact.length||requestedDiameter!==undefined);
  let cardOnly=false;
  const factoryPlate=literalPlate??clearPlate;
  if(active&&!knownDiameter&&declaredDiameter){
    const known=await readCasterCloseup(active.bytes,target.shape.lift,declaredDiameter).catch(()=>undefined);
    if(known){profile=known.profile;knownDiameter=true;}
  }
  if(!profile&&saved?.moduleId===target.module.id&&(freshMounted||declaredDiameter||factoryPlate)){
    profile={...saved.measured.profile,...(declaredDiameter&&{diameterMm:declaredDiameter})};
    knownDiameter=Boolean(declaredDiameter);cardOnly=!freshMounted;
  }
  if(!profile)return need('По приложению не удалось уверенно измерить ролик и его площадку. Приложите целый узел на светлом фоне или заводской чертёж с размерами.');
  if(factoryPlate)profile={...profile,plateWidthMm:factoryPlate.plateWidthMm,
    ...(factoryPlate.plateHoles&&{plateHoles:factoryPlate.plateHoles})};
  const pivots=[target.front[0].pivot,target.front[1].pivot] as const;
  const views=cardOnly?[]:mounted.views;
  const fit=fitMountedCastors(target.shape,profile,pivots,views,knownDiameter);
  const front:MeasuredCasterFit['frontAxles']=fit?.frontAxles??[
    axleAtPivot(pivots[0],target.front[0].angle,profile.trailMm),axleAtPivot(pivots[1],target.front[1].angle,profile.trailMm),
  ];
  const measured:MeasuredCasterFit={profile:fit?.profile??profile,frontAxles:front,basis:'photo',
    rearPivots:[target.rear[0].pivot,target.rear[1].pivot],
    rearDirections:input.caseworkSource?.casterRevision?[target.rear[0].angle,target.rear[1].angle]:[90,-90]};
  return finishCasterRevision(input,target,original,sources,measured,{
    execution:'local-parameters',
    text:(cardOnly?'Уточнил размеры четырёх опор по заводской карточке.':'Заменил четыре поворотные опоры по крупному плану.')+
      ' Корпус, ящики и фасады сохранены. '+
      (fit?'Посадку передних опор уточнил по исходным видам.':'Площадки оставил на прежних местах. Положение колёс принято для эскиза.'),
  });
}

function finishCasterRevision(input:WebTurnInput,target:MountedTarget,original:Scene,sources:readonly {index:number}[],
  measured:MeasuredCasterFit,reply:{execution:'local-parameters'|'fast-casework';text:string;appearance?:ReadonlySet<number>}):WebTurnResult {
  const current=input.current!;
  const clarify=(text:string):WebTurnResult=>({kind:'clarify',text,execution:reply.execution});
  const beforeParts=(current.solids??[]).filter(part=>target.groups.has(part.groupId??''));
  const otherParts=(current.solids??[]).filter(part=>!target.groups.has(part.groupId??''));
  const untouched={...current,solids:otherParts,groups:current.groups?.filter(group=>!target.groups.has(group.id)),
    assumptions:current.assumptions.filter(note=>!note.startsWith('Роликовые опоры показаны по месту.')&&
      !note.startsWith('Передние ролики размещены по заданным осям.')&&!note.startsWith('Чертёж роликовых опор составлен по крупному плану.'))};
  let spec:WebSpec;
  try{spec=addPhotoCasters(untouched,compileScene(untouched),[{moduleId:target.module.id,height:target.shape.lift,measured}]);}
  catch(error){return clarify('Эта опора не помещается в сохранённом основании. '+(error instanceof Error?error.message:'Нужна схема крепления.'));}
  const updated=compileScene(spec),unaffected=(scene:Scene)=>(scene.solids??[]).filter(part=>!target.groups.has(part.groupId??''));
  if(!isDeepStrictEqual(updated.panels,original.panels)||!isDeepStrictEqual(updated.motions,original.motions)||
    !isDeepStrictEqual(updated.modules,original.modules)||!isDeepStrictEqual(unaffected(updated),unaffected(original)))
    return clarify('Замена опор затрагивает сохранённую сборку. Проверьте крепление, прежде чем выпускать новую редакцию.');
  if(input.previousScene&&(!isDeepStrictEqual(input.previousScene.panels,updated.panels)||
    !isDeepStrictEqual(input.previousScene.motions,updated.motions)||!isDeepStrictEqual(unaffected(input.previousScene),unaffected(updated))))
    return clarify('Эта редакция использует другую сборку корпуса. Сохраните исходную модель перед заменой опор.');
  const normalizedHardware=(parts:typeof spec.solids)=>JSON.stringify(parts,(_,value)=>typeof value==='number'?Math.round(value*1e6)/1e6:value);
  if(normalizedHardware(spec.solids?.slice(otherParts.length))===normalizedHardware(beforeParts))
    return {kind:'answer',execution:reply.execution,text:'В текущей редакции уже стоят такие опоры.'};
  const base=input.caseworkSource;
  const caseworkSource=base&&{...base,layout:{...base.layout,sources:[...base.layout.sources,
    ...sources.filter(item=>!base.layout.sources.some(old=>old.image===item.index)).map(item=>({
      image:item.index,role:reply.appearance?.has(item.index)?'appearance' as const:'detail' as const,
    }))]},
    casterRevision:{moduleId:target.module.id,height:target.shape.lift,measured}};
  return {kind:'propose',spec,caseworkSource,preservedEnvelope:true,execution:reply.execution,text:reply.text};
}
