import {isDeepStrictEqual} from 'node:util';
import {mountMarker} from '../../packages/web-model/src/b3d-mount-import.js';
import {nativeChild,nativeProperties,nativeValue,readNativePreviewModel,type NativeNode}
  from '../../packages/web-model/src/native-artifact.js';
import {readJointLayout} from '../kernel/joint-native-layout.js';
import {adaptThrough} from '../kernel/through-fit.js';
import {readHardware,type HardwareCatalog,type HardwareDefinition} from '../library/hardware-catalog.js';
import type {HardwareTrial} from './archive.js';
import type {Placement} from './hardware-request.js';

export type ThroughOwner={
  key:string;part:number;sourceId:string;panelId:number;fastId:number;axes:number;depth:number;diameter:number;
};

function ensure(ok:unknown):asserts ok{
  if(!ok)throw Error('Не подтверждён перенос сквозных каналов между сборками.');
}

// Установщик присваивает группам последовательные ID. Старшие группы —
// назначения на пластях, перед ними могут стоять направляющие ящиков.
function layout(file:HardwareTrial){
  const {model,furnitureList}=readNativePreviewModel(file.b3d);
  ensure(furnitureList);
  const {panels}=readJointLayout(model,furnitureList);
  const groups=new Map<number,NativeNode[]>();
  function visit(n:NativeNode){
    if(mountMarker(n)){
      const id=Number(nativeProperties(n).get('PERO_MOUNT_ID'));
      const members=groups.get(id)??[];
      members.push(n);
      groups.set(id,members);
    }else nativeChild(n,'Objs')?.children.forEach(visit);
  }
  model.children.forEach(visit);
  const entries=[...groups].sort(([a],[b])=>a-b).slice(-file.hardware.items.length);
  ensure(entries.length===file.hardware.items.length);
  return {file,entries,panels,owners:new Map<number,ThroughOwner>()};
}

// Обе сборки уже воспроизведены на проверенных назначениях. Не снимаем
// сравнение ведомости целиком: заново выводим допустимую разницу именно
// этих позиций из каталога, с фактической толщиной каждой панели в B3D.
export async function throughTransfer(before:HardwareTrial,after:HardwareTrial,placements:Placement[],catalog:HardwareCatalog){
  const old=layout(before),fresh=layout(after);
  const definitions=new Map<string,HardwareDefinition>(),fits=new Map<string,ReturnType<typeof adaptThrough>>();
  const cards=new Map(catalog.templates.map(c=>[c.id,c]));
  ensure(before.hardware.axes===after.hardware.axes&&[old,fresh].every(s=>s.entries.length===placements.length));
  for(const [index,site] of placements.entries()){
    if(isDeepStrictEqual(before.hardware.items[index],after.hardware.items[index]))continue;
    const card=cards.get(site.id),profile=card?.installation?.through;
    ensure(card&&profile&&'side'in site&&'thicknessMm'in card.fit);
    const definition=definitions.get(card.id)??await readHardware(catalog,card.id);
    definitions.set(card.id,definition);
    const depths=new Set<number>();
    for(const state of [old,fresh]){
      const target=state.panels.get(site.panel);
      ensure(target);
      const depth=nativeValue(target.node,'Thick');
      ensure(typeof depth==='number'&&Number.isFinite(depth)&&depth>0);
      depths.add(depth);
      const key=JSON.stringify([card.id,depth,site.screwVariant]);
      const fit=fits.get(key)??adaptThrough(definition,profile,depth,site.screwVariant);
      fits.set(key,fit);
      const catalogParts=fit.catalogParts??card.catalogParts;
      const item=state.file.hardware.items[index];
      ensure(isDeepStrictEqual(item,{id:card.id,key:site.key,panel:site.panel,title:card.title,
        maker:card.maker,article:card.article,axes:card.axes,...(catalogParts&&{catalogParts}),
        ...(fit.through&&{through:fit.through})}));
      const [groupId,group]=state.entries[index];
      ensure(group.length===1&&nativeValue(group[0],'ID')===groupId);
      const props=nativeProperties(group[0]);
      const parts=nativeChild(group[0],'Objs')?.children;
      ensure(props.get('PERO_MOUNT_MAKER')===card.maker&&props.get('PERO_MOUNT_ARTICLE')===card.article&&
        parts?.length===fit.definition.parts.length);
      let axes=0;
      for(const [i,p] of fit.definition.parts.entries()){
        const n=parts[i];
        ensure(p.type===3001&&nativeValue(n,'Type')===3001&&nativeValue(n,'Name')===p.record.Name);
        if(!p.record.Holes.length)continue;
        const uid=nativeValue(n,'ID'),fastId=nativeValue(n,'FastID');
        ensure(typeof uid==='number'&&typeof fastId==='number'&&!state.owners.has(uid));
        axes+=p.record.Holes.length;
        state.owners.set(uid,{key:site.key,part:i,sourceId:site.panel,panelId:target.uid,fastId,
          axes:p.record.Holes.length,depth,diameter:profile.diameterMm});
      }
      ensure(axes===item.axes);
    }
    ensure(depths.size===2);
  }
  return {before:old.owners,after:fresh.owners};
}
