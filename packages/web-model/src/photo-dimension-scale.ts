import type { DimensionGroup, DimensionValue } from './dimension-review-types.js';
import { explicitEnvelope, type Envelope } from './dimensions.js';
import { approximateDimension } from './dimension-certainty.js';
import { mentionsPhotoReference, namedReferenceDimensions, quotedLengthMm, requestedProductDimensions, withoutReferenceMeasurements } from './reference-measurements.js';
import { normalizePhotoReviewGroups } from './photo-review-calibration.js';
import type { FastImageSize } from './fast-perception.js';
import { isPhotoQuad, type PhotoDimensionPerception, type PhotoQuad, type PhotoScaleAnchor, type PhotoView } from './photo-dimension-perception.js';
import type { SourceNote } from './reference-context.js';

export type PhotoDimensionSolveOptions = { brief: string; notes: readonly SourceNote[]; imageSizes: readonly FastImageSize[] };
type Axis = keyof Envelope;
type Point = readonly [number, number];
const labels: Record<Axis, string> = { width: 'Ширина', height: 'Высота', depth: 'Глубина' };
const names: Record<Axis, RegExp> = { width: /ширин|по горизонтали/u, height: /высот|по вертикали/u, depth: /глубин/u };
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е');
const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const near = (a: number, b: number, tolerance: number) => Math.abs(a - b) <= tolerance;
const valid = (n: number) => Number.isFinite(n) && n > 0 && n <= 12000;
const approximate = (n: number) => Math.max(5, Math.round(n / 5) * 5);

/** Image-to-unit-plane homography from the photographed corners of a rectangular object. */
export function rectifyPhotoQuad(quad: PhotoQuad): ((point: Point) => [number, number] | undefined) | undefined {
  if (!isPhotoQuad(quad)) return;
  const origin = quad[0], unit = Math.max(...quad.map(point => distance(point, origin)));
  if (unit < 8) return;
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = quad.map(([x, y]) => [(x - origin[0]) / unit, (y - origin[1]) / unit]);
  const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
  const d = dx1 * dy2 - dx2 * dy1;
  if (Math.abs(d) < .0001) return;
  const g = (dx3 * dy2 - dx2 * dy3) / d, h = (dx1 * dy3 - dx3 * dy1) / d;
  const a = x1 - x0 + g * x1, b = x3 - x0 + h * x3;
  const e = y1 - y0 + g * y1, f = y3 - y0 + h * y3;
  return point => {
    const x = (point[0] - origin[0]) / unit, y = (point[1] - origin[1]) / unit;
    const p = a - x * g, q = b - x * h, r = e - y * g, s = f - y * h;
    const det = p * s - q * r;
    if (Math.abs(det) < .00001) return;
    const u = ((x - x0) * s - (y - y0) * q) / det, v = (p * (y - y0) - r * (x - x0)) / det;
    return 1 + g * u + h * v > .1 && Math.abs(u) <= 7 && Math.abs(v) <= 7 ? [u, v] : undefined;
  };
}

function matchingPlaneSize(anchor: PhotoScaleAnchor, view: PhotoView) {
  if (anchor.image !== view.image || anchor.plane !== 'coplanar' || view.framing !== 'full' ||
      !anchor.quad) return;
  const rectify = rectifyPhotoQuad(anchor.quad);
  const points = rectify && view.quad.map(rectify);
  if (!points?.every((p): p is [number, number] => p !== undefined)) return;
  const [a, b, c, d] = points;
  const w = ((b[0] - a[0]) + (c[0] - d[0])) / 2, h = ((d[1] - a[1]) + (c[1] - b[1])) / 2;
  if (w <= .04 || h <= .04 || w > 6 || h > 6 || !near(a[0], d[0], w * .12) || !near(b[0], c[0], w * .12) ||
      !near(a[1], b[1], h * .09) || !near(c[1], d[1], h * .09)) return;
  return { width: w, height: h };
}

export function frontalPhotoSize(view: PhotoView) {
  if (view.pose !== 'front' || !isPhotoQuad(view.quad)) return;
  const [a, b, c, d] = view.quad;
  const top = distance(a, b), floor = distance(d, c), left = distance(a, d), right = distance(b, c);
  const width = (top + floor) / 2, height = (left + right) / 2;
  if (width < 12 || height < 12 || !near(top, floor, width * .16) || !near(left, right, height * .15) ||
      !near(a[0], d[0], height * .15) || !near(b[0], c[0], height * .15)) return;
  return { width, height };
}

function literalEnvelope(text: string) {
  const relative = /двер|диван|розетк|выключател|потолк|рейк|вставк|профил|ламп|радиус/u;
  const parts = normalize(text).split(/[;\n!?]|\.(?=\s+\p{L})|,(?!\d)/u).filter(row => {
    const head = row.split(/[:=]|(?<!\p{L})\d/u)[0];
    return !relative.test(head.replace(/реечн\p{L}*\s+перегородк\p{L}*/u, 'перегородка'));
  });
  return explicitEnvelope(parts.join(', ').replace(/(ширин\p{L}*|высот\p{L}*|глубин\p{L}*)\s+(?:реечн\p{L}*\s+)?(?:перегородк\p{L}*|панел\p{L}*)/gu, '$1'));
}

export function verifiedPrintedPhotoValue(notes: readonly SourceNote[], token: RegExp, axis: 'width' | 'height') {
  const facts = notes.flatMap(note => note.transcribed && ['layout', 'specification', 'mixed'].includes(note.role) ? note.measured : [])
    .filter(fact => token.test(normalize(fact.label)) && names[axis].test(normalize(fact.label))).map(fact => fact.mm);
  return facts.length && facts.every(value => valid(value) && near(value, facts[0], .001)) ? facts[0] : undefined;
}

function signedProduct(options: PhotoDimensionSolveOptions, axis: Axis): DimensionValue | undefined {
  const requested = literalEnvelope(options.brief)[axis];
  if (requested) return { id: axis, label: labels[axis], valueMm: requested, source: approximateDimension(options.brief,axis)?'estimated':'user',
    basis: approximateDimension(options.brief,axis)?'В запросе указан приблизительный размер.':'Размер явно указан в запросе.' };
  const facts = options.notes.filter(note => note.transcribed && ['specification', 'layout', 'mixed'].includes(note.role));
  const raw = facts.flatMap(note => [
    literalEnvelope(note.requirements.join('\n'))[axis],
    ...note.measured.filter(({ label }) => {
      const text = normalize(label);
      return names[axis].test(text) && !/двер|диван|проем|слат|рейк|вставк|профил|полк|ящик|потолк/u.test(text.replace(/реечн\p{L}*\s+перегородк\p{L}*/u, 'перегородка'));
    }).map(item => item.mm),
  ]).filter((value): value is number => value !== undefined && valid(value));
  if (raw.length && raw.every(value => near(value, raw[0], .001)))
    return { id: axis, label: labels[axis], valueMm: raw[0], source: 'measured', basis: 'Подписанный размер из приложенного источника.' };
}

function anchorDimension(anchor: PhotoScaleAnchor, axis: 'width' | 'height', options: PhotoDimensionSolveOptions): DimensionValue | undefined {
  const door = anchor.kind === 'door';
  const name = anchor.label || (door ? 'дверь' : anchor.kind === 'panel' ? 'панель' : undefined);
  const identifier = door ? (axis === 'height' ? 'anchorDoorHeight' : 'anchorDoorWidth') : `anchor-${anchor.id}-${axis}`;
  const axisLabel = name ? labels[axis] + ' · ' + name : labels[axis];
  const stated = name && namedReferenceDimensions(options.brief, name)[axis];
  if (stated && valid(stated)) return { id: identifier, label: door ? labels[axis] + ' двери' : axisLabel,
    valueMm: stated, source: 'user', basis: 'Размер ориентира указан в сообщении.' };
  if(!name)return;
  const dimension=door?labels[axis]+' двери':axisLabel;
  const printed=options.notes.filter(note=>note.transcribed && !note.needsOriginal && ['layout','specification','mixed'].includes(note.role))
    .flatMap(note=>[...note.requirements,...note.measured.map(item=>item.label+' '+item.mm+' мм')])
    .flatMap(clause=>{const value=namedReferenceDimensions(clause,name)[axis];return value===undefined?[]:[value];});
  if(printed.length && printed.every(value=>valid(value)&&near(value,printed[0],.001)))return {
    id:identifier,label:dimension,valueMm:printed[0],source:'measured',basis:'Размер ориентира указан в приложении.'};
  const given=axis==='height'?anchor.size?.heightMm:anchor.size?.widthMm;
  // Original saved cards only identified a door by kind and used these two
  // nominal dimensions. New observations carry the name and proposed span.
  const legacyDoor=door&&!anchor.label&&!anchor.span;
  const nominal=anchor.size?.source==='typical'&&given?given:legacyDoor?(axis==='height'?2000:800):undefined;
  if(!nominal||!valid(nominal))return;
  return {id:identifier,label:dimension,valueMm:nominal,source:'assumed',
    basis:'Предполагаемый размер ориентира «'+name+'» на фото №'+anchor.image+'. '+anchor.basis};
}

const spanLabels = { ...labels, length:'Длина', diameter:'Диаметр', thickness:'Толщина' };
function dimensionOfSpan(anchor:PhotoScaleAnchor,options:PhotoDimensionSolveOptions):DimensionValue|undefined {
  const s=anchor.span;
  if(!s)return;
  const direct=(s.axis==='width'||s.axis==='height') && anchorDimension(anchor,s.axis,options);
  if(direct && direct.source==='user')return direct;
  const value=s.valueMm;
  if(!value||!valid(value))return direct||undefined;
  const stated=quotedLengthMm(options.brief,s.quote,value);
  const printed=options.notes.some(note=>note.transcribed && !note.needsOriginal &&
    quotedLengthMm([...note.requirements,...note.measured.map(f=>f.label+' '+f.mm+' мм')].join('\n'),s.quote,value));
  const id=direct?direct.id:'anchor-'+anchor.id+'-'+s.axis;
  const label=spanLabels[s.axis]+' · '+(anchor.label??anchor.id);
  if(stated||printed)return {id,label,valueMm:value,source:stated?'user':'measured',
    basis:(stated?'Указано в сообщении':'Подпись в приложении')+' — «'+s.quote+'».'};
  if(s.source==='typical' && (s.basis||anchor.basis))return {id,label,valueMm:value,source:'assumed',
    basis:'Предполагаемый размер ориентира для эскиза. '+(s.basis??anchor.basis)};
  return direct||undefined;
}

type PixelScale={axis:Axis; ref:DimensionValue; factor:number; basis:string; priority:number; image:number};
/** A dimensioned edge must span the target, not a smaller object above it. */
function credibleProductEdges(perception:PhotoDimensionPerception,options:PhotoDimensionSolveOptions){
  const views=[perception.overview,perception.detail];
  return (perception.productEdges??[]).filter(edge=>{
    if(!options.imageSizes[edge.image-1] || distance(edge.from,edge.to)<2)return false;
    const view=views.find(v=>v?.image===edge.image);
    if(!view)return false;
    const rectify=rectifyPhotoQuad(view.quad),a=rectify?.(edge.from),b=rectify?.(edge.to);
    if(!a||!b)return false;
    if(edge.axis==='depth'){
      return [a,b].every(p=>p.every(n=>n>=-1&&n<=2)) &&
        (view.pose==='oblique'||[a,b].some(p=>p.some(n=>n<-.04||n>1.04)));
    }
    const axis=edge.axis==='height'?1:0, cross=1-axis;
    // Perspective rectification preserves the endpoints of the complete edge.
    return Math.abs(a[axis]-b[axis])>=.76 && Math.abs(a[axis]-b[axis])<=1.24 &&
      Math.abs(a[cross]-b[cross])<=.22 && [a,b].every(p=>p.every(n=>n>=-.24 && n<=1.24));
  });
}

function dependentFrontEstimate(anchor:PhotoScaleAnchor,perception:PhotoDimensionPerception,options:PhotoDimensionSolveOptions,
  productNames:readonly string[]) {
  const span=anchor.span, view=perception.overview;
  if(!span||span.source!=='typical'||span.projection!=='front-parallel'||(span.axis!=='width'&&span.axis!=='height')||
    anchor.relation==='adjacent'||anchor.relation==='unrelated'||anchor.plane==='different'||anchor.plane==='parallel-offset'||
    !view||view.image!==anchor.image||!options.imageSizes[anchor.image-1]||
    view.framing!=='full'&&!(span.axis==='width'&&view.framing==='bottom-obscured')||
    view.pose!=='front'&&!(view.pose==='oblique'&&anchor.plane==='coplanar'))return false;
  const text=normalize(anchor.label??'');
  const named=/^(?:(?:общ|наружн|полн)\p{L}*\s+|overall\s+)*(ширин\p{L}*|высот\p{L}*|width|height)\s+(?:of\s+(?:the\s+)?)?(.+)$/u.exec(text);
  if(!named||(/^высот|^height$/u.test(named[1])?'height':'width')!==span.axis||
    /(?<!\p{L})(?:соседн|отдельн|друг(?:ой|ого|ая)|лев(?:ый|ого)|прав(?:ый|ого)|слева|справа|рядом|adjacent|neighbor|separate|other)(?:[а-я]{0,5})(?!\p{L})/u
      .test([text,normalize(anchor.basis)].join(' ')))return false;
  // The first noun owns the size. A part such as a handle can span the
  // complete width while the cabinet is mentioned later in the label.
  const owner=(named[2].match(/[\p{L}-]+/gu)??[]).find(word=>
    !/^(?:этого|самого|всего|всей|этой|данного|the|whole)$/u.test(word)&&!/(?:ого|его|ой|ей)$/u.test(word));
  if(!owner||!(/^(?:издели|корпус)\p{L}*$/u.test(owner)||productNames.some(name=>mentionsPhotoReference(name,owner))))return false;
  const rectify=rectifyPhotoQuad(view.quad), a=rectify?.(span.from), b=rectify?.(span.to);
  const axis=span.axis==='width'?0:1, cross=1-axis;
  if(!a||!b||Math.abs(a[cross]-b[cross])>.08||[a,b].some(point=>point[cross]<-.03||point[cross]>1.03))return false;
  const [start,end]=[a[axis],b[axis]].sort((l,r)=>l-r);
  return start>=-.06&&start<=.10&&end>=.90&&end<=1.06&&dimensionOfSpan(anchor,options)?.source==='assumed';
}

function frontalProportion(views:PhotoView[],knownHeight:DimensionValue|undefined) {
  const signedHeight=knownHeight && ['user','measured'].includes(knownHeight.source);
  const candidates=views.flatMap(view=>{
    const usable=view.framing==='full'||signedHeight&&(view.framing==='bottom-obscured'||view.framing==='side-cropped');
    const size=usable&&frontalPhotoSize(view);
    return size?[{image:view.image,ratio:size.width/size.height,framing:view.framing}]:[];
  });
  return candidates.find(view=>view.framing==='full')??candidates.find(view=>view.framing==='bottom-obscured')??candidates[0];
}
function useFrontProportion(proposed:Map<Axis,DimensionValue>,front:ReturnType<typeof frontalProportion>){
  if(!front)return;
  if(front.framing==='side-cropped'){
    const ref=proposed.get('height'), previous=proposed.get('width');
    if(!ref||!['user','measured'].includes(ref.source)||previous&&['user','measured'].includes(previous.source))return;
    const mm=Math.ceil(ref.valueMm*front.ratio/5)*5;
    if(valid(mm)&&(!previous||previous.valueMm<mm-5))proposed.set('width',{id:'width',label:labels.width,valueMm:mm,source:'estimated',
      basis:'По высоте '+ref.valueMm+' мм и видимому участку фасада на фото №'+front.image+
        '. Боковой край обрезан. Для эскиза предложена ширина показанной части, за границей кадра изделие может продолжаться.',
      scale:{anchorId:ref.id,factor:mm/ref.valueMm}});
    return;
  }
  for(const axis of ['width','height'] as const){
    const ref=proposed.get(axis==='width'?'height':'width');
    if(!ref||proposed.has(axis))continue;
    const basis=front.framing==='bottom-obscured'?'По известной высоте и пропорциям фасада на фото №'+front.image+
      '. Нижняя кромка частично закрыта, поэтому ширина приблизительная.':
      'Пропорция полного фронтального вида №'+front.image+' при принятом смежном габарите.';
    recordScale(proposed,{axis,ref,factor:axis==='width'?front.ratio:1/front.ratio,basis,priority:0,image:front.image});
  }
}
function recordScale(proposed:Map<Axis,DimensionValue>,candidate:PixelScale) {
  if(proposed.has(candidate.axis))return;
  const mm=candidate.factor*candidate.ref.valueMm;
  if(!valid(mm))return;
  const valueMm=approximate(mm);
  proposed.set(candidate.axis,{id:candidate.axis,label:labels[candidate.axis],source:'estimated',valueMm,
    basis:candidate.basis,scale:{anchorId:candidate.ref.id,factor:valueMm/candidate.ref.valueMm}});
}

/** Within a calibrated front plane the visible part determines its own size. */
function sizeInsideProduct(anchor:PhotoScaleAnchor, views:PhotoView[], proposed:Map<Axis,DimensionValue>) {
  const span=anchor.span;
  if(!span || anchor.relation!=='on-product' || anchor.plane==='different' ||
      (span.axis!=='width' && span.axis!=='height'))return;
  const overall=proposed.get(span.axis);
  if(!overall)return;
  const calibration=overall.scale ? proposed.get(overall.scale.anchorId as Axis) : overall;
  if(!calibration || !['user','measured'].includes(calibration.source))return;
  const view=views.find(v=>v.image===anchor.image && v.framing==='full' &&
    (anchor.plane==='coplanar' || (v.pose==='front' && span.projection==='front-parallel')));
  const project=view && rectifyPhotoQuad(view.quad);
  const a=project?.(span.from), b=project?.(span.to);
  if(!a||!b||[...a,...b].some(n=>n<-.015 || n>1.015))return;
  const along=span.axis==='width'?0:1;
  const fraction=Math.abs(b[along]-a[along]);
  if(fraction<=.001 || fraction>1.01 || Math.abs(b[1-along]-a[1-along])>fraction*.12)return;
  const mm=overall.valueMm*Math.min(fraction,1);
  if(!valid(mm))return;
  return { overall, mm:approximate(mm) };
}

function observedScales(perception:PhotoDimensionPerception,options:PhotoDimensionSolveOptions,views:PhotoView[],
  stored:Map<string,DimensionValue>,proposed:Map<Axis,DimensionValue>) {
  const candidates:PixelScale[]=[];
  const edges=credibleProductEdges(perception,options);
  const add=(axis:Axis,ref:DimensionValue,factor:number,basis:string,priority:number,image:number)=>{
    if(valid(ref.valueMm*factor))candidates.push({axis,ref,factor,basis,priority,image});
  };
  // Known dimensions of the product can calibrate any other image-parallel
  // edge in the same exposure, including side and plan views.
  for(const edge of edges){
    const known=proposed.get(edge.axis), pixels=distance(edge.from,edge.to);
    if(!known||!['user','measured'].includes(known.source)||edge.projection!=='front-parallel'||pixels<2)continue;
    const basis='Относительно размера «'+known.label+'» ('+known.valueMm+' мм) по видимым рёбрам на фото №'+edge.image+'.';
    for(const other of edges.filter(e=>e.image===edge.image && e.projection==='front-parallel'))
      add(other.axis,known,distance(other.from,other.to)/pixels,basis,100,edge.image);
    for(const view of views.filter(v=>v.image===edge.image&&v.framing==='full')){
      const front=frontalPhotoSize(view);
      if(front)for(const axis of ['height','width'] as const)add(axis,known,front[axis]/pixels,basis,100,edge.image);
    }
  }
  for(const anchor of perception.anchors??[]){
    const s=anchor.span,ref=dimensionOfSpan(anchor,options);
    if(!s||!ref)continue;
    const measured=ref.source==='assumed' && sizeInsideProduct(anchor,views,proposed);
    if(measured){
      stored.set(ref.id,{...ref,source:'estimated',valueMm:measured.mm,
        basis:'По длине отмеченного отрезка на фото №'+anchor.image+' и габариту «'+measured.overall.label+'» '+measured.overall.valueMm+' мм.',
        scale:{anchorId:measured.overall.id,factor:measured.mm/measured.overall.valueMm}});
      continue;
    }
    stored.set(ref.id,ref);
    const latest=options.brief.trim().split('\n').at(-1)??options.brief;
    const selected=anchor.label && mentionsPhotoReference(latest,anchor.label) || s.quote && normalize(latest).includes(normalize(s.quote));
    const priority=(ref.source==='user'?60:ref.source==='measured'?55:20)+(selected?14:0);
    const coplanar=anchor.plane==='coplanar';
    const nearby=anchor.relation==='on-product'||anchor.relation==='adjacent';
    if(!coplanar&&!nearby)continue;
    const pixels=distance(s.from,s.to);
    if(pixels<2)continue;
    const basis='По ориентиру «'+(anchor.label??anchor.id)+'» ('+ref.valueMm+' мм) на фото №'+anchor.image+'. '+
      (ref.source==='assumed'?'Размер ориентира принят как типовой. ':'')+
      (coplanar?'Отрезок на плоскости изделия.':'Предполагается близкое расстояние до камеры. Результат приблизительный.');
    for(const view of views.filter(v=>v.image===anchor.image && v.framing==='full')){
      if(coplanar){
        const project=rectifyPhotoQuad(view.quad), a=project?.(s.from), b=project?.(s.to);
        if(a&&b){
          const du=Math.abs(a[0]-b[0]),dv=Math.abs(a[1]-b[1]);
          if(du>.001 && dv<du*.08)add('width',ref,1/du,basis,priority+9,anchor.image);
          if(dv>.001 && du<dv*.08)add('height',ref,1/dv,basis,priority+9,anchor.image);
          const front=frontalPhotoSize(view);
          if(front){
            const aspect=front.width/front.height, relative=Math.hypot(du*aspect,dv);
            if(relative>.001){
              add('height',ref,1/relative,basis,priority+5,anchor.image);
              add('width',ref,aspect/relative,basis,priority+5,anchor.image);
            }
          }
        }
      }
      const front=frontalPhotoSize(view);
      if(s.projection==='front-parallel' && front){
        const axis=s.axis==='width'?'width':'height';
        add(axis,ref,front[axis]/pixels,basis,priority,anchor.image);
      }
    }
    if(s.projection==='front-parallel')for(const edge of edges.filter(e=>e.image===anchor.image&&e.projection==='front-parallel'))
      add(edge.axis,ref,distance(edge.from,edge.to)/pixels,basis,priority,anchor.image);
  }
  return candidates.sort((a,b)=>b.priority-a.priority);
}

export function proposePhotoEnvelope(perception: PhotoDimensionPerception, options: PhotoDimensionSolveOptions,
  projected: readonly (DimensionValue & { id: Axis })[] = []): DimensionGroup[] {
  const proposed = new Map<Axis, DimensionValue>(), anchors = new Map<string, DimensionValue>();
  // A provider may put the user's *overall product height* in anchors. Identify
  // that attribution by both its original words and a full-length product edge.
  const self=new Map<string,{axis:Axis;mm:number}>();
  const {envelope:requested,names:productNames}=requestedProductDimensions(options.brief,perception.subject);
  for(const anchor of perception.anchors??[]){
    const s=anchor.span;
    if(!s||!s.valueMm||!s.quote||!['width','height','depth'].includes(s.axis)||anchor.relation==='adjacent'||anchor.relation==='unrelated')continue;
    const axis=s.axis as Axis;
    if(!quotedLengthMm(options.brief,s.quote,s.valueMm))continue;
    const named=explicitEnvelope(s.quote)[axis]===s.valueMm ||
      (anchor.relation==='on-product' && requested[axis]===s.valueMm && /издели|общая|общий|габарит/iu.test(anchor.label??'')) ||
      /общ(?:ая|ая наружная|ие)|наружн|габарит/u.test(normalize(anchor.label??'')) && namedReferenceDimensions(s.quote,perception.subject)[axis]===s.valueMm;
    if(!named)continue;
    const edge={image:anchor.image,axis,from:s.from,to:s.to,projection:s.projection};
    if(credibleProductEdges({...perception,productEdges:[edge]},options).length)self.set(anchor.id,{axis,mm:s.valueMm});
  }
  if(perception.anchors?.length)perception={...perception,anchors:perception.anchors.filter(anchor=>
    !self.has(anchor.id)&&!dependentFrontEstimate(anchor,perception,options,productNames))};
  const calibration=perception;
  const names = (perception.anchors ?? []).flatMap(anchor => anchor.label ? [anchor.label] : []);
  const productOptions = { ...options, brief: withoutReferenceMeasurements(options.brief, names) };
  const subject=normalize(perception.subject);
  const productName=subject.split(/[(:,;]|\s+(?:с|со|для|под|из|на)\s+/u,1)[0];
  const namedSize=namedReferenceDimensions(productOptions.brief,productName);
  for (const axis of ['width', 'height', 'depth'] as const) {
    if(requested[axis]!==undefined){
      const rough=approximateDimension(options.brief,axis);
      proposed.set(axis,{id:axis,label:labels[axis],valueMm:requested[axis],source:rough?'estimated':'user',
        basis:rough?'Приблизительный габарит изделия указан в сообщении.':'Габарит изделия указан вами в сообщении.'});
      continue;
    }
    const fact = signedProduct(productOptions, axis);
    if (fact) proposed.set(axis, fact);
    else if(namedSize[axis])proposed.set(axis,{id:axis,label:labels[axis],valueMm:namedSize[axis]!,
      source:approximateDimension(productOptions.brief,axis)?'estimated':'user',basis:'Габарит названного изделия указан в сообщении.'});
  }
  for(const {axis,mm} of self.values())if(!proposed.has(axis))
    proposed.set(axis,{id:axis,label:labels[axis],valueMm:mm,source:approximateDimension(options.brief,axis)?'estimated':'user',
      basis:'В сообщении указан полный размер изделия по этой оси.'});
  for(const edge of credibleProductEdges(perception,options)){
    if(proposed.has(edge.axis)||!edge.valueMm||!quotedLengthMm(productOptions.brief,edge.quote,edge.valueMm))continue;
    proposed.set(edge.axis,{id:edge.axis,label:labels[edge.axis],valueMm:edge.valueMm,source:edge.axisInferred?'estimated':'user',
      basis:edge.axisInferred?'Число из сообщения отнесено к оси «'+labels[edge.axis]+'». Проверьте эту привязку.':
        'Размер изделия указан в сообщении — «'+edge.quote+'».'});
  }
  for (const estimate of projected) if (!proposed.has(estimate.id)) proposed.set(estimate.id, estimate);
  const views = [perception.overview, perception.detail].flatMap(view => view && options.imageSizes[view.image - 1] ? [view] : []);
  const front=frontalProportion(views,proposed.get('height'));
  // A crop provides a lower bound. Give an independent view of the entire
  // product the first opportunity to determine its complete width.
  if(front?.framing!=='side-cropped')useFrontProportion(proposed,front);
  const candidates = views.flatMap(view => (perception.anchors ?? []).flatMap(anchor => {
    const size = matchingPlaneSize(anchor, view);
    return size ? [{ anchor, size, view }] : [];
  }));
  for (const axis of ['width', 'height'] as const) {
    if (proposed.has(axis)) continue;
    const usable = candidates.flatMap(({ anchor, size, view }) => {
      const ref = anchorDimension(anchor, axis, options);
      const target=frontalPhotoSize(view);
      if(axis==='width' && target && anchor.quad){
        const height=anchorDimension(anchor,'height',options);
        const ratio=target.width/target.height;
        if(ref && height && !near(size.width*ref.valueMm/(size.height*height.valueMm),ratio,.2*ratio))return [];
      }
      const amount = ref && size[axis] * ref.valueMm;
      return ref && amount && valid(amount) ? [{ anchor, ref, value: approximate(amount) }] : [];
    });
    const user = usable.filter(item => item.ref.source === 'user');
    const measured = usable.filter(item => item.ref.source === 'measured');
    const ranked = user.length ? user : measured.length ? measured : usable;
    const selected = ranked[0];
    if (!selected || ranked.some(item => !near(item.value, selected.value, selected.value * .1))) continue;
    const { anchor, ref, value } = selected;
    anchors.set(ref.id, ref);
    proposed.set(axis, { id: axis, label: labels[axis], valueMm: value, source: 'estimated',
      basis: 'Проекция в общей плоскости по фото №' + anchor.image + '. ' + anchor.basis,
      scale: { anchorId: ref.id, factor: value / ref.valueMm } });
  }
  // A sized object resting on the target is an approximate scale at a similar
  // camera distance. A volume cannot be rectified as a coplanar rectangle.
  const estimates = views.flatMap(view => {
    const size = view.framing === 'full' && frontalPhotoSize(view);
    if (!size) return [];
    return (perception.anchors ?? []).flatMap(anchor => {
      if (anchor.image !== view.image || !anchor.label || !['on-product', 'adjacent'].includes(anchor.relation ?? '')) return [];
      const name = anchor.label;
      const points = anchor.quad;
      if (!points) return [];
      const px = { height: Math.max(...points.map(p => p[1])) - Math.min(...points.map(p => p[1])),
        width: Math.max(...points.map(p => p[0])) - Math.min(...points.map(p => p[0])) };
      const refs = (['height', 'width'] as const).flatMap(axis => {
        const ref = anchorDimension(anchor, axis, options);
        return px[axis] >= 2 && ref && (ref.source === 'user' || !anchor.span && ref.source==='assumed' && anchor.size?.source==='typical') ?
          [{ axis, ref, mmPerPx: ref.valueMm / px[axis] }] : [];
      });
      for (const { ref } of refs) anchors.set(ref.id, ref);
      // Height of an upright object is more stable than a silhouette including
      // a handle, and should not be averaged with a conflicting width.
      const best = refs[0];
      if (!best) return [];
      const inconsistent = refs.some(r => !near(r.mmPerPx, best.mmPerPx, .2 * best.mmPerPx));
      return [{ size, image: view.image, name, best, inconsistent, onProduct: anchor.relation === 'on-product' }];
    });
  }).sort((a, b) => Number(b.onProduct) - Number(a.onProduct) || Number(b.best.axis === 'height') - Number(a.best.axis === 'height'));
  const candidatesFromSpans=observedScales(perception,options,views,anchors,proposed);
  const sample = estimates[0];
  for(const anchor of perception.anchors??[]){
    if(!anchor.label || !options.imageSizes[anchor.image-1])continue;
    for(const axis of ['height','width'] as const){
      if(!anchor.quad&&anchor.span?.axis!==axis)continue;
      const ref=anchorDimension(anchor,axis,options);
      if(ref?.source==='user' && !anchors.has(ref.id))anchors.set(ref.id,ref);
    }
  }
  // Prefer a supplied vertical measurement over a typical span. Otherwise the
  // explicitly marked segment is better grounded than an object's silhouette.
  for(const candidate of candidatesFromSpans){
    const conflictingSilhouette=sample?.inconsistent && sample.best.ref.source==='user' && candidate.ref.id!==sample.best.ref.id &&
      candidate.ref.id.startsWith(sample.best.ref.id.slice(0,sample.best.ref.id.lastIndexOf('-')+1));
    if(!conflictingSilhouette && (!sample || sample.best.ref.source!=='user' || candidate.priority>=74))recordScale(proposed,candidate);
  }
  if (sample && !proposed.has('height') && !proposed.has('width')) {
    const { best, image, name, size, inconsistent, onProduct } = sample;
    const amount = size[best.axis] * best.mmPerPx;
    if (valid(amount)) {
      const valueMm = approximate(amount);
      proposed.set(best.axis, { id: best.axis, label: labels[best.axis], valueMm, source: 'estimated',
        basis: `По фото №${image} и размеру ориентира «${name}» (${best.ref.valueMm} мм). ` +
          (onProduct ? 'Предмет стоит на изделии, возможна погрешность из-за глубины.' : 'Предмет рядом с изделием, расстояние до камеры может различаться.') +
          (inconsistent ? ' Пропорции ориентира по двум осям разошлись, использована высота.' : ''),
        scale: { anchorId: best.ref.id, factor: valueMm / best.ref.valueMm } });
    }
  }
  useFrontProportion(proposed,front);
  for(const candidate of candidatesFromSpans)recordScale(proposed,candidate);
  if(sample?.inconsistent){
    for(const product of proposed.values()){
      if(product.scale?.anchorId===sample.best.ref.id && !product.basis.includes('двум осям'))
        product.basis+=' Пропорции ориентира по двум осям разошлись, использована его высота.';
    }
  }
  if(front){
    const width=proposed.get('width'),height=proposed.get('height');
    if(width?.source==='estimated' && height?.source==='estimated' && width.scale && height.scale &&
        !near(width.valueMm/height.valueMm,front.ratio,.15*front.ratio)){
      proposed.delete('width');
      useFrontProportion(proposed,front);
    }
  }
  const tallCabinet = perception.kind === 'cabinet' && /шкаф|пенал|гардероб/u.test(subject) && !!front && front.ratio < .75;
  const defaults: Record<Axis, number> = perception.kind === 'partition' ? { width: 900, height: 2600, depth: 80 } :
    { width: tallCabinet ? 900 : 650, height: tallCabinet ? 2200 : 740, depth: tallCabinet ? 550 : 400 };
  if (!proposed.has('height') && !proposed.has('width')) proposed.set('height', { id: 'height', label: labels.height,
    valueMm: defaults.height, source: 'assumed', basis: perception.kind === 'partition'
      ? 'Принята типовая отметка пола и потолка для предварительного размера. Дверь и предметы на других планах не задают масштаб перегородки.'
      : 'Принят исходный габарит для видимого типа изделия.' });
  useFrontProportion(proposed,front);
  for (const axis of ['width', 'height', 'depth'] as const) if (!proposed.has(axis)) proposed.set(axis, {
    id: axis, label: labels[axis], valueMm: defaults[axis], source: 'assumed', basis: axis === 'depth'
      ? 'Глубина не определяется по фронтальному снимку. Принята для эскизной сборки.' :
      'Полный фронтальный размер не читается. Принято предварительное значение для этого типа изделия.',
  });
  if(perception.scaleUnresolved){
    const limitation=perception.sceneScaleReviewed?' На общем виде не найден отрезок с подтверждённым размером в плоскости изделия.':
      ' У выбранного ориентира не удалось надёжно сопоставить длину и её концы на фото.';
    for(const row of proposed.values())if(row.source==='assumed' && row.id!=='depth')row.basis+=limitation;
  }
  if (!anchors.has('anchorDoorHeight')) {
    const door = (perception.anchors ?? []).find(item => item.kind === 'door' && options.imageSizes[item.image - 1]);
    const height = door && anchorDimension(door, 'height', options);
    if (height && door) anchors.set(height.id, { ...height,
      basis: height.basis + ' Дверь на фото №' + door.image + ' показана как отдельный ориентир. Перенос её масштаба на изделие не подтверждён.' });
  }
  const groups=[{ id: 'product', label: perception.kind==='partition'?'Габариты перегородки':perception.subject, dimensions: ['width', 'height', 'depth'].map(axis => proposed.get(axis as Axis)!) },
    ...(anchors.size ? [{ id: 'scale-reference', label: 'Ориентир масштаба', dimensions: [...anchors.values()] }] : [])];
  return normalizePhotoReviewGroups(groups,calibration,options.brief);
}
