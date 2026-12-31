import {segmentLength} from '../../packages/web-model/src/contours.js';
import {nativeChild as child,nativeContour,nativeProperties,nativeValue as value,readNativePreviewModel,
  type B3dImportProfile,type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import {auditBoring,type BoringAudit} from './boring-audit.js';
import {panelSizes} from './panel-blank.js';
import {grainAxis,panelDecor,type PanelBand,type PanelCard,type PanelSheet} from './panel-sheet-types.js';

export type {PanelBand,PanelCard,PanelSheet,PanelSizes} from './panel-sheet-types.js';

function valid(ok:unknown):asserts ok{
  if(!ok)throw Error('Не удалось однозначно прочитать данные панели.');
}

function measured(x:unknown):x is number{
  return typeof x==='number'&&Number.isFinite(x);
}

// После перевода строки в нативном наименовании может идти артикул.
function title(x:unknown){
  return typeof x==='string'?x.split(/[\r\n]/u,1)[0].trim()||null:null;
}

function optional(node:NativeNode,field:string){
  const x=value(node,field);
  if(!child(node,field))return null;
  valid(measured(x));
  return x;
}

function readDecor(props:ReadonlyMap<string,string>){
  if(!props.has('PERO_TEXTURE_IMAGE'))return;
  function number(key:string){
    const raw=props.get(key);
    return raw&&/^-?\d+(?:\.\d+)?$/u.test(raw)?Number(raw):NaN;
  }
  const angle=number('PERO_TEXTURE_ROTATION_DEG')%360;
  return panelDecor({
    id:props.get('PERO_TEXTURE_IMAGE'),rotationDeg:angle<0?(angle+360)%360:angle,
    scaleMm:number('PERO_TEXTURE_SCALE_MM'),scaleMmY:number('PERO_TEXTURE_SCALE_MM_Y'),
    fallbackColor:props.get('PERO_MATERIAL_COLOR'),
    product:{manufacturer:props.get('PERO_MATERIAL_MANUFACTURER'),article:props.get('PERO_MATERIAL_ARTICLE'),
      decor:props.get('PERO_MATERIAL_DECOR')},
  });
}

function readPanel(node:NativeNode,panelId:number,profile:B3dImportProfile):PanelCard{
  const props=nativeProperties(node);
  const sourceId=props.get('PERO_ORIGIN_PART_ID')??props.get('PERO_PANEL_ID')??null;
  const thicknessMm=value(node,'Thick');
  valid(measured(thicknessMm)&&thicknessMm>0);
  const textureDirection=optional(node,'TexDir');
  valid(textureDirection===null||Number.isSafeInteger(textureDirection)&&textureDirection>=0);
  const textureAngleRad=optional(node,'TexAngle');
  const grain=profile==='10.13'?grainAxis(textureDirection,textureAngleRad):undefined;
  const decor=readDecor(props);
  const contour=nativeContour(node,'Contour',1024);
  const list=child(node,'Butts');
  valid(list?.value===undefined);
  const bands:PanelBand[]=[];
  for(const band of list?.children??[]){
    valid(band.name==='Butt'&&band.value===undefined&&band.children.every(c=>!c.children.length)&&
      new Set(band.children.map(c=>c.name)).size===band.children.length);
    const segment=value(band,'Elem'),thick=value(band,'Thick');
    valid(measured(segment)&&Number.isInteger(segment)&&segment>=0&&segment<contour.length);
    // В старых B3D ноль встречается и у пометок видимых торцов.
    // Запись сохраняем, но наличие ленты на таком участке не подтверждаем.
    valid(measured(thick)&&thick>=0);
    // Используем исходный номер до возможного разворота контура при импорте.
    // Эта длина относится к участку панели, без поправок на припуск или раскрой.
    const lengthMm=segmentLength(contour[segment]);
    valid(Number.isFinite(lengthMm)&&lengthMm>0);
    const clip=value(band,'Clip'),width=optional(band,'Width');
    valid(!child(band,'Clip')||typeof clip==='boolean');
    valid(width===null||width>=0);
    bands.push({segment,material:title(value(band,'Mat')),thicknessMm:thick,widthMm:width||null,
      clip:typeof clip==='boolean'?clip:null,allowanceMm:optional(band,'Allowance'),
      overhungMm:optional(band,'Overhung'),lengthMm,holes:null});
  }
  return {panelId,sourceId,name:title(value(node,'Name'))??'',material:title(value(node,'Mat')),
    thicknessMm,textureDirection,textureAngleRad,...(grain&&{grain}),...(decor&&{decor}),
    segmentCount:contour.length,bands,catalogHoles:null,edgeHoles:null,sizes:panelSizes(node,profile,contour,bands)};
}

function countHoles(panels:PanelCard[],owners:Map<number,unknown>,audit:BoringAudit){
  // В одной ветви могут быть тело без сверлений и самостоятельные винты.
  // Их различаем по проверенным идентификаторам конкретного B3D.
  for(const body of audit.catalogBodies??[]){
    if(owners.get(body.ownerId)!==body.fastId||!owners.delete(body.ownerId))return false;
  }
  if(audit.panels!==panels.length||audit.owners!==owners.size||audit.matched!==audit.holes.length)return false;
  // auditBoring не считает отсутствие владельцев успешным сверлением.
  // Для ведомости это точный ноль только каталожных отверстий, независимо от фрезеровок.
  if(owners.size?audit.coverage!=='checked'||!audit.holes.length:audit.holes.length!==0)return false;
  const rows=new Map(panels.map(card=>[card.panelId,{
    card,total:0,edges:0,segments:new Map<number,number>(),bands:new Set(card.bands.map(b=>b.segment)),
  }]));
  const seen=new Set<string>();
  for(const hole of audit.holes){
    if(hole.status!=='matched'||owners.get(hole.ownerId)!==hole.fastId)return false;
    const key=hole.ownerId+'/'+hole.holeIndex;
    const row=rows.get(hole.panelId);
    if(!row||row.card.sourceId!==hole.sourceId||seen.has(key))return false;
    seen.add(key);
    row.total++;
    const index=hole.segment;
    if(hole.side==='edge'){
      if(index===null||!Number.isInteger(index)||index<0||index>=row.card.segmentCount||
         row.bands.has(index)!==hole.edgeBand)return false;
      row.edges++;
      row.segments.set(index,(row.segments.get(index)??0)+1);
    }else if(index!==null||hole.edgeBand)return false;
  }
  let complete=true;
  for(const {card,total,edges,segments} of rows.values()){
    card.catalogHoles=total;
    card.edgeHoles=edges;
    const counts=new Map<number,number>();
    for(const {segment} of card.bands)counts.set(segment,(counts.get(segment)??0)+1);
    for(const band of card.bands){
      if(band.thicknessMm>0&&counts.get(band.segment)===1)band.holes=segments.get(band.segment)??0;
      else complete=false;
    }
  }
  return complete;
}

/** Нативная ведомость плит и кромок выбранного B3D, включая вложенные сборки. */
export function panelSheet(b3d:Buffer,audit?:BoringAudit):PanelSheet{
  try{
    const {model,profile}=readNativePreviewModel(b3d);
    const panels:PanelCard[]=[];
    const owners=new Map<number,unknown>(),ids=new Set<number>();
    function visit(node:NativeNode){
      valid(node.name==='Obj'&&new Set(node.children.map(c=>c.name)).size===node.children.length);
      const id=value(node,'ID'),type=value(node,'Type');
      if(type===4002||type===3001){
        valid(typeof id==='number'&&Number.isSafeInteger(id)&&id>0&&!ids.has(id));
        ids.add(id);
        if(type===4002)panels.push(readPanel(node,id,profile));
        else owners.set(id,value(node,'FastID'));
      }
      for(const nested of child(node,'Objs')?.children??[])visit(nested);
    }
    for(const root of model.children)visit(root);
    if(panels.length){
      const complete=countHoles(panels,owners,audit??auditBoring(b3d));
      return {coverage:complete?'checked':'partial',panels};
    }
  }catch{ /* Несогласованные поля не превращаются в нулевые значения. */ }
  return {coverage:'unavailable',panels:[]};
}
