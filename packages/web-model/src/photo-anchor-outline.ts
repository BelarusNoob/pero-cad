import sharp from 'sharp';
import { openCv } from './facade-line-plane.js';
import type { FastImageSize } from './fast-perception.js';
import type { PhotoDimensionPerception, PhotoScaleAnchor, PhotoScaleSpan } from './photo-dimension-perception.js';
import type { WebTurnInput } from './planner.js';
import { namedReferenceDimensions } from './reference-measurements.js';
import type { Vec2 } from './spec.js';

type Cv = Awaited<ReturnType<typeof openCv>>['cv'];
type Bounds = [number, number, number, number];
type Interval = { low: number; high: number; cross: number };

/** A box interpreted by vision can cover just the body of a prop. A stated overall
 * dimension may use its full silhouette. A marked interval or an internal feature may not. */
function wholeObjectAxis(anchor: PhotoScaleAnchor, brief: string, includeCoplanar: boolean) {
  if (!anchor.label || !anchor.quad || !includeCoplanar && anchor.plane === 'coplanar' ||
      (anchor.relation !== 'on-product' && anchor.relation !== 'adjacent')) return;
  const stated=namedReferenceDimensions(brief,anchor.label);
  const axisName=anchor.span?.axis ?? (stated.height ? 'height' : 'width');
  if ((axisName!=='height' && axisName!=='width') || !stated[axisName]) return;
  const axis=axisName==='height'?1:0;
  const extent = anchor.quad.map(point => point[axis]);
  const start = Math.min(...extent), end = Math.max(...extent);
  const transverse=anchor.quad.map(point=>point[1-axis]);
  const mid=Math.round((Math.max(...transverse)+Math.min(...transverse))/2);
  const span:PhotoScaleSpan=anchor.span ?? {axis:axisName,source:'user',valueMm:stated[axisName],projection:'front-parallel',
    from:axis===1?[mid,start]:[start,mid],to:axis===1?[mid,end]:[end,mid]};
  if (span.projection!=='front-parallel' || (span.valueMm!==undefined && span.valueMm!==stated[axisName])) return;
  const endpoints = [span.from[axis],span.to[axis]].sort((a,b) => a-b);
  if (end-start < 14 || Math.abs(span.from[1-axis]-span.to[1-axis]) > (end-start)*.12 ||
      Math.abs(start-endpoints[0]) > (end-start)*.16 || Math.abs(end-endpoints[1]) > (end-start)*.16) return;
  return { axis, span } as const;
}

/** Segment only the connected foreground containing the centre selected by vision. */
function insideInterval(cv: Cv, image: InstanceType<Cv['Mat']>, box: Bounds, axis: number, padding: number): Interval | undefined {
  const {cols,rows}=image, [x0,y0,x1,y1] = box, width=x1-x0, height=y1-y0;
  const cx=(x0+x1)/2, cy=(y0+y1)/2;
  const mask=cv.Mat.zeros(rows,cols,cv.CV_8UC1), background=new cv.Mat(), foreground=new cv.Mat();
  const labels=new cv.Mat(), stats=new cv.Mat(), centres=new cv.Mat();
  try {
    for(let y=0;y<rows;y++)for(let x=0;x<cols;x++){
      const u=(x-cx)/width,v=(y-cy)/height, outer=Math.max(Math.abs(u),Math.abs(v));
      mask.data[y*cols+x] = u*u+v*v < .01 ? cv.GC_FGD : outer < .46 ? cv.GC_PR_FGD :
        outer < .5+padding ? cv.GC_PR_BGD : cv.GC_BGD;
    }
    cv.grabCut(image,mask,new cv.Rect(0,0,0,0),background,foreground,4,cv.GC_INIT_WITH_MASK);
    const bits=mask.data;
    for(let i=0;i<bits.length;i++)bits[i] &= 1;
    cv.connectedComponentsWithStats(mask,labels,stats,centres,8,cv.CV_32S);
    const owners=labels.data32S, id=owners[Math.round(cy)*cols+Math.round(cx)];
    const area=stats.data32S[id*stats.cols+cv.CC_STAT_AREA];
    if (!id || area < width*height*.25 || area > width*height*1.45) return;
    const along=axis===1?rows:cols, across=axis===1?cols:rows;
    const crossPixels=(row:number) => {
      const found:number[]=[];
      for(let i=0;i<across;i++)if(owners[axis===1?row*cols+i:i*cols+row] === id) found.push(i);
      return found;
    };
    const crossSize=axis===1?width:height, minBand=Math.max(3,Math.ceil(crossSize*.1));
    let low=0,high=along-1;
    while(low<high && crossPixels(low).length<minBand) low++;
    while(high>low && crossPixels(high).length<minBand) high--;
    const axialSize=axis===1?height:width, guideLow=axis===1?y0:x0, guideHigh=axis===1?y1:x1;
    if(high-low < axialSize*.72 || high-low > axialSize*1.42 ||
       low <= guideLow-padding*axialSize+1 || high >= guideHigh+padding*axialSize-1) return;
    const upper=new Set(crossPixels(high)), common=crossPixels(low).filter(p=>upper.has(p));
    if(!common.length) return;
    return {low,high,cross:common[Math.floor(common.length/2)]};
  } finally {
    centres.delete();stats.delete();labels.delete();foreground.delete();background.delete();mask.delete();
  }
}

async function measuredSpan(bytes:Buffer, size:FastImageSize, anchor:PhotoScaleAnchor, axis:number, span:PhotoScaleSpan) {
  const pts=anchor.quad!;
  const xs=pts.map(p=>p[0]),ys=pts.map(p=>p[1]);
  const x0=Math.min(...xs),x1=Math.max(...xs),y0=Math.min(...ys),y1=Math.max(...ys);
  const w=x1-x0,h=y1-y0;
  if(Math.min(w,h)<12 || w*h>size.width*size.height*.24) return;
  const left=Math.max(0,Math.floor(x0-w*.6)),top=Math.max(0,Math.floor(y0-h*.6));
  const right=Math.min(size.width,Math.ceil(x1+w*.6)),bottom=Math.min(size.height,Math.ceil(y1+h*.6));
  if(left>=x0-2 || top>=y0-2 || right<=x1+2 || bottom<=y1+2) return;
  const source=sharp(bytes,{limitInputPixels:40_000_000});
  const meta=await source.metadata(), oriented=meta.autoOrient??meta;
  if(oriented.width!==size.width || oriented.height!==size.height) return;
  const cropped=await source.rotate().extract({left,top,width:right-left,height:bottom-top})
    .resize({width:224,height:224,fit:'inside',withoutEnlargement:true}).removeAlpha().toColourspace('srgb').raw().toBuffer({resolveWithObject:true});
  const {width,height}=cropped.info, sx=width/(right-left),sy=height/(bottom-top);
  const box:Bounds=[(x0-left)*sx,(y0-top)*sy,(x1-left)*sx,(y1-top)*sy];
  if(Math.min(box[2]-box[0],box[3]-box[1])<12) return;
  const {cv}=await openCv();
  const image=cv.matFromArray(height,width,cv.CV_8UC3,cropped.data);
  try {
    const first=insideInterval(cv,image,box,axis,.22), second=insideInterval(cv,image,box,axis,.34);
    if(!first || !second || Math.max(Math.abs(first.low-second.low),Math.abs(first.high-second.high)) >
        Math.max(1.5,(first.high-first.low)*.025)) return;
    const point=(v:number):Vec2 => axis===1 ? [Math.round(left+first.cross/sx),Math.round(top+v/sy)] :
      [Math.round(left+v/sx),Math.round(top+first.cross/sy)];
    const from=point(first.low),to=point(first.high);
    const reverse=span.from[axis]>span.to[axis];
    return {...anchor,span:{...span,from:reverse?to:from,to:reverse?from:to,
      basis:'Полный размер ориентира по двум устойчивым границам его силуэта на исходной фотографии.'}};
  }finally{ image.delete(); }
}

export async function refineNamedPhotoSpans(input:WebTurnInput, observation:PhotoDimensionPerception, sizes:readonly FastImageSize[],
  { includeCoplanar = false } = {}) {
  if(!observation.anchors?.length) return observation;
  const anchors:PhotoScaleAnchor[]=[];
  for(const anchor of observation.anchors){
    const measurement=wholeObjectAxis(anchor,input.text,includeCoplanar);
    const source=observation.sources.find(item=>item.image===anchor.image), image=input.images[anchor.image-1], size=sizes[anchor.image-1];
    const frontal=[observation.overview, observation.detail].some(view=>view?.image===anchor.image && view.pose==='front');
    if(!measurement || !image || !size || (!anchor.span && !frontal) ||
        (source?.role!=='appearance' && source?.role!=='detail')) { anchors.push(anchor); continue; }
    // Occlusion, weak contrast or unavailable codecs preserve the original visual observation.
    anchors.push(await measuredSpan(Buffer.from(image.data,'base64'),size,anchor,measurement.axis,measurement.span)
      .catch(()=>undefined) ?? anchor);
  }
  return {...observation,anchors};
}
