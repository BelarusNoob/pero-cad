import {isDeepStrictEqual} from 'node:util';
import {createFastenerCatalog,readFastenerCatalogReference} from '../../packages/web-model/src/b3d-fastener-catalog.js';
import {framePoint,identity,multiplyRotation,unitQuaternion} from '../../packages/web-model/src/frames.js';
import {nativeChild as child,nativeFrame,nativeProperties,nativeValue as value,readNativePreviewModel,
  type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import type {Frame,Vec3} from '../../packages/web-model/src/spec.js';
import type {BoringAudit} from '../kernel/boring-audit.js';
import {boringSummary,type BoringSummary} from '../kernel/boring-summary.js';
import type {PanelCard} from '../kernel/panel-sheet.js';

export type ThroughEntry={
  sourceId:string;panelId:number;panel:string;ownerId:number;holeIndex:number;owner:string;
  diameterMm:number;side:'face'|'edge';edgeBand:boolean;entryMm:Vec3;
};

function label(text:string){
  const name=text.normalize('NFC').replace(/[\p{C}\p{Z}]+/gu,' ').trim();
  // Артикул в БАЗИСе часто идёт в конце имени, после перевода строки.
  return name.length<=120?name:name.slice(0,79).replace(/\p{Cs}$/u,'')+'…'+name.slice(-40).replace(/^\p{Cs}/u,'');
}
const close=(a:number,b:number)=>Math.abs(a-b)<1e-6;
const same=(a:Vec3,b:Vec3)=>a.length===3&&a.every((n,i)=>close(n,b[i]));
const mm=(v:number)=>Math.round(v*1e6)/1e6||0;

type Owner={fastId:number;name:string;frame:Frame;holes:NativeNode[]};

// Проверка принадлежности панели и отверстия конкретному экземпляру.
// Весь каталог распаковывается один раз, независимо от количества входов.
function owners(bytes:Buffer,ids:Set<number>,cards:Map<number,PanelCard>){
  const {model,furnitureList}=readNativePreviewModel(bytes);
  const catalog=createFastenerCatalog(furnitureList);
  const found=new Map<number,Owner>();
  const pending=new Set(cards.keys());
  function visit(node:NativeNode,parent:Frame,parentType?:number){
    const type=Number(value(node,'Type')),id=Number(value(node,'ID'));
    const local=nativeFrame(node);
    const frame={origin:framePoint(parent,local.origin),
      rotation:unitQuaternion(multiplyRotation(parent.rotation,local.rotation),'Поворот')};
    if(type===4002){
      const props=nativeProperties(node);
      const source=props.get('PERO_ORIGIN_PART_ID')??props.get('PERO_PANEL_ID');
      if(!pending.delete(id)||cards.get(id)?.sourceId!==source)throw Error();
    }
    if(type===3001&&ids.has(id)){
      const fastId=readFastenerCatalogReference(node,parentType);
      const entry=catalog(fastId);
      const name=label(entry.name);
      if(!name||found.has(id))throw Error();
      found.set(id,{fastId,name,frame,holes:child(entry.node,'Holes')?.children??[]});
    }
    for(const nested of child(node,'Objs')?.children??[])visit(nested,frame,type);
  }
  for(const node of model.children)visit(node,{origin:[0,0,0],rotation:identity});
  if(pending.size||found.size!==ids.size)throw Error();
  return found;
}

export function throughEntries(bytes:Buffer,audit:BoringAudit,summary:BoringSummary,panels:PanelCard[]):ThroughEntry[]|undefined{
  try{
    if(summary.coverage!=='checked'||audit.coverage!=='checked'||panels.length!==audit.panels||
       !isDeepStrictEqual(boringSummary(audit,summary.expected),summary))return;
    const cards=new Map(panels.map(p=>[p.panelId,p]));
    if(cards.size!==panels.length||new Set(panels.map(p=>p.sourceId)).size!==panels.length)return;
    const targets=new Set<number>(),totals=new Map<number,number>();
    for(const h of audit.holes){
      if(h.status!=='matched'||!h.sourceId||cards.get(h.panelId)?.sourceId!==h.sourceId)return;
      totals.set(h.panelId,(totals.get(h.panelId)??0)+1);
      if(h.through)targets.add(h.ownerId);
    }
    if(panels.some(p=>p.catalogHoles!==(totals.get(p.panelId)??0)))return;
    if(!targets.size)return [];
    const byId=owners(bytes,targets,cards);
    const entries:ThroughEntry[]=[];
    for(const h of audit.holes){
      if(h.status!=='matched'||!h.through)continue;
      const {ownerId,holeIndex,panelId,sourceId,diameterMm,side,edgeBand}=h;
      const card=cards.get(panelId),owner=byId.get(ownerId),hole=owner?.holes[holeIndex];
      if(!sourceId||!owner||owner.fastId!==h.fastId||!hole||!card||!card.name.trim()||
         value(hole,'DrillMode')!==1||child(hole,'Contour')||
         !close(Number(value(hole,'Depth')),h.depthMm)||!close(2*Number(value(hole,'Radius')),diameterMm))return;
      if(side==='edge'&&card.bands.some(b=>b.segment===h.segment&&b.thicknessMm>0)!==edgeBand)return;
      const vector=(prefix:string)=>['X','Y','Z'].map(k=>Number(value(hole,prefix+k))) as Vec3;
      const entry=framePoint(owner.frame,vector(''));
      const direction=framePoint({origin:[0,0,0],rotation:owner.frame.rotation},vector('Dir'));
      if(!same(h.entry,entry)||!same(h.direction,direction))return;
      entries.push({sourceId,panelId,panel:card.name,ownerId,holeIndex,owner:owner.name,
        diameterMm,side,edgeBand,entryMm:entry.map(mm) as Vec3});
    }
    return entries.length===summary.through?entries:undefined;
  }catch{
    return;
  }
}
