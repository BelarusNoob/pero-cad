import type { SnapshotData } from './snapshot.js';
import type { ProjectedRecord } from './project.js';

type Query={ref:string;offset?:number;limit?:number};
const modelRef=(key:string)=>'M:'+key;
const panelRef=(key:string,id:number)=>'P:'+key+':'+id;
const flags=(dictionary:string[],value:number)=>dictionary.filter((_,i)=>Math.floor(value/2**i)%2===1);

function check(value:unknown):asserts value {
  if(!value)throw new Error('Проверьте ссылку и номер страницы в текущем снимке.');
}

function visible(record:ProjectedRecord) {
  const panels=new Set<number>(), fittings=new Set<number>();
  const {model}=record;
  if('groups' in model)for(const i of record.indexable){
    // Опорная панель доступна как соседняя, но не принадлежит самому узлу.
    for(const id of model.groups[i].p)panels.add(id);
    for(const id of model.groups[i].f)fittings.add(id);
  }
  return {panels,fittings};
}

function uses(data:SnapshotData,code:number) {
  const result:{ref:string;use:'panel'|'edge'|'layer'}[]=[];
  for(const record of data.records){
    for(const i of visible(record).panels){
      const a=record.assignments[i];
      const ref=panelRef(record.key,i);
      if(a[2]===code)result.push({ref,use:'panel'});
      if(a[9].some(edge=>edge[0]===code))result.push({ref,use:'edge'});
      if(a[11].some(layer=>layer[0]===code))result.push({ref,use:'layer'});
    }
  }
  return result;
}

function read(data:SnapshotData,{ref,offset=0,limit=4}:Query) {
  check(Number.isSafeInteger(offset) && offset>=0 && Number.isSafeInteger(limit) && limit>0);
  check(typeof ref==='string' && /^(?:[MI]:[A-Za-z0-9_-]+|D:(?:0|[1-9]\d*)|[NPF]:[A-Za-z0-9_-]+:(?:0|[1-9]\d*))$/.test(ref));
  const [type,key,number]=ref.split(':');
  const id=Number(type==='D'?key:number);
  const {dict,records,sources,sketches,codebook}=data;
  function page<T,R=T>(list:T[],render?:(item:T,i:number)=>R) {
    const slice=list.slice(offset,offset+limit);
    const items=render?slice.map((item,i)=>render(item,i+offset)):slice;
    return {items,total:list.length,next:offset+limit<list.length?offset+limit:null};
  }
  // Для вложенных списков показываем начало. Их можно расширить тем же запросом с большим limit.
  const preview=<T>(items:T[])=>({items:items.slice(0,limit),total:items.length});
  if(type==='D'){
    const material=codebook[id];
    check(material);
    return {ref,...material,examples:page(uses(data,id))};
  }
  if(type==='I'){
    const image=sketches.find(s=>s.images.some(img=>img.ref===key));
    check(image);
    const links=image.modelKeys.filter(k=>records.some(r=>r.key===k));
    return {ref,relation:image.relation,ambiguous:image.ambiguous,models:page(links,modelRef),
      related:page(image.images.filter(img=>img.ref!==key),img=>'I:'+img.ref)};
  }

  const record=records.find(r=>r.key===key);
  const source=sources.find(s=>s.key===key);
  check(record && source);
  const {model,nodes,indexable}=record;
  const priority=source.links.some(link=>link.priority==='production')?'production':'engineering';
  const images=sketches.filter(s=>s.modelKeys.includes(key)).flatMap(s=>
    s.images.map(img=>({ref:'I:'+img.ref,relation:s.relation,ambiguous:s.ambiguous})));
  const meta={ref,model:modelRef(key),format:source.format,priority,units:'mm'};
  const nodeRef=(i:number)=>'N:'+key+':'+i;
  const panel=(i:number)=>panelRef(key,i);
  const fitting=(i:number)=>'F:'+key+':'+i;
  function summary(i:number){
    const n=nodes[i];
    return {ref:nodeRef(i),scope:dict.scope[n.scope],family:dict.family[n.family],evidence:dict.evidence[n.evidence],
      sizeHint:n.dims?.slice(1)??null,hints:flags(dict.hint,n.hints),stock:flags(dict.stock,n.stock),
      materials:flags(dict.labels,n.materials),roles:flags(dict.role,n.roles)};
  }
  if(type==='M'){
    const products=new Set(source.links.map(s=>s.product));
    const peers=sources.filter(s=>s.key!==key && s.links.some(l=>products.has(l.product)));
    const main={...meta,sketches:page(images),pairedModels:page(peers,s=>({
      ref:modelRef(s.key),relation:'sameRecordOnly' as const,format:s.format,
    }))};
    if('components' in model){
      return {...main,axes:'skp-z-up',
        components:page(model.components,([sizeMm,edges,faces,vertices],index)=>({index,sizeMm,edges,faces,vertices})),
        placements:page(model.placements,([parent,target,hidden,matrixColumns])=>({parent,target,hidden,matrixColumns}))};
    }
    return {...main,root:indexable.includes(0)?nodeRef(0):null,nodes:page(indexable,summary)};
  }

  check('groups' in model);
  const {groups,panels,objects}=model;
  const available=visible(record);
  const detail=(i:number)=>{
    const p=panels[i];
    return {ref:panel(i),role:dict.role[p[0]],stock:dict.stock[p[1]],thickness:p[3],
      material:{ref:'D:'+record.assignments[i][2],designation:codebook[record.assignments[i][2]].designation},
      modelMinXYZ:p[2]&1?p[6]:null,extentXYZ:p[7],planeWH:p.length===10?p.slice(8):null};
  };
  const hardware=(i:number)=>{
    const f=objects[i];
    return {ref:fitting(i),nativeType:[3001,10000,3000][f[0]&3]??null,hints:flags(dict.fit,f[1]),axes:f[2].length};
  };
  if(type==='P'){
    check(available.panels.has(id));
    const a=record.assignments[id],p=panels[id],material=codebook[a[2]];
    const possible=[...available.fittings].filter(j=>objects[j][2].some(axis=>axis.slice(7).includes(id)));
    return {...meta,...detail(id),material:{ref:'D:'+a[2],...material},
      edgeCount:p[4],cutCount:p[5],textureDirection:a[5],textureAngle:a[6],frontFace:a[7],color:a[8],rotation:a[13],
      nodes:page(indexable.filter(i=>groups[i].p.slice(0,groups[i].internal).includes(id)),nodeRef),
      possibleFittings:page(possible,fitting),
      edges:page(a[9],([code,thickness,width,contour,segment,allowance,cut])=>({
        ref:'D:'+code,designation:codebook[code].designation,thickness,width,contour,segment,allowance,cut,
      })),
      layers:page(a[11],([code,thickness,side,textureDirection,textureAngle])=>({
        ref:'D:'+code,designation:codebook[code].designation,thickness,side,textureDirection,textureAngle,
      }))};
  }
  if(type==='F'){
    check(available.fittings.has(id));
    const f=objects[id];
    return {...meta,...hardware(id),positionQuat:f.length===11?f.slice(4):null,
      nodes:page(indexable.filter(i=>groups[i].f.includes(id)),nodeRef),
      note:'Оси и панели указаны как кандидаты. Фактическое сверление требует отдельной проверки.',
      axisCandidates:page(f[2],a=>({diameter:a[0],depth:a[1],mode:a[2],start:a.length>=7?a.slice(3,6):null,
        directionOrEnd:a[6]??null,targets:preview(a.slice(7).flatMap(i=>
          typeof i==='number' && available.panels.has(i)?[panel(i)]:[]))}))};
  }

  check(type==='N' && indexable.includes(id));
  const g=groups[id],box=g.box;
  return {...meta,...summary(id),sketches:page(images),
    parent:g.parent!==null && indexable.includes(g.parent)?nodeRef(g.parent):null,
    children:page(indexable.filter(i=>groups[i].parent===id),summary),
    panels:page(g.p.slice(0,g.internal),detail),neighbours:page(g.p.slice(g.internal),detail),
    fittings:page(g.f,hardware),
    boxCandidate:box?{widthAxis:box[1],depthAxis:box[2],outerWidth:box[3],sideHeight:box[4],
      depth:box[5],sideThickness:box[6],crossThickness:box[7],crossHeight:box[8],
      bottomThickness:box[9],bottomRise:box[10],bottomOverlap:box.slice(11,13),
      endInsets:box.slice(13,15),sideGapHints:box.slice(15)}:null,
    motions:page(g.m,m=>({kind:m[0]&1?'translation':'rotation',localOrigin:m[1],vector:m[2],
      rawLimit:m[3],shift:m[4],duration:m[5],panels:preview(m[6].map(i=>panel(g.p[i]))),
      fittings:preview(m[7].map(i=>fitting(g.f[i])))}))};
}

/** Ссылки разрешаются только в уже отделённом рабочем снимке. */
export function browse(data:SnapshotData,query:Query):unknown {
  return structuredClone(read(data,query));
}
