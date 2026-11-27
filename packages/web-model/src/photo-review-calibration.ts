import { approximateDimension } from './dimension-certainty.js';
import type { DimensionGroup, DimensionReviewDraft, DimensionValue } from './dimension-review-types.js';
import type { PhotoDimensionPerception, PhotoScaleAnchor } from './photo-dimension-perception.js';
import { mentionsPhotoReference, namedReferenceDimensions, requestedProductDimensions } from './reference-measurements.js';

const axes=['width','height','depth'] as const;
const measures=[...axes,'length','diameter','thickness'] as const;
function identity(label:string){
  return label.normalize('NFKC').toLowerCase().replaceAll('ё','е').split(/\s+[—–-]\s*(?:ширин|высот|диаметр|длин|глубин|толщин)|\s+(?:на|под|рядом с|перед|над)\s+/u,1)[0].trim();
}

function bounds(anchor:PhotoScaleAnchor){
  const points=anchor.quad??(anchor.span?[anchor.span.from,anchor.span.to]:[]);
  if(!points.length)return;
  const xs=points.map(p=>p[0]),ys=points.map(p=>p[1]);
  return [Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)] as const;
}

export function samePhotoReference(a:PhotoScaleAnchor,b:PhotoScaleAnchor){
  if(a.id===b.id)return true;
  if(a.image!==b.image||!a.label||!b.label||identity(a.label)!==identity(b.label))return false;
  const x=bounds(a),y=bounds(b);
  if(!x||!y)return false;
  // Two spans on the same object have nearby centers or are contained in its
  // silhouette. Identically named objects elsewhere in the photo stay separate.
  const center=(box:typeof x)=>[(box[0]+box[2])/2,(box[1]+box[3])/2];
  const contained=(p:number[],box:typeof x)=>p[0]>=box[0]-2 && p[0]<=box[2]+2 && p[1]>=box[1]-2 && p[1]<=box[3]+2;
  return contained(center(x),y)&&contained(center(y),x) ||
    Math.hypot(center(x)[0]-center(y)[0],center(x)[1]-center(y)[1]) <=
      Math.max(3,.14*Math.max(x[2]-x[0],x[3]-x[1],y[2]-y[0],y[3]-y[1]));
}

const referenceAxisLabels={width:'Ширина',height:'Высота',depth:'Глубина'} as const;

/** A second dimension from the employee is still a fact if vision only marked
 * one edge. Record it without giving it a pixel scale or changing the product. */
function additionalReferenceDimensions(rows:DimensionValue[],anchors:PhotoScaleAnchor[],brief:string){
  const added:DimensionValue[]=[];
  const rowId=(a:PhotoScaleAnchor,axis:typeof measures[number])=>a.kind==='door' && (axis==='height'||axis==='width')
    ? (axis==='height'?'anchorDoorHeight':'anchorDoorWidth') : 'anchor-'+a.id+'-'+axis;
  for(const anchor of anchors){
    if(!anchor.span||anchor.quad||!anchor.label)continue;
    const observedRow=rowId(anchor,anchor.span.axis);
    if(!rows.some(row=>row.id===observedRow))continue;
    const name=anchor.label.split(/\s+[—–-]\s*(?:ширин|высот|диаметр|длин|глубин|толщин)/iu)[0];
    const stated=namedReferenceDimensions(brief,name);
    if(!Object.keys(stated).length)continue;
    const equivalents=anchors.filter(other=>samePhotoReference(anchor,other));
    // Do not assign a dimension of an unnamed member of a group of identical props.
    if(anchors.some(other=>other.label && identity(other.label)===identity(name) && !samePhotoReference(anchor,other)))continue;
    for(const axis of axes){
      const valueMm=stated[axis];
      if(valueMm===undefined || equivalents.some(other=>other.span?.axis===axis ||
        (other.quad && axis!=='depth') || rows.some(row=>row.id===rowId(other,axis)) ||
        added.some(row=>row.id===rowId(other,axis))))continue;
      added.push({id:rowId(anchor,axis),label:referenceAxisLabels[axis]+' · '+name,valueMm,source:'user',
        basis:'Размер ориентира указан вами в сообщении. На фотографии отрезок по этой оси не размечен.'});
    }
  }
  return added;
}

/** Normalize provenance and recover stated reference sizes in new and saved
 * cards while preserving every offered or previously accepted product length. */
export function normalizePhotoReviewGroups(groups:DimensionGroup[],observation:Pick<PhotoDimensionPerception,'subject'|'anchors'>,brief:string){
  const product=groups.find(g=>g.id==='product');
  if(!product)return groups;
  const {names,envelope}=requestedProductDimensions(brief,observation.subject);
  const known=new Set<string>();
  const rewritten=new Map<string,DimensionValue>();
  for(const axis of axes){
    const row=product.dimensions.find(r=>r.id===axis),mm=envelope[axis];
    if(!row||mm===undefined||Math.abs(row.valueMm-mm)>.001||approximateDimension(brief,axis))continue;
    known.add(axis);
    if(row.source!=='user'||row.scale){
      const replacement={...row,source:'user' as const,basis:'Габарит изделия указан вами в сообщении.'};
      delete replacement.scale;
      rewritten.set(row.id,replacement);
    }
  }
  const references=groups.find(g=>g.id==='scale-reference');
  const aliases=new Map<string,string>();
  const kept:{row:DimensionValue;axis:string;anchor:PhotoScaleAnchor}[]=[];
  for(const row of references?.dimensions??[]){
    const matches=(observation.anchors??[]).flatMap(anchor=>measures.filter(axis=>row.id==='anchor-'+anchor.id+'-'+axis)
      .map(axis=>({axis,anchor})));
    if(matches.length!==1)continue;
    const {axis,anchor}=matches[0],label=anchor.label??'';
    const nominal=axis==='width'||axis==='height'||axis==='depth'?envelope[axis]:undefined;
    const owner=identity(label).replace(/^(?:(?:общ|наружн|габарит|высот|ширин|глубин)\p{L}*\s+)+/u,'').split(/\s/u,1)[0];
    if(known.has(axis) && row.source==='user' && nominal===row.valueMm && owner &&
      names.some(n=>mentionsPhotoReference(owner,n)) && /общ|габарит|высот|ширин|глубин/u.test(identity(label))){
      aliases.set(row.id,axis);
      continue;
    }
    const prior=kept.find(k=>k.axis===axis&&k.row.valueMm===row.valueMm&&k.row.source===row.source&&samePhotoReference(k.anchor,anchor));
    if(prior){aliases.set(row.id,prior.row.id);continue;}
    kept.push({row,axis,anchor});
  }
  const added=references?additionalReferenceDimensions(references.dimensions.filter(row=>!aliases.has(row.id)),observation.anchors??[],brief):[];
  if(!rewritten.size&&!aliases.size&&!added.length)return groups;
  return groups.flatMap(g=>{
    const dimensions=g.dimensions.filter(row=>!aliases.has(row.id)).map(row=>{
      const value=rewritten.get(row.id)??row;
      const id=value.scale&&aliases.get(value.scale.anchorId);
      if(!id||!value.scale)return value;
      const updated={...value};
      if(id!==value.id)updated.scale={...value.scale,anchorId:id};
      else delete updated.scale;
      return updated;
    });
    if(g===references)dimensions.push(...added);
    return dimensions.length?[{...g,dimensions}]:[];
  });
}

export function normalizeStoredPhotoReview(draft:DimensionReviewDraft):DimensionReviewDraft{
  const s=draft.snapshot;
  if(!('perception' in s)||!s.perception)return draft;
  const groups=normalizePhotoReviewGroups(draft.groups,s.perception,s.brief);
  return groups===draft.groups?draft:{...draft,groups};
}
