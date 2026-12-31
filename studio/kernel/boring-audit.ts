import type {Frame,Segment,Vec2,Vec3} from '../../packages/web-model/src/spec.js';
import {nativeChild as child,nativeContour,nativeFrame,nativeProperties,nativeValue as value,readNativePreviewModel,
  type NativeNode} from '../../packages/web-model/src/native-artifact.js';
import {createFastenerCatalog,readFastenerCatalogReference} from '../../packages/web-model/src/b3d-fastener-catalog.js';
import {readCatalogBody} from '../../packages/web-model/src/b3d-catalog-body.js';
import {readPanelGeometry,type GeometryBudget} from '../../packages/web-model/src/b3d-import-geometry.js';
import {framePoint,identity,multiplyRotation,unitQuaternion} from '../../packages/web-model/src/frames.js';
import {inLoop,projectedRange,sampleAtSag} from '../../packages/web-model/src/contours.js';
import {clearance} from './contour-clearance.js';

type Axis={
  ownerId:number;fastId:number;holeIndex:number;entry:Vec3;direction:Vec3;
  diameterMm:number;depthMm:number;drillMode:number|null;
};
type Target={
  panelId:number;sourceId:string|null;face:'U-'|'U+'|'V-'|'V+'|'N-'|'N+';side:'face'|'edge';
  segment:number|null;effectiveDepthMm:number;through:boolean;edgeBand:boolean;
  sideStockMm:number;farStockMm:number;
};
export type BoringHole=Axis&({status:'matched'}&Target|
  {status:'ambiguous'|'outside'|'unsupported'}&{[K in keyof Target]:null});
export type BoringAudit={
  coverage:'checked'|'partial'|'unavailable';owners:number;panels:number;
  // Самостоятельное тело из каталога, для которого предусмотренные крепления
  // имеют собственные UID. Наличие тела не доказывает наличие этих креплений.
  catalogBodies?:{ownerId:number;fastId:number}[];
  matched:number;through:number;banded:number;notes:string[];holes:BoringHole[];
};
function empty(note:string):BoringAudit{
  return {coverage:'unavailable',panels:0,owners:0,matched:0,through:0,banded:0,notes:[note],holes:[]};
}

// Только для численного шума мировых координат после записи и поворота.
// Это не допуск на сверление и не поправка размеров на толщину кромки.
const roundoff=0.00005;
const close=(a:number,b:number)=>Math.abs(a-b)<=roundoff;
const origin:Vec3=[0,0,0];
const relative=(p:Vec3,q:Vec3):Vec3=>[p[0]-q[0],p[1]-q[1],p[2]-q[2]];
const rotate=(rotation:Frame['rotation'],p:Vec3)=>framePoint({origin,rotation},p);
const requireValid=(ok:unknown)=>{if(!ok)throw Error('Не удалось однозначно прочитать геометрию B3D.');};

type Panel={
  id:number;sourceId:string|null;frame:Frame;inverse:Frame['rotation'];min:Vec3;max:Vec3;
  segments:Segment[];bands:Set<number>;paths:Vec2[][];supported:boolean;
};
type Work=GeometryBudget&{pairs:number;intersections:number};

function readPanel(node:NativeNode,id:number,frame:Frame,budget:Work):Panel{
  // Размеры сверяем по исходному контуру отдельно от кромления. В частности
  // после пересохранения толщины и припуски не следует вычитать ещё раз.
  const outline={...node,children:node.children.filter(c=>!['Butts','Cuts','Holes'].includes(c.name))};
  const {shape}=readPanelGeometry(outline,frame,budget,()=>'');
  const raw=nativeContour(node,'Contour',1024);
  const [u0,u1]=projectedRange(raw,[1,0]),[v0,v1]=projectedRange(raw,[0,1]);
  const z=Number(value(node,'Thick'));
  const props=nativeProperties(node);
  const [a,b,c,w]=frame.rotation;
  const bands=new Set<number>();
  let supported=!shape.bend&&!['Cuts','Holes'].some(name=>child(node,name)?.children.length||child(node,name)?.value!==undefined);
  for(const band of child(node,'Butts')?.children??[]){
    const k=value(band,'Elem'),t=value(band,'Thick');
    if(band.name!=='Butt'||typeof k!=='number'||!Number.isInteger(k)||k<0||k>=raw.length||bands.has(k)||
      typeof t!=='number'||!Number.isFinite(t)||t<=0)supported=false;
    else bands.add(k);
  }
  const paths=shape.contours!.map(ring=>sampleAtSag(ring,.01));
  return {id,sourceId:props.get('PERO_ORIGIN_PART_ID')??props.get('PERO_PANEL_ID')??null,
    frame,inverse:[-a,-b,-c,w],min:[u0,v0,0],max:[u1,v1,z],segments:raw,bands,paths,supported};
}


// Подтверждаем только прямой вход, когда на продолжении оси есть ровно
// один прямой противоположный торец. Это доказывает непрерывность материала
// на оси и позволяет измерить запас до торца за концом сверла.
function edgeStock(panel:Panel,p:Vec3,k:number,from:number,to:number,tip:number){
  const i=1-k;
  const start:Vec2=[p[0],p[1]],end:Vec2=[p[0],p[1]];
  start[k]=from;
  end[k]=tip;
  const stroke:Segment={type:'line',start,end};
  const normal:Vec2=i===0?[1,0]:[0,1];
  let segment=-1,exit=false,gap=Math.min(p[2],panel.max[2]-p[2]);
  for(const [index,s] of panel.segments.entries()){
    const [low,high]=projectedRange([s],normal);
    const lateral=Math.max(low-p[i],p[i]-high);
    if(lateral<=roundoff){
      if(s.type!=='line'||lateral>=-roundoff||!close(s.start[k],s.end[k]))return;
      if(close(s.start[k],from)&&segment<0)segment=index;
      else if(close(s.start[k],to)&&!exit)exit=true;
      else return;
      continue;
    }
    // Минимум на концах двух участков либо в точке параллельной касательной
    // к дуге. У такой точки продольная координата совпадает с центром дуги.
    gap=Math.min(gap,clearance(start,s),clearance(end,s));
    if(s.type!=='circle')gap=Math.min(gap,clearance(s.start,stroke),clearance(s.end,stroke));
    if(s.type!=='line'&&s.center[k]>=Math.min(from,tip)&&s.center[k]<=Math.max(from,tip)){
      const projection:Vec2=[...start];
      projection[k]=s.center[k];
      gap=Math.min(gap,clearance(projection,s));
    }
  }
  if(segment>=0&&exit)return {segment,gap};
}

// null — здесь нет входа, undefined — геометрия может влиять на результат,
// но считать привязку доказанной нельзя. Отверстие относится к начальной
// поверхности, а не ко всякой детали, которую задевает продолжение оси.
function hit(panel:Panel,h:Axis,budget:Work):Target|null|undefined{
  const {frame,inverse,min,max,segments}=panel;
  const p=rotate(inverse,relative(h.entry,frame.origin));
  if(!p.every((x,k)=>x>=min[k]-roundoff&&x<=max[k]+roundoff))return null;
  const d=rotate(inverse,h.direction);
  const k=d.findIndex(v=>Math.abs(v)>1e-8);
  if(k<0||d.some((v,i)=>i!==k&&Math.abs(v)>1e-8))return;
  const sign=d[k]>0?1:-1;
  const pos=(sign>0?min:max)[k],opposite=(sign>0?max:min)[k];
  // Вход на торце у впадины может быть внутри габарита панели.
  // До проверки пути через такой профиль не помечаем его отсутствующим.
  if(k!==2&&!close(p[k],pos)&&!close(p[k],opposite)){
    budget.intersections-=segments.length;
    requireValid(budget.intersections>=0);
    return segments.some(s=>clearance([p[0],p[1]],s)<=roundoff)?undefined:null;
  }
  if(!close(p[k],pos))return null;
  const start=(pos-p[k])*sign;
  const end=(opposite-p[k])*sign;
  const far=end-h.depthMm;
  const effectiveDepthMm=Math.min(end,h.depthMm)-Math.max(0,start);
  if(far < -roundoff||effectiveDepthMm<=roundoff)return null;
  if(!panel.supported)return;
  const radius=h.diameterMm/2;
  let segment:number|null=null,stock:number;
  budget.intersections-=segments.length+panel.paths.reduce((n,r)=>n+r.length,0);
  requireValid(budget.intersections>=0);
  if(k===2){
    const q:Vec2=[p[0]-min[0],p[1]-min[1]];
    const [outer,...cutouts]=panel.paths;
    if(!inLoop(q,outer)||cutouts.some(loop=>inLoop(q,loop)))return null;
    const point:Vec2=[p[0],p[1]];
    stock=Infinity;
    for(const s of segments)stock=Math.min(stock,clearance(point,s)-radius);
    // Расположение внутри определяет ломаная, запас до дуги измеряем точно.
    if(radius<=.01&&segments.some(s=>s.type!=='line'))return;
  }else{
    const path=edgeStock(panel,p,k,pos,opposite,p[k]+sign*Math.min(end,h.depthMm));
    if(!path)return;
    segment=path.segment;
    stock=path.gap-radius;
  }
  if(stock < -roundoff)return null;
  const through=close(far,0);
  if(stock<=roundoff||h.drillMode!==(through?1:2))return;
  const face=(['U','V','N'][k]+(sign>0?'-':'+')) as Target['face'];
  return {panelId:panel.id,sourceId:panel.sourceId,face,side:k===2?'face':'edge',segment,
    through,effectiveDepthMm,sideStockMm:stock,farStockMm:Math.max(far,0),
    edgeBand:segment!==null&&panel.bands.has(segment)};
}

function assign(h:Axis,panels:Panel[],budget:Work,unsupported:boolean):BoringHole{
  budget.pairs-=panels.length;
  requireValid(budget.pairs>=0);
  let candidate:Target|undefined;
  let ambiguous=false;
  for(const panel of panels){
    const result=hit(panel,h,budget);
    if(result===undefined)unsupported=true;
    else if(result){
      if(candidate){ambiguous=true;break;}
      candidate=result;
    }
  }
  if(candidate&&!ambiguous&&!unsupported)return {...h,status:'matched',...candidate};
  return {...h,status:ambiguous?'ambiguous':unsupported?'unsupported':'outside',panelId:null,sourceId:null,
    face:null,side:null,segment:null,effectiveDepthMm:null,through:null,edgeBand:null,sideStockMm:null,farStockMm:null};
}

function inspect(b3d:Buffer):BoringAudit{
  const {model,profile,furnitureList}=readNativePreviewModel(b3d);
  if(profile==='25.17')return empty('Этот профиль B3D ещё не проверен для присадки.');
  const budget:Work={segments:80000,triangles:1000000,holeChecks:2000000,contourChecks:4000000,pairs:2000000,intersections:8000000};
  const panels:Panel[]=[];
  const owners:{id:number;frame:Frame;node:NativeNode;parentType:unknown}[]=[];
  const seen=new Set<number>();
  const notes=new Set<string>();
  function visit(n:NativeNode,parent:Frame,parentType?:unknown){
    const id=value(n,'ID'),type=value(n,'Type');
    requireValid(n.name==='Obj'&&new Set(n.children.map(c=>c.name)).size===n.children.length);
    if(typeof id==='number'){
      requireValid(Number.isSafeInteger(id)&&id>0&&!seen.has(id));
      seen.add(id);
    }else requireValid(type!==4002&&type!==3001);
    const trans=child(n,'Trans');
    if(trans)requireValid(trans.value===undefined&&new Set(trans.children.map(c=>c.name)).size===trans.children.length&&
      trans.children.every(c=>!c.children.length&&typeof c.value==='number'&&Number.isFinite(c.value)));
    const local=nativeFrame(n);
    const world={origin:framePoint(parent,local.origin),rotation:unitQuaternion(multiplyRotation(parent.rotation,local.rotation),'Поворот')};
    requireValid(world.origin.every(x=>Math.abs(x)<=1000000));
    if(type===4002)panels.push(readPanel(n,id as number,world,budget));
    if(type===3001)owners.push({id:id as number,frame:world,node:n,parentType});
    for(const c of child(n,'Objs')?.children??[])visit(c,world,type);
  }
  for(const n of model.children)visit(n,{origin,rotation:identity});
  const holes:BoringHole[]=[];
  const catalog=furnitureList?createFastenerCatalog(furnitureList):undefined;
  const catalogBodies:NonNullable<BoringAudit['catalogBodies']>=[];
  const shapes=new Map<number,boolean>();
  const meshBudget={triangles:800000,edgeSegments:120000,bytes:88*1024*1024};
  if(!panels.length)notes.add('Нет доступных панелей для проверки присадки.');
  for(const {node,frame,id,parentType} of owners){
    let fastId:number;
    let items:NativeNode[];
    try{
      fastId=readFastenerCatalogReference(node,parentType);
      const entry=catalog?.(fastId);
      items=child(entry?.node,'Holes')?.children??[];
      if(entry?.hasMesh&&!items.length){
        // Не принимаем голую запись без отверстий за допустимое тело.
        // Проверяем геометрию один раз на FastID. У каждого размещения свой UID.
        if(!shapes.has(fastId)){
          shapes.set(fastId,false);
          readCatalogBody(entry,meshBudget,profile);
          shapes.set(fastId,true);
        }
        if(shapes.get(fastId)){
          catalogBodies.push({ownerId:id,fastId});
          continue;
        }
      }
    }catch{
      notes.add('Не удалось сопоставить часть крепежа с каталогом B3D.');
      continue;
    }
    if(!items.length)notes.add('У части владельцев отсутствуют каталожные отверстия.');
    requireValid(holes.length+items.length<=80000);
    for(const [holeIndex,hole] of items.entries()){
      const vector=(prefix:string)=>['X','Y','Z'].map(k=>Number(value(hole,prefix+k))) as Vec3;
      const entry=framePoint(frame,vector(''));
      const direction=rotate(frame.rotation,vector('Dir'));
      const diameterMm=2*Number(value(hole,'Radius')),depthMm=Number(value(hole,'Depth'));
      const drillMode=Number(value(hole,'DrillMode'))||null;
      const unsupported=!!child(hole,'Contour')||Math.abs(Math.hypot(...direction)-1)>1e-8;
      holes.push(assign({ownerId:id,fastId,holeIndex,entry,direction,diameterMm,depthMm,drillMode},
        panels,budget,unsupported));
    }
  }
  const matched=holes.filter(h=>h.status==='matched');
  if(matched.length!==holes.length)notes.add('Для части осей не подтверждены однозначная панель, вход или глубина.');
  const drillingOwners=owners.length-catalogBodies.length;
  if(!drillingOwners)notes.add('В файле нет владельцев каталожной присадки.');
  return {coverage:!holes.length?'unavailable':notes.size?'partial':'checked',panels:panels.length,owners:drillingOwners,
    ...(catalogBodies.length>0&&{catalogBodies}),
    matched:matched.length,through:matched.filter(h=>h.through).length,banded:matched.filter(h=>h.edgeBand).length,
    notes:[...notes],holes};
}

/** Сверка осей каталога с номинальными поверхностями плит в закрытой модели.
 * Не подтверждает наличие всех необходимых операций или порядок кромления. */
export function auditBoring(b3d:Buffer):BoringAudit{
  try{return inspect(b3d);}
  catch{return empty('Не удалось подтвердить структуру и геометрию B3D для сверки присадки.');}
}
