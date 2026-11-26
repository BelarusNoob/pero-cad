import type { FastPerception } from './fast-perception.js';

type Accessory = FastPerception['accessories'][number];
type Face = FastPerception['blocks'][number]['faces'][number];
type Box = Face['bbox'];
const width = (b: Box) => b[2]-b[0];
const height = (b: Box) => b[3]-b[1];

export function requestsSharedInterior(text: string) {
  return /без\s+(?:(?:внутренн|вертикальн)\p{L}*\s+)*перегород|(?:общ\p{L}*|сквозн\p{L}*)\s+(?:горизонтальн\p{L}*\s+)?(?:полк|прол[её]т)|полк\p{L}*\s+на\s+всю\s+ширину/iu.test(text);
}

/** A board already produced by the carcase or by adjacent openings must not become a second wall-mounted object. */
export function reconcileInteriorBoards(layout: FastPerception, brief: string) {
  const byId = new Map(layout.blocks.map(b=>[b.id,b]));
  const parents = new Set(layout.accessories.map(a=>a.parentId));
  return layout.accessories.filter((part: Accessory) => {
    const block = byId.get(part.parentId);
    if (!block || parents.has(part.id) || part.pocketId || part.projection === 'inset') return true;
    const box=part.bbox, shell=block.bbox, tolX=width(shell)*.08, tolY=height(shell)*.08;
    const inFrame=box[0]>=shell[0]-tolX && box[2]<=shell[2]+tolX && box[1]>=shell[1]-tolY && box[3]<=shell[3]+tolY;
    if (!inFrame) return true;
    const note=part.basis??'';
    // A backing in an inset niche is a separate local surface, even inside the carcase outline.
    if(part.kind==='panel' && width(box)>width(shell)*.65 && height(box)>height(shell)*.65 &&
       /задн\p{L}*\s+стенк|спинк\p{L}*\s+ХДФ|ХДФ.{0,28}задн|back[- ]?panel/iu.test(note+' '+part.id) &&
       !/ниши|карман|двойн\p{L}*\s+стенк|накладк|накладн\p{L}*\s+декор/iu.test(note)) return false;
    if(part.kind!=='shelf' || part.use==='shoe')return true;
    const closed=block.faces.length && block.faces.every(f=>f.kind==='door'||f.kind==='mirror');
    if(closed && (requestsSharedInterior(brief)||/внутренн\p{L}*\s+полк|полк\p{L}*\s+внутри|на\s+эскизе\s+не\s+видна/iu.test(note))) return false;
    const open=block.faces.filter(f=>f.kind==='open');
    if(!open.length || open.length!==block.faces.length || !/между|перемычк|границ|разделя|межсекцион|под\s+вторым\s+рядом/iu.test(note))return true;
    const y=(box[1]+box[3])/2;
    const above=open.some(f=>f.bbox[1]<y && Math.abs(f.bbox[3]-y)<=tolY+height(box));
    const below=open.some(f=>f.bbox[3]>y && Math.abs(f.bbox[1]-y)<=tolY+height(box));
    return !(above && below);
  });
}

/** Parallel stacked bands and independent repeated neighbours describe the axis of an otherwise ambiguous run. */
export function repeatedOpeningAxis(face: Face, faces: Face[]): 'x'|'y'|undefined {
  const horizontal=/горизонталь|верхний\s+ряд|нижний\s+ряд|второй\s+ряд|в\s+ряд|по\s+ширине|side.by.side|across/iu.test(face.basis??'');
  const vertical=/вертикаль|одна\s+над\s+другой|столбец|по\s+высоте|stacked/iu.test(face.basis??'');
  if(horizontal!==vertical) return horizontal?'x':'y';
  const b=face.bbox;
  const directions=new Set(faces.filter(f=>f!==face && f.kind==='open' && (f.count??1)>1 && f.repeat).flatMap(f=>{
    const a=f.bbox, axis=f.repeat;
    const sameSpan=axis==='x'?Math.abs(a[0]-b[0])+Math.abs(a[2]-b[2])<=width(b)*.18:
      Math.abs(a[1]-b[1])+Math.abs(a[3]-b[3])<=height(b)*.18;
    const separated=axis==='x'?a[3]<=b[1]+height(b)*.1||b[3]<=a[1]+height(b)*.1:
      a[2]<=b[0]+width(b)*.1||b[2]<=a[0]+width(b)*.1;
    return sameSpan && separated && axis?[axis]:[];
  }));
  return directions.size===1?[...directions][0]:undefined;
}
