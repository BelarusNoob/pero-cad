import { explicitEnvelope, resolveCaseworkDepthDatum, statedCaseworkDepthDatum, type Envelope } from './dimensions.js';
import { applyObservedBodyCorners, applyObservedDrawerSketch, bodyReturnSketchNote, bodyReturnUnknownNote, drawerTopSketchNote } from './construction-evidence.js';
import type { DimensionBinding, DimensionGroup, DimensionReviewDraft, DimensionValue } from './dimension-review-types.js';
import { compileFastCasework, type CaseworkInput } from './fast-casework.js';
import { pocketDepthEstimatePrefix } from './fast-casework-niche-opening.js';
import type { FastSources } from './fast-sources.js';
import { printedEnvelopes } from './fast-sources.js';
import type { FastPerception } from './fast-perception.js';
import { provisionalFixedBandBasis } from './fast-appearance-topology.js';
import type { PhotoDimensionPerception, PhotoProductEdge, PhotoQuad, PhotoView } from './photo-dimension-perception.js';
import { proposePhotoEnvelope, rectifyPhotoQuad } from './photo-dimension-scale.js';
import { seatedCaseworkDepth } from './seated-casework-depth.js';
import { material } from './spec.js';
import { storageOrder } from './storage-order.js';
import type { SourceNote } from './reference-context.js';
import { approximateDimension } from './dimension-certainty.js';
import { verifiedReferenceCounts } from './reference-intent.js';

const axes = ['width','height','depth'] as const;
const titles = { width:'Ширина',height:'Высота',depth:'Глубина' };
const fields = { width:'widthMm',height:'heightMm',depth:'depthMm' } as const;
export const emptyDimensionSources = (): FastSources => ({ notes:[],views:[],hints:[],sizes:[],roles:[] });
export function requestsDimensionEstimate(text:string) {
  const candidate=text.normalize('NFKC').toLowerCase().replaceAll('ё','е');
  const dimension=/размер|габарит|размерност|ширин|высот|глубин|толщин|диаметр|сечени|шаг|длин|dimensions?|size|width|depth|height/iu;
  const approvalRequested=candidate.split(/[.!?;\n]+/u).some(clause=>dimension.test(clause) &&
    !/без\s+(?:согласован|подтвержден)|не\s+(?:нужно|надо|согласовыва|спрашивай|показывай)/u.test(clause) &&
    /(?:покаж|предлож|вынес)\p{L}*[^.!?;\n]{0,65}(?:для|на)\s+(?:согласован|подтвержден)|сначала\s+согласу|перед\s+(?:построени|сборк)\p{L}*[^.!?;\n]{0,28}согласу/iu.test(clause));
  if(approvalRequested)return true;
  const estimate=/оцен[иьяк]|прикин|определ\p{L}*[^.!?]{0,25}\s+по|примерн|приблизит|неизвестн|нет\s+(?:точн\p{L}*\s+)?(?:размер|замер|габарит)|по\s+пропорци|estimate|approximate/iu;
  const dimensionalClause=candidate.split(/[.!?;\n]+/u).some(clause=>dimension.test(clause) && estimate.test(clause));
  return (dimensionalClause || /(?:остальн\p{L}*|остальное)\s+(?:габарит\p{L}*|параметр\p{L}*|размер\p{L}*)?[^.!?;]{0,38}(?:по\s+пропорци|оцени)/iu.test(candidate) ||
    approximateDimension(candidate) && /\d\s*(?:[×xх]|мм|см|mm|cm)/iu.test(candidate)) &&
    !/не\s+(?:оценивай|прикидывай)/u.test(candidate);
}
export function isSlatPartition(brief:string, notes:readonly SourceNote[]) {
  return /(?:реечн\p{L}*|декоративн\p{L}*)\s+перегородк|перегородк\p{L}*[^.!?\n]{0,30}(?:реек|рейк)|slat(?:ted)?\s+(?:room\s+divider|partition)/iu
    .test([brief,...notes.flatMap(n=>[n.subject,...n.requirements])].join('\n'));
}
export function completeOuterSize(brief:string,sources:FastSources):boolean {
  const stated=explicitEnvelope(brief);
  if(axes.every(axis=>stated[axis]!==undefined))return true;
  if(printedEnvelopes(sources.notes.filter(n=>n.role==='specification').flatMap(n=>n.requirements)).length)return true;
  return sources.views.length>0 && sources.views.every(v=>axes.every(axis=>v[fields[axis]]!==undefined || stated[axis]!==undefined));
}
export function allBlocksDimensioned(layout:FastPerception,brief:string,sources:FastSources):boolean {
  if(layout.blocks.length===1)return completeOuterSize(brief,sources);
  const envelopes=[...sources.views,...printedEnvelopes([brief,...sources.notes.filter(n=>n.role==='specification').flatMap(n=>n.requirements)])];
  return layout.blocks.every(block=>{
    const size=block.dimensions;
    return size && axes.every(axis=>size[fields[axis]]!==undefined) && envelopes.some(e=>axes.every(axis=>
      e[fields[axis]]!==undefined && Math.abs(e[fields[axis]]!-size[fields[axis]]!)<=.1));
  });
}
export function textCaseworkLayout(brief:string):FastPerception|undefined {
  const name=/стеллаж|комод|тумб|гардероб|шкаф|пенал|книжн\p{L}*\s+стеллаж/iu.exec(brief)?.[0];
  if(!name)return;
  const counts:Record<string,number>={одной:1,одна:1,одну:1,одним:1,две:2,двумя:2,два:2,три:3,тремя:3,четыре:4};
  const count=(item:string)=>{
    const m=new RegExp('(\\d+|'+Object.keys(counts).join('|')+')\\s+(?:(?:внутренн|распашн|выдвижн)\\p{L}*\\s+)?(?:'+item+')','iu').exec(brief);
    return m?counts[m[1].toLowerCase()]??Number(m[1]):undefined;
  };
  const drawers=count('ящик|ящич'), doors=verifiedReferenceCounts(brief).doors??count('двер|створк|створок'), shelves=count('полк|полок');
  const open=/стеллаж|открыт\p{L}*\s+(?:шкаф|полк)|без\s+(?:двер|фасад)/iu.test(brief);
  const faces:FastPerception['blocks'][number]['faces']=drawers&&doors?[
    {kind:'drawer',count:drawers,repeat:'y',bbox:[0,0,1000,350]},
    {kind:'door',count:doors,repeat:'x',bbox:[0,350,1000,1000]},
  ]:drawers?[{kind:'drawer',count:drawers,repeat:'y',bbox:[0,0,1000,1000]}]:
    open || doors===0 ? [{kind:'open',bbox:[0,0,1000,1000]}]:[{kind:'door',count:doors??2,repeat:'x',bbox:[0,0,1000,1000]}];
  return {visualImage:1,sources:[{image:1,role:'drawing'}],blocks:[{id:'case',name:name[0].toUpperCase()+name.slice(1),kind:'cabinet',bbox:[0,0,1000,1000],faces}],
    accessories:[],inventory:{shelves:shelves??(open?3:1),...(drawers!==undefined&&{drawers})}};
}

function sketchDefaults(name:string):Envelope {
  if (/тумб|nightstand/iu.test(name))return {width:450,height:550,depth:400};
  if (/комод|dresser/iu.test(name))return {width:850,height:850,depth:450};
  if (/стеллаж|книжн|bookcase/iu.test(name))return {width:800,height:1800,depth:300};
  return {width:800,height:2000,depth:600};
}

function faceProjectionAspect(block:FastPerception['blocks'][number]):number|undefined {
  const quad=block.profiledFront?.facadeQuad;
  if(!quad)return;
  const [a,b,c,d]=quad, length=(p:number[],q:number[])=>Math.hypot(p[0]-q[0],p[1]-q[1]);
  const upper=length(a,b),lower=length(d,c),left=length(a,d),right=length(b,c);
  // Only an almost frontal observation supplies a usable aspect. An oblique view does not give a precise scale.
  if(Math.min(upper,lower,left,right)<12||Math.abs(upper-lower)>Math.max(upper,lower)*.13||
     Math.abs(left-right)>Math.max(left,right)*.13) return;
  const nearHorizontal=Math.abs(a[1]-b[1])<upper*.12&&Math.abs(d[1]-c[1])<lower*.12;
  const nearVertical=Math.abs(a[0]-d[0])<left*.12&&Math.abs(b[0]-c[0])<right*.12;
  const aspect=(upper+lower)/(left+right);
  return nearHorizontal&&nearVertical&&aspect>=.32&&aspect<=12?aspect:undefined;
}

/** A borrowed silhouette edge is not a measurement of the front-to-back span. */
export function caseworkPhotoScaleEvidence(observation:Extract<PhotoDimensionPerception,{kind:'cabinet'}>) {
  const edges=observation.productEdges;
  if(!edges?.some(edge=>edge.axis==='depth'))return observation;
  const scoped=edges.filter(edge=>{
    if(edge.axis!=='depth')return true;
    const view=[observation.overview,observation.detail].find(item=>item?.image===edge.image);
    if(view?.pose!=='oblique')return false;
    const rectify=rectifyPhotoQuad(view.quad), a=rectify?.(edge.from), b=rectify?.(edge.to);
    if(!a||!b)return false;
    // A nearly horizontal segment crossing the façade can be its width or a
    // neighbouring plane. It cannot establish cabinet depth on the same raster.
    const spansFront=Math.min(a[0],b[0])<=.18&&Math.max(a[0],b[0])>=.82&&Math.abs(a[1]-b[1])<.18;
    return !spansFront;
  });
  return scoped.length===edges.length?observation:{...observation,productEdges:scoped};
}

function registeredDrawerScale(observation:Extract<PhotoDimensionPerception,{kind:'cabinet'}>,layout:FastPerception,sources:FastSources) {
  const block=layout.blocks[0],profile=block.frontCorners?.photoProfile,datums=block.drawerPhotoDatums;
  if(!profile||!datums?.elevation||profile.image!==layout.visualImage)return observation;
  const size=sources.sizes[profile.image-1];
  const matches=(view:PhotoView|undefined)=>view?.image===profile.image&&view.pose==='front'&&view.framing==='full';
  if(!size||![observation.overview,observation.detail].some(matches))return observation;
  const [left,,,right]=profile.columns;
  if(right-left!==datums.widthPx)return observation;
  const { topPx,bottomPx,imageHeightPx }=datums.elevation;
  const [x0,x1]=[left,right].map(x=>Math.round(x*size.width/profile.widthPx));
  const [y0,y1]=[topPx,bottomPx].map(y=>Math.round(y*size.height/imageHeightPx));
  const quad:PhotoQuad=[[x0,y0],[x1,y0],[x1,y1],[x0,y1]];
  const refine=(view:PhotoView)=>matches(view)?{...view,quad}:view;
  const middleX=Math.round((x0+x1)/2),middleY=Math.round((y0+y1)/2);
  const edges:PhotoProductEdge[]=[
    { image:profile.image,axis:'width',from:[x0,middleY],to:[x1,middleY],projection:'front-parallel' },
    { image:profile.image,axis:'height',from:[middleX,y0],to:[middleX,y1],projection:'front-parallel' },
  ];
  // Keep signed evidence and all other views. Prefer the optically registered
  // spans over the earlier coarse proposal when deriving the same scale.
  return {...observation,overview:refine(observation.overview),
    ...(observation.detail&&{detail:refine(observation.detail)}),productEdges:[...edges,...(observation.productEdges??[])]};
}

export function prepareCaseworkDimensions(layout:FastPerception,brief:string,sources:FastSources,
  observation?:Extract<PhotoDimensionPerception,{kind:'cabinet'}>):DimensionReviewDraft {
  if(observation)observation=caseworkPhotoScaleEvidence(observation);
  const groups:DimensionGroup[]=[],bindings:DimensionBinding[]=[];
  // Photo-based product and reference measurements have already been scoped to
  // their respective owners. Re-reading the raw sentence can assign a prop's size to the cabinet.
  const single=layout.blocks.length===1, given=single&&!observation?explicitEnvelope(brief):{};
  const depthDatum=single?statedCaseworkDepthDatum(brief):undefined;
  const photoGroups=observation&&single?proposePhotoEnvelope(registeredDrawerScale(observation,layout,sources),
    {brief,notes:sources.notes,imageSizes:sources.sizes}):[];
  const knownStock=storageOrder(brief,sources.notes);
  for(const [i,block] of layout.blocks.entries()){
    const photo=photoGroups.find(group=>group.id==='product');
    const view=sources.views.length===layout.blocks.length?sources.views[i]:undefined;
    const group:DimensionGroup={id:single?'product':block.id,label:block.name??'Корпус '+(i+1),dimensions:[]};
    const usual=sketchDefaults(group.label);
    const faceAspect=single?faceProjectionAspect(block):undefined;
    const frontHeight=photo?.dimensions.find(row=>row.id==='height')?.valueMm??given.height??block.dimensions?.heightMm;
    const photoDepth=photo?.dimensions.find(row=>row.id==='depth');
    const depthAnchor=photoDepth?.scale?.anchorId;
    const anchoredDepth=depthAnchor&&photoGroups.some(group=>group.dimensions.some(row=>
      row.id===depthAnchor&&(row.source==='user'||row.source==='measured')));
    const provenDepth=photoDepth?.source==='user'||photoDepth?.source==='measured'||
      photoDepth?.source==='estimated'&&(!depthAnchor||anchoredDepth);
    const seatedDepth=observation&&!given.depth&&view?.depthMm===undefined&&!provenDepth?
      seatedCaseworkDepth(layout,block,brief,sources.notes):undefined;
    for(const axis of axes){
      const field=fields[axis],id=single?axis:block.id+'-'+axis;
      const literal=given[axis], measured=view?.[field]??block.dimensions?.[field], observed=photo?.dimensions.find(row=>row.id===axis);
      const relativeAxis=axis==='width'?'height':axis==='height'?'width':undefined;
      const relative=relativeAxis&&given[relativeAxis],factor=faceAspect&&(axis==='width'?faceAspect:1/faceAspect);
      const projected=relative&&factor?Math.round(relative*factor):undefined;
      let row:DimensionValue;
      if(literal!==undefined)row={id,label:titles[axis],valueMm:literal,source:approximateDimension(brief,axis)?'estimated':'user',
        basis:approximateDimension(brief,axis)?'Приблизительный размер указан в задании.':'Размер указан в задании.'};
      else if(observed?.source==='user'||observed?.source==='measured')row={...observed,id};
      else if(view?.[field]!==undefined)row={id,label:titles[axis],valueMm:measured!,source:'measured',basis:'Размер проверен по выноскам чертежа и технической карточке.'};
      else if(axis==='width'&&single&&frontHeight&&block.photoFrontAspect)row={id,label:titles[axis],
        valueMm:Math.round(frontHeight*block.photoFrontAspect),source:'estimated',
        basis:'По видимым передним границам корпуса и указанной высоте. Глубина открытой секции оценивается отдельно.',
        scale:{anchorId:'height',factor:block.photoFrontAspect}};
      else if(axis==='depth'&&seatedDepth)row={id,label:titles[axis],source:'assumed',...seatedDepth};
      else if(axis==='depth'&&!provenDepth&&block.photoFrontAspect&&observation?.overview.pose==='front'&&measured===undefined)
        row={id,label:titles[axis],valueMm:usual.depth!,source:'assumed',
          basis:'По почти фронтальному виду глубина корпуса не читается. Размер принят для эскиза с сиденьем и может быть уточнён.'};
      else if(observed)row={...observed,id};
      else if(measured!==undefined)row={id,label:titles[axis],valueMm:measured,source:'estimated',basis:'Предварительное чтение подписи по изображению. Требуется сверка с замером.'};
      else if(projected&&projected<=12000&&relativeAxis&&factor)row={id,label:titles[axis],valueMm:projected,source:'estimated',
        basis:'Черновая пропорция по почти фронтальной проекции фасадов и указанному габариту. Требуется сверка.',scale:{anchorId:relativeAxis,factor}};
      else row={id,label:titles[axis],valueMm:usual[axis]!,source:'assumed',basis:'Эскизный габарит для изделия «'+group.label+'». Можно заменить замером.'};
      if(axis==='depth'&&depthDatum&&row.source==='user')row.label=depthDatum==='including-hardware'?'Полная глубина с фурнитурой':'Глубина корпуса';
      group.dimensions.push(row); bindings.push({row:id,kind:'block',id:block.id,axis:field});
    }
    groups.push(group);
  }
  for(const part of layout.accessories){
    // The lighting and seat are constructed from their observed footprints and
    // stock. Their component dimensions have no independent binding here.
    if(part.kind==='light'||part.kind==='seat')continue;
    const target={shelf:/полк|полок/iu,slats:/рейк|реек|рееч/iu,mirror:/зеркал/iu,panel:/панел/iu,hooks:/крючк/iu}[part.kind];
    if(!requestsDimensionEstimate(brief)||!target.test(brief))continue;
    const block=layout.blocks.find(b=>b.id===part.parentId)??(single?layout.blocks[0]:undefined);
    if(!block)continue;
    const parent=groups.find(g=>g.id===(single?'product':block.id))!;
    const group:DimensionGroup={id:'detail-'+part.id,label:{shelf:'Полка',slats:'Реечная панель',mirror:'Зеркало',panel:'Панель',hooks:'Планка крючков'}[part.kind],dimensions:[]};
    const w=parent.dimensions[0],h=parent.dimensions[1],d=parent.dimensions[2];
    const stock=knownStock.boardMaterial?material(knownStock.boardMaterial).thickness:18;
    const values = [
      ['widthMm','Ширина',w,(part.bbox[2]-part.bbox[0])/(block.bbox[2]-block.bbox[0])],
      ['heightMm','Высота',h,(part.bbox[3]-part.bbox[1])/(block.bbox[3]-block.bbox[1])],
      ['depthMm','Глубина',d,part.kind==='shelf'?.65:0],
      ['thicknessMm','Толщина',undefined,0],
    ] as const;
    for(const [field,label,parentRow,ratio] of values){
      if((field==='heightMm'&&part.kind==='shelf')||(field==='depthMm'&&part.kind!=='shelf'))continue;
      const literal=part[field],id=part.id+'-'+field;
      const visible=field==='heightMm'||field==='widthMm';
      const valueMm=literal??(parentRow&&ratio>0?Math.max(1,Math.round(parentRow.valueMm*ratio)):(part.kind==='mirror'?4:stock));
      group.dimensions.push({id,label:label+' · '+group.label,valueMm,source:literal!==undefined?'measured':visible?'estimated':'assumed',
        basis:literal!==undefined?'Размер из приложенной спецификации.':visible?'По пропорции видимых граней к габариту изделия.':'Предварительный конструктивный размер для эскиза.',
        ...(literal===undefined&&visible&&parentRow&&{scale:{anchorId:parentRow.id,factor:ratio}})});
      bindings.push({row:id,kind:'accessory',id:part.id,axis:field});
    }
    if(group.dimensions.length)groups.push(group);
  }
  groups.push(...photoGroups.filter(g=>g.id!=='product'));
  return {groups,snapshot:{kind:'casework',layout,bindings,views:sources.views,brief,notes:sources.notes,imageSizes:sources.sizes,...(depthDatum&&{depthDatum}),
    ...(observation&&{perception:observation})}};
}

export function reviewedCaseworkInput(draft:DimensionReviewDraft):CaseworkInput {
  const s=draft.snapshot;
  if(s.kind!=='casework')throw Error('Требуется эскиз корпусного изделия.');
  const saved=structuredClone(s.layout);
  const layout=s.perception?.kind==='cabinet'?applyObservedBodyCorners(applyObservedDrawerSketch(saved,s.perception,s.brief,s.notes),
    s.perception,s.brief,s.notes):saved;
  const values=new Map(draft.groups.flatMap(g=>g.dimensions).map(row=>[row.id,row.valueMm]));
  for(const b of s.bindings){
    const mm=values.get(b.row);
    if(mm===undefined)throw Error('В карточке отсутствует согласованный размер.');
    if(b.kind==='block'){
      const block=layout.blocks.find(row=>row.id===b.id);
      if(!block)throw Error('Не найден согласованный корпус.');
      (block.dimensions??={})[b.axis]=mm;
    }else{
      const part=layout.accessories.find(row=>row.id===b.id);
      if(!part)throw Error('Не найдена согласованная деталь.');
      part[b.axis]=mm;
    }
  }
  const product=draft.groups.find(g=>g.id==='product');
  const size=product&&axes.map(axis=>values.get(axis));
  const request=size?.every(mm=>mm!==undefined)?'Габариты изделия '+size.join(' × ')+' мм.':undefined;
  const depthDatum=product?resolveCaseworkDepthDatum(s.brief,s.requestText,s.depthDatum):s.depthDatum;
  // A caption saved before a numerical correction can still describe the datum and the construction.
  const earlier=s.requestText&&request ? explicitEnvelope(s.requestText) : undefined;
  const revised=earlier&&axes.some(axis=>earlier[axis]!==undefined&&earlier[axis]!==values.get(axis));
  const brief=revised&&s.requestText!==s.brief ? s.brief+'\n'+s.requestText : s.brief;
  return {layout,views:s.views,brief,requestText:revised?request:s.requestText??request,notes:s.notes,depthDatum,
    ...(s.closurePlacement&&{closurePlacement:s.closurePlacement})};
}

export function caseworkObservationNotes(layout: FastPerception, observation?: PhotoDimensionPerception, assumptions: readonly string[] = []) {
  const faces=layout.blocks.flatMap(block=>block.faces);
  const proposedPocketDepth=assumptions.some(note=>note.startsWith(pocketDepthEstimatePrefix));
  const notes=(observation?.constructionUncertainty??[]).filter(note=>
    (note!==drawerTopSketchNote||faces.some(face=>face.kind==='drawer'&&face.pull?.basis===drawerTopSketchNote))&&
    !(proposedPocketDepth&&note.startsWith('Задняя плоскость кармана')));
  if(faces.some(face=>face.kind==='fixed'&&face.basis===provisionalFixedBandBasis))
    notes.push('Полосы между открытыми отделениями приняты для эскиза как неподвижные панели. Если полосы должны открываться, укажите механизм.');
  return [...new Set(notes)];
}

export function buildReviewedCasework(draft:DimensionReviewDraft) {
  if (draft.snapshot.kind==='casework'&&draft.snapshot.measuredHandle&&!draft.snapshot.measuredHandle.resolution)
    throw Error('Сначала определите, на какой створке закреплена ручка у стыка.');
  const input=reviewedCaseworkInput(draft);
  const result=compileFastCasework(input,{verifySeatClearance:true});
  const bodySketch=input.layout.blocks.some(block=>block.frontCorners?.basis===bodyReturnSketchNote);
  const unresolved=draft.snapshot.kind==='casework'?
    caseworkObservationNotes(input.layout,draft.snapshot.perception,result.spec.assumptions).filter(note=>!bodySketch||note!==bodyReturnUnknownNote):[];
  const observedSketch=input.layout.blocks.some(block=>block.faces.some(face=>face.pull?.basis===drawerTopSketchNote));
  const added=[...(observedSketch?[drawerTopSketchNote]:[]),...(bodySketch?[bodyReturnSketchNote]:[])].filter(note=>!unresolved?.includes(note));
  if(!unresolved?.length&&!added.length)return {spec:result.spec,text:result.text};
  return {spec:{...result.spec,assumptions:[...new Set([...added,...(unresolved??[]),...result.spec.assumptions])].slice(0,20)},
    text:[result.text,...added].join('\n')};
}
