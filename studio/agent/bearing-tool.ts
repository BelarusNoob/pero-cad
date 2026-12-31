import type {AgentTool} from '@earendil-works/pi-agent-core';
import {arr,num,obj,oneOf,opt,str} from '@earendil-works/pi-schema';
import {createHash} from 'node:crypto';
import type {Frame} from '../../packages/web-model/src/spec.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {nativeChild,nativeProperties,nativeValue,readNativePreviewModel,type NativeNode}
  from '../../packages/web-model/src/native-artifact.js';
import {mountMarker} from '../../packages/web-model/src/b3d-mount-import.js';
import {createFastenerCatalog,readFastenerCatalogReference} from '../../packages/web-model/src/b3d-fastener-catalog.js';
import {multiplyRotation,unitQuaternion} from '../../packages/web-model/src/frames.js';
import {readJointLayout,StudioJointError,inverse,minus,vector} from '../kernel/joint-native-layout.js';
import {auditBoring} from '../kernel/boring-audit.js';
import {bearingPlacement,measureBearing} from '../kernel/bearing-placement.js';
import {readHardware,type HardwareCatalog} from '../library/hardware-catalog.js';
import {bearingEdges,bearingReport,type BearingReport} from './bearing-report.js';
import type {MountItem} from './archive.js';
import type {MountMemory} from './mount-memory.js';
import type {Workspace} from './workspace.js';

function groups(root:NativeNode){
  const found=new Map<number,NativeNode[]>();
  function visit(n:NativeNode){
    if(mountMarker(n)){
      const id=Number(nativeProperties(n).get('PERO_MOUNT_ID'));
      const members=found.get(id)??[];
      members.push(n);found.set(id,members);
      return;
    }
    nativeChild(n,'Objs')?.children.forEach(visit);
  }
  root.children.forEach(visit);
  // Идентификаторы выдаются последовательно при установке. Ранее
  // в дереве уже могут находиться ветви направляющих.
  return Array.from(found.entries()).sort(([a],[b])=>a-b).map(([,nodes])=>nodes);
}

// Измеряем по фактическому креплению из файла, в том числе из редакции,
// где агент ещё назначал смещения от центра боковины. Один FastID или
// совпадение диаметра для определения рабочей части недостаточны.
export async function inspectBearings(b3d:Buffer,items:MountItem[],catalog:HardwareCatalog,
  target?:string,keys?:readonly string[]):Promise<BearingReport>{
  const {nativeMeshes}=importB3dWithNativeMeshes(b3d,'assembly.b3d');
  const {model,furnitureList}=readNativePreviewModel(b3d);
  if(!furnitureList)throw Error('Не удалось прочитать каталог установки.');
  const layout=readJointLayout(model,furnitureList);
  if(target!==undefined&&!layout.panels.has(target))throw Error('Уточните ID поддерживаемой плиты.');
  const catalogEntry=createFastenerCatalog(furnitureList);
  const mounted=groups(model).slice(-items.length);
  const meshes=new Map(nativeMeshes.map(p=>[p.id,p]));
  const audit=auditBoring(b3d);
  const holes=new Map(audit.holes.map(h=>[h.ownerId,h]));
  const rows:BearingReport['rows']=[],notes:string[]=[];
  const selected=new Set(keys);
  const cards=new Map(catalog.templates.map(c=>[c.id,c]));
  const sources=new Map<string,Awaited<ReturnType<typeof readHardware>>>();
  for(const [i,item] of items.entries()){
    if(keys?.length&&!selected.has(item.key))continue;
    const goal=target??item.bearing?.panel;
    if(!goal)continue;
    const card=cards.get(item.id),profile=card?.installation?.bearing;
    if(!card||!profile){
      if(item.bearing||selected.has(item.key))throw Error('Для этой позиции нет подтверждённого профиля опирания.');
      continue;
    }
    selected.delete(item.key);
    const invalid=()=>new StudioJointError(i,'Не удалось связать профиль опоры с её телом и сверлением в B3D.');
    if(mounted.length!==items.length||mounted[i].length!==1)throw invalid();
    const [branch]=mounted[i],meta=nativeProperties(branch),nodes=nativeChild(branch,'Objs')?.children;
    if(meta.get('PERO_MOUNT_MAKER')!==card.maker||meta.get('PERO_MOUNT_ARTICLE')!==card.article||
       card.article!==item.article||card.maker!==item.maker||nodes?.length!==1||nativeValue(nodes[0],'Type')!==3001)
      throw invalid();
    const uid=Number(nativeValue(nodes[0],'ID'));
    const fastId=readFastenerCatalogReference(nodes[0],nativeValue(branch,'Type'));
    const record=catalogEntry(fastId);
    const mesh=meshes.get('b3d-'+uid),h=holes.get(uid);
    const definition=sources.get(item.id)??await readHardware(catalog,item.id);
    sources.set(item.id,definition);
    const [part]=definition.parts;
    const data=nativeValue(record?.node,'TriData');
    if(!mesh||!Buffer.isBuffer(data)||part.type!==3001||part.record.TriData!==data.toString('base64')||
       h?.status!=='matched'||h.fastId!==fastId||h.holeIndex!==0||h.sourceId!==item.panel||
       h.panelId!==layout.panels.get(item.panel)?.uid||Math.abs(h.diameterMm-part.record.Holes[0].Radius*2)>1e-6||
       Math.abs(h.depthMm-part.record.Holes[0].Depth)>1e-6||h.drillMode!==part.record.Holes[0].DrillMode)throw invalid();
    const rotation=unitQuaternion(multiplyRotation(mesh.frame.rotation,inverse(part.rotation)),'Опора');
    const surface:Frame={rotation,origin:minus(mesh.frame.origin,vector(rotation,part.origin))};
    if(Math.hypot(...minus(surface.origin,h.entry))>1e-6||
       Math.hypot(...minus(vector(rotation,[0,0,-1]),h.direction))>1e-6)throw invalid();
    try{
      const measured=measureBearing(layout,item.panel,profile,goal,surface,i);
      if(!target&&!measured.seated)throw invalid();
      rows.push({key:item.key,...measured});
    }catch(error){
      if(!target||!(error instanceof StudioJointError))throw error;
      notes.push(error.message);
    }
  }
  if(selected.size)throw Error('Сверьте ключи опор с hardware_catalog.');
  if(!rows.length&&!notes.length)notes.push('В этой сборке нет измеренных опор с подтверждённым профилем.');
  return bearingReport(rows,notes);
}

const spec=obj({key:str(),id:str(),panel:str({description:'ID вертикальной плиты для установки'}),
  edge:oneOf([...bearingEdges]),offsetMm:num()});
const parameters=obj({panel:str({description:'ID поддерживаемой плиты'}),sha256:opt(str()),
  keys:opt(arr(str(),{description:'Измерять только эти существующие установки'})),placements:opt(arr(spec))});

export function bearingPlanner(space:Workspace,catalog:HardwareCatalog,memory?:MountMemory):AgentTool<typeof parameters>{
  return {name:'plan_support',label:'Проверка опирания панели',parameters,replay:'safe',
    description:'Укажи panel съёмной горизонтальной плиты. Измерь показанный B3D, в том числе старые опоры. Зазор gapMm положителен при просвете, overlapMm — рабочая длина под плитой. При нескольких уровнях выбери нужные keys. Для расчёта передай placements с ключом, ID карты, ID стойки panel, краем полки edge и отступом offsetMm. Верну назначения для mount_hardware без отсчёта от стойки. Не меняет изделие.',
    execute:async(_id,{panel,keys,placements=[],sha256},signal)=>{
      signal?.throwIfAborted();
      const current=space.current;
      if(!current)throw Error('Сначала постройте изделие.');
      const shown=memory?.display(current)?.file;
      const hash=shown?.sha256??current.artifact.hashes.b3d;
      if(sha256!==undefined&&sha256!==hash)throw Error('Файл изменился. Откройте актуальную сборку.');
      if(createHash('sha256').update(current.artifact.b3d).digest('hex')!==current.artifact.hashes.b3d)
        throw Error('Не удалось подтвердить исходную редакцию.');
      await catalog.recheck();
      const {model,furnitureList}=readNativePreviewModel(current.artifact.b3d);
      const layout=readJointLayout(model,furnitureList!);
      if(!layout.panels.has(panel))throw Error('Уточните ID поддерживаемой плиты.');
      // Охват известен до попытки измерить опоры. Ошибка одной карты
      // не должна превращать оставшиеся успешные строки в полную проверку.
      const supported=new Set(catalog.templates.filter(c=>c.installation?.bearing).map(c=>c.id));
      const measuredKeys=shown&&'hardware'in shown?
        (keys?.length?[...keys]:shown.hardware.items.filter(item=>supported.has(item.id)).map(item=>item.key)):undefined;
      const measured=shown&&'hardware'in shown?await inspectBearings(shown.b3d,shown.hardware.items,catalog,panel,keys):undefined;
      const rows:BearingReport['rows']=[];
      const used=new Set<string>();
      const plan=placements.map(({id,key,panel:host,edge,offsetMm},index)=>{
        if(!key.trim()||used.has(key))throw Error('Укажите разные ключи установок.');
        used.add(key);
        const card=catalog.templates.find(t=>t.id===id);
        const profile=card?.installation?.bearing;
        const wall=layout.panels.get(host);
        if(!profile||!wall||!card||!('thicknessMm'in card.fit))
          throw Error('Укажите карту с профилем опоры и ID вертикальной плиты.');
        if(Math.abs(Number(nativeValue(wall.node,'Thick'))-card.fit.thicknessMm)>1e-6)
          throw Error('Толщина плиты отличается от подтверждённой в карте опоры.');
        const bearing={panel,edge,offsetMm};
        const frame=bearingPlacement(layout,host,profile,bearing,index);
        rows.push({key,...measureBearing(layout,host,profile,panel,frame,index)});
        return {key,id,panel:host,bearing};
      });
      signal?.throwIfAborted();
      const data={revisionId:current.id,sha256:hash,releaseAllowed:false,measured,measuredKeys,placements:plan,
        ...(plan.length&&{planned:bearingReport(rows)}),
        note:'В measured показана существующая сборка. planned и placements описывают предложение. Проверяй обе стороны и независимые ряды по отдельности.'};
      return {content:[{type:'text',text:JSON.stringify(data)}],details:undefined};
    }};
}
