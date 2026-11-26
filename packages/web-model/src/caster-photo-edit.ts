import { isDeepStrictEqual } from 'node:util';
import { rotateY, yawMatrix } from '@bazis/geometry';
import { Quaternion, Vector3 } from 'three';
import { readCasterCloseup } from './caster-closeup.js';
import { axleAtPivot, fitMountedCastors } from './caster-mounted-fit.js';
import { readCasterView, type VisibleCasterView } from './caster-mounted-view.js';
import { locateDrawerNotchPlanes } from './casework-drawer-bank-optics.js';
import { ocrLines, recognizeWords } from './local-ocr.js';
import { addPhotoCasters, type MeasuredCasterFit } from './photo-casters.js';
import type { HoodedCaster } from './photo-caster-profile.js';
import type { WebTurnInput, WebTurnResult } from './planner.js';
import { compileScene } from './scene.js';
import type { Scene, Vec2, Vec3, WebSpec } from './spec.js';
import sharp from 'sharp';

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
  const value=labelledDimension(text,String.raw`(?:диаметр\s+(?:шин\p{L}*|колес\p{L}*)|wheel\s+diameter)`);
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

async function installViews(input:WebTurnInput,shape:NonNullable<ReturnType<typeof casterMounts>>['shape'],stock?:number) {
  const base=input.caseworkSource;
  if(!base||base.layout.blocks.length!==1)return [];
  const layout=base.layout,bank=layout.blocks[0].drawerBank;
  const original=input.images[layout.visualImage-1];
  if(!bank||!original||original.source==='current')return [];
  const bytes=Buffer.from(original.data,'base64');
  const aperture=bank.frontFit==='inset'&&stock&&stock>=8&&stock<=40&&
    (bank.facadeQuad[1][0]-bank.facadeQuad[0][0])/(bank.facadeQuad[3][1]-bank.facadeQuad[0][1])>shape.width/shape.height*.86;
  const first=await readCasterView(bytes,bank.facadeQuad,aperture?{...shape,frontInset:stock}:shape).catch(()=>undefined);
  const result:VisibleCasterView[]=first?[first]:[];
  const count=bank.seams.length+1;
  // Additional original photographs are considered only if the same drawer front can be located in the requested area.
  const originals=layout.sources.filter(source=>source.role==='appearance'&&source.image!==layout.visualImage)
    .map(source=>input.images[source.image-1]).filter(image=>image&&image.source!=='current').slice(0,2);
  for(const photo of originals){
    const source=Buffer.from(photo.data,'base64');
    const {width,height}=await sharp(source).metadata();
    const lower=/ближайш\p{L}*[^.!?]{0,40}внизу|нижн\p{L}*\s+(?:экземпляр|тумб|предмет)|\b(?:nearest|lowest)\b/iu.test(base.brief);
    const begin=lower?.52:0, end=lower?.85:1;
    const windows=await locateDrawerNotchPlanes(source,[0,height*begin,width,height*end],count).catch(()=>[]);
    for(const quad of windows){
      const view=await readCasterView(source,quad,shape).catch(()=>undefined);
      if(view){result.push(view);break;}
    }
  }
  return result;
}

function need(text:string):WebTurnResult { return {kind:'clarify',execution:'local-parameters',text}; }

/** Replace the mounted hardware on the existing revision. The cabinet itself comes from the published CAD. */
export async function editPhotoCasters(input:WebTurnInput):Promise<WebTurnResult|undefined> {
  if(!input.current||!requestsCasterPhotoEdit(input.text))return;
  if(unrelatedChange(input.text))return need('По этому фото могу заменить роликовые опоры. Уточните отдельно изменение корпуса, фасада или наполнения.');
  if(/(?:только\s+)?(?:одн[уо]|лев\p{L}*|прав\p{L}*)\s+(?:(?:передн|задн)\p{L}*\s+)?(?:ролик\p{L}*|кол[её]с\p{L}*|опор\p{L}*)/iu.test(input.text))
    return need('Эта правка заменяет комплект опор. Если нужна одна опора, уточните её место на модели.');
  const sources=input.images.map((image,index)=>({image,index:index+1})).filter(({image})=>image.source==='current'||
    image.source===undefined&&!input.images.some(other=>other.source==='current'));
  if(!sources.length)return need('Приложите крупный план одной роликовой опоры, чтобы были видны колесо, кожух и площадка крепления.');
  if(sources.length>3)return need('Укажите, на каком из новых снимков показана нужная опора.');
  const original=compileScene(input.current), target=casterMounts(input.current,original);
  if(!target)return need('Уточните, у какого корпуса заменить опоры. Для этой правки нужен корпус с четырьмя размеченными роликовыми опорами.');
  input.onActivity?.({stage:'detail',title:'Измеряю опору по крупному плану и проверяю основание корпуса'});
  const fresh=sources.map(image=>({...image,bytes:Buffer.from(image.image.data,'base64')}));
  const plate=await Promise.all(fresh.map(async item=>({item,read:await readCasterCloseup(item.bytes,target.shape.lift,casterDiameter(input.text)).catch(()=>undefined)})));
  let active=plate.find(item=>item.read);
  let profile=active?.read?.profile,knownDiameter=casterDiameter(input.text)!==undefined;
  let factoryPlate=plateFromText(input.text);
  if(!profile||fresh.length>1){
    for(const item of fresh){
      if(item.index===active?.item.index)continue;
      const lines=await recognizeWords(item.bytes,{mode:11}).then(ocrLines).catch(()=>[]);
      const text=lines.join('\n'), d=casterDiameter(text);
      factoryPlate??=plateFromText(text);
      const exact=cardProfile(text);
      if(exact){active={item,read:{profile:exact,views:0}};profile=exact;knownDiameter=true;break;}
      if(d&&active){
        const known=await readCasterCloseup(active.item.bytes,target.shape.lift,d).catch(()=>undefined);
        if(known){profile=known.profile;knownDiameter=true;break;}
      }
    }
  }
  if(!profile||!active)return need('По приложению не удалось уверенно измерить ролик и его площадку. Приложите целый узел на светлом фоне или заводской чертёж с размерами.');
  if(factoryPlate)profile={...profile,plateWidthMm:factoryPlate.plateWidthMm,
    ...(factoryPlate.plateHoles&&{plateHoles:factoryPlate.plateHoles})};
  const pivots=[target.front[0].pivot,target.front[1].pivot] as const;
  const views=await installViews(input,target.shape,target.stock);
  const fit=fitMountedCastors(target.shape,profile,pivots,views,knownDiameter);
  const front:MeasuredCasterFit['frontAxles']=fit?.frontAxles??[
    axleAtPivot(pivots[0],target.front[0].angle,profile.trailMm),axleAtPivot(pivots[1],target.front[1].angle,profile.trailMm),
  ];
  const measured:MeasuredCasterFit={profile:fit?.profile??profile,frontAxles:front,basis:'photo',
    rearPivots:[target.rear[0].pivot,target.rear[1].pivot],
    rearDirections:input.caseworkSource?.casterRevision?[target.rear[0].angle,target.rear[1].angle]:[90,-90]};
  const beforeParts=(input.current.solids??[]).filter(part=>target.groups.has(part.groupId??''));
  const otherParts=(input.current.solids??[]).filter(part=>!target.groups.has(part.groupId??''));
  const untouched={...input.current,solids:otherParts,groups:input.current.groups?.filter(group=>!target.groups.has(group.id)),
    assumptions:input.current.assumptions.filter(note=>!note.startsWith('Роликовые опоры показаны по месту.')&&
      !note.startsWith('Передние ролики размещены по заданным осям.')&&!note.startsWith('Чертёж роликовых опор составлен по крупному плану.'))};
  let spec:WebSpec;
  try{spec=addPhotoCasters(untouched,compileScene(untouched),[{moduleId:target.module.id,height:target.shape.lift,measured}]);}
  catch(error){return need('Эта опора не помещается в сохранённом основании. '+(error instanceof Error?error.message:'Нужна схема крепления.'));}
  const updated=compileScene(spec),unaffected=(scene:Scene)=>(scene.solids??[]).filter(part=>!target.groups.has(part.groupId??''));
  if(!isDeepStrictEqual(updated.panels,original.panels)||!isDeepStrictEqual(updated.motions,original.motions)||
    !isDeepStrictEqual(updated.modules,original.modules)||!isDeepStrictEqual(unaffected(updated),unaffected(original)))
    return need('Замена опор затрагивает сохранённую сборку. Проверьте крепление, прежде чем выпускать новую редакцию.');
  if(input.previousScene&&(!isDeepStrictEqual(input.previousScene.panels,updated.panels)||
    !isDeepStrictEqual(input.previousScene.motions,updated.motions)||!isDeepStrictEqual(unaffected(input.previousScene),unaffected(updated))))
    return need('Эта редакция использует другую сборку корпуса. Сохраните исходную модель перед заменой опор.');
  const normalizedHardware=(parts:typeof spec.solids)=>JSON.stringify(parts,(_,value)=>typeof value==='number'?Math.round(value*1e6)/1e6:value);
  if(normalizedHardware(spec.solids?.slice(otherParts.length))===normalizedHardware(beforeParts))
    return {kind:'answer',execution:'local-parameters',text:'В текущей редакции уже стоят такие опоры.'};
  const base=input.caseworkSource;
  const caseworkSource=base&&{...base,layout:{...base.layout,sources:[...base.layout.sources,
    ...sources.filter(item=>!base.layout.sources.some(old=>old.image===item.index)).map(item=>({image:item.index,role:'detail' as const}))]},
    casterRevision:{moduleId:target.module.id,height:target.shape.lift,measured}};
  return {kind:'propose',spec,caseworkSource,preservedEnvelope:true,execution:'local-parameters',
    text:'Заменил четыре поворотные опоры по крупному плану. Корпус, ящики и фасады сохранены. '+
      (fit?'Посадку передних опор уточнил по исходным видам.':'Площадки оставил на прежних местах. Положение колёс принято для эскиза.')};
}
