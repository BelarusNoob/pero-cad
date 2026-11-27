import sharp from 'sharp';
import { refinePhotographicHookRows } from './fast-appearance-hooks.js';
import { refineOrphanPhotoPockets } from './fast-appearance-pocket.js';
import type { FastImageSize, FastPerception } from './fast-perception.js';
import type { PhotoDimensionPerception, PhotoScaleAnchor } from './photo-dimension-perception.js';
import { photographicSeatEdges, type PhotoRaster } from './photo-raster-edges.js';
import type { WebTurnInput } from './planner.js';

type Cabinet = Extract<PhotoDimensionPerception, { kind: 'cabinet' }>;
type Body = NonNullable<Cabinet['cabinet']>;
type Accessory = NonNullable<Body['accessories']>[number];
type Box = Accessory['bbox'];
const width = (box: Box) => box[2] - box[0];
const height = (box: Box) => box[3] - box[1];
const xOverlap = (a: Box, b: Box) => Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
const yOverlap = (a: Box, b: Box) => Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
const enclosure = (points: readonly [number, number][]): Box => [
  Math.min(...points.map(point => point[0])), Math.min(...points.map(point => point[1])),
  Math.max(...points.map(point => point[0])), Math.max(...points.map(point => point[1])),
];
const saddle = /(?:^|[^\p{L}])(?:сидень\p{L}*|сидушк\p{L}*|подушк\p{L}*\s+(?:для\s+)?(?:сидень|скамь)|seat|seat cushion|bench cushion)(?!\p{L})/iu;
const separate = /(?:отдельн|соседн|посторонн)\p{L}*\s+(?:тумб|скам|лавк|диван|подушк|сидень)|(?:отдельно|рядом)\s+(?:с|от)\s+(?:шкаф|корпус|издели)|(?:separate|adjacent|unrelated)\s+(?:seat|cushion|bench)/iu;
const lining = /задн\p{L}*\s+(?:панел|стенк|облицов)|(?:панел|стенк|облицов)\p{L}*[^.!?]{0,36}крюч|(?:back panel|hook panel|niche lining)/iu;
export const excludesObservedSeat = (brief:string) =>
  /(?:^|[^\p{L}])(?:без|убер\p{L}*|удал\p{L}*|не\s+добавля\p{L}*)\s+(?:мягк\p{L}*\s+|тканев\p{L}*\s+)?(?:сидень|сидушк|подушк)|\b(?:without|remove|omit)\s+(?:the\s+)?(?:seat|cushion)\b/iu.test(brief);

/** A bench cushion sits below an opening and is supported by the next part down. */
export function ownsSeatBelowOpening(cabinet: Cabinet, seat: Box, matchOpenBase=false) {
  const body = enclosure(cabinet.overview.quad), h = height(body), w = width(body);
  const slack = Math.max(6, h * .045), depth = height(seat);
  if (depth < h * .013 || depth > h * .13 || width(seat) < Math.max(26, w * .13) || width(seat) > w * .71 ||
      seat[1] < body[1] + h * .51 || seat[3] > body[3] - h * .023 || xOverlap(seat, body) < width(seat) * .94) return false;
  const faces = cabinet.cabinet?.faces ?? [];
  if (faces.some(face => (face.kind === 'door' || face.kind === 'mirror' || face.kind === 'flap') &&
      xOverlap(seat, face.bbox) > width(seat) * .23 && yOverlap(seat, face.bbox) > depth * .37)) return false;
  const bayAbove = faces.some(face => face.kind === 'open' && xOverlap(seat, face.bbox) >= width(seat) * .70 &&
    face.bbox[1] < seat[1] - depth && face.bbox[3] >= seat[1] - slack);
  const baseBelow = faces.some(face => (face.kind === 'drawer' || face.kind === 'fixed') &&
    xOverlap(seat, face.bbox) >= Math.max(width(seat) * .73, width(face.bbox) * .61) &&
    face.bbox[1] >= seat[1] - slack && face.bbox[1] <= seat[3] + slack && face.bbox[3] >= seat[3] + h * .022);
  const openBase = matchOpenBase && faces.some(face=>face.kind==='open' &&
    xOverlap(seat,face.bbox)>=width(seat)*.84 && yOverlap(seat,face.bbox)>=depth*.70 &&
    Math.abs(face.bbox[3]-seat[3])<=slack);
  return bayAbove && (baseBelow || openBase);
}

function anchorBox(anchor: PhotoScaleAnchor, body: Box): Box | undefined {
  if (anchor.quad) return enclosure(anchor.quad);
  const span = anchor.span;
  if (!span || !['width', 'length'].includes(span.axis) || span.projection !== 'front-parallel') return;
  const [left, right] = [span.from[0], span.to[0]].sort((a, b) => a - b);
  if (Math.abs(span.from[1] - span.to[1]) > (right - left) * .09) return;
  // A horizontal span supplies the lane. Both actual fabric boundaries still have to be read.
  const middle = (span.from[1] + span.to[1]) / 2, padding = height(body) * .033;
  return [left, middle - padding, right, middle + padding];
}

function panelBehindSeat(cabinet: Cabinet, seat: Box) {
  const parts = cabinet.cabinet?.accessories ?? [];
  if (parts.some(part => (part.kind === 'panel' || part.kind === 'slats') && xOverlap(part.bbox, seat) >= width(seat) * .65))
    return;
  const own = cabinet.anchors?.flatMap(anchor => {
    if (anchor.image !== cabinet.overview.image || anchor.relation !== 'on-product' || anchor.kind !== 'panel' || !anchor.quad ||
        anchor.plane === 'different' || !lining.test([anchor.label, anchor.basis].join(' ')) ||
        separate.test([anchor.label, anchor.basis].join(' '))) return [];
    const box = enclosure(anchor.quad);
    if (height(box) < height(enclosure(cabinet.overview.quad)) * .16 || box[3] > seat[1] ||
        xOverlap(box, seat) < .78 * Math.min(width(box), width(seat))) return [];
    const open = cabinet.cabinet?.faces.some(face => face.kind === 'open' && xOverlap(box, face.bbox) >= width(box) * .84 &&
      yOverlap(box, face.bbox) >= height(box) * .82);
    const supported = parts.some(part => part.kind === 'hooks' && xOverlap(box, part.bbox) >= width(part.bbox) * .79 &&
      yOverlap(box, part.bbox) >= height(part.bbox) * .8);
    return open && supported ? [{ box, basis: anchor.basis }] : [];
  }) ?? [];
  return own.length === 1 ? own[0] : undefined;
}

type SparseLane = { frame: Box; drawer: Box; rear: NonNullable<Body['pockets']>[number] };

function sparseSeatedLane(cabinet:Cabinet,body:Box):SparseLane|undefined {
  const details=cabinet.cabinet!, cues=[cabinet.subject,...cabinet.observations??[],...details.pockets?.map(item=>item.basis)??[]].join(' ');
  if(cabinet.overview.pose!=='front'||cabinet.overview.framing!=='full'||!saddle.test(cues)||separate.test(cues)||
    details.faces.some(face=>face.kind==='open')||
    details.accessories?.some(part=>part.kind==='panel'||part.kind==='slats'))return;
  const rise=height(body), frontage=width(body);
  const doors=details.faces.filter(face=>face.kind==='door'&&height(face.bbox)>=rise*.70);
  const drawers=details.faces.filter(face=>face.kind==='drawer'&&face.bbox[1]>body[1]+rise*.72&&
    Math.abs(face.bbox[3]-body[3])<=rise*.13&&width(face.bbox)>=frontage*.18&&width(face.bbox)<frontage*.52);
  if(!doors.length||drawers.length!==1)return;
  const [{bbox:drawer}]=drawers;
  const frame:Box=[drawer[0],body[1],drawer[2],drawer[1]];
  if(xOverlap(frame,body)<width(frame)*.94||details.faces.some(face=>Math.max(0,xOverlap(frame,face.bbox))*
    Math.max(0,yOverlap(frame,face.bbox))>width(frame)*height(frame)*.08))return;
  if(!doors.some(({bbox})=>Math.min(Math.abs(bbox[2]-frame[0]),Math.abs(frame[2]-bbox[0]))<=frontage*.10))return;
  const pockets=details.pockets?.filter(item=>item.evidence!=='brief'&&item.shape!=='surface'&&item.setbackMm===undefined&&
    item.opening[1]>frame[1]+rise*.30&&item.opening[3]<frame[3]-rise*.035&&xOverlap(frame,item.opening)>=width(frame)*.70)??[];
  return pockets.length===1?{frame,drawer,rear:pockets[0]}:undefined;
}

/** Recover a visible bench and its lining when the overview described them outside its parts array. */
function readSparseSeatedLane(cabinet:Cabinet,lane:SparseLane,raster:PhotoRaster,size:FastImageSize,body:Box,brief:string) {
  const {frame,drawer,rear}=lane, rise=height(body), sx=raster.width/size.width, sy=raster.height/size.height;
  const [left,right]=[frame[0],frame[2]], margins=width(frame)*.14;
  const hint:Box=[left*sx,(drawer[1]-rise*.093)*sy,right*sx,(drawer[1]+rise*.018)*sy];
  const fabric=photographicSeatEdges(raster,hint,(left+margins)*sx,(right-margins)*sx,rise*sy);
  if(!fabric)return;
  const cushion:Box=[left,Math.round(fabric[0]/sy),right,Math.round(fabric[1]/sy)];
  const bay:Box=[left,frame[1],right,cushion[3]];
  const faces=[...cabinet.cabinet!.faces,{kind:'open' as const,bbox:bay}];
  const expanded={...cabinet,cabinet:{...cabinet.cabinet!,faces}};
  if(!ownsSeatBelowOpening(expanded,cushion))return;
  const relative=(box:Box)=>box.map((n,i)=>Math.round(1000*n/(i%2?size.height:size.width))) as Box;
  const source=(box:Box)=>box.map((n,i)=>Math.round(n*(i%2?size.height:size.width)/1000)) as Box;
  const hall:FastPerception={visualImage:cabinet.overview.image,sources:[{image:cabinet.overview.image,role:'appearance'}],blocks:[{id:'observed-body',kind:'cabinet',
    bbox:relative(body),faces:[{kind:'open',bbox:relative(bay)}],pockets:[{id:rear.id,shape:'uncertain',opening:relative(rear.opening)}]}],
    accessories:[{id:'observed-seat',parentId:'observed-body',kind:'seat',bbox:relative(cushion)}]};
  const {verified}=refineOrphanPhotoPockets(hall,raster,true,brief);
  const hole=hall.blocks[0].pockets?.find(part=>verified.has(part.id));
  if(!hole)return;
  const measured=source(hole.opening), match=xOverlap(rear.opening,measured)*Math.max(0,yOverlap(rear.opening,measured));
  if(match<width(rear.opening)*height(rear.opening)*.60)return;

  const accessories=[...cabinet.cabinet!.accessories??[]], reserved=new Set(accessories.map(part=>part.id));
  function add(part:Accessory){
    const prefix=part.id;
    for(let suffix=2;reserved.has(part.id);suffix++)part.id=prefix+'-'+suffix;
    reserved.add(part.id);accessories.push(part);
  }
  add({id:'observed-seat',kind:'seat',bbox:cushion,basis:'Две видимые кромки подушки над нижним ящиком.'});
  if(!accessories.some(part=>part.kind==='light')){
    const light=hall.accessories.find(part=>part.kind==='light');
    if(light)add({id:'observed-light',kind:'light',bbox:source(light.bbox),pocketId:hole.id});
  }
  if(/крюч|\bhooks?\b/iu.test([cabinet.subject,...cabinet.observations??[]].join(' '))&&!accessories.some(part=>part.kind==='hooks')){
    const scan:Box=[left,body[1]+rise*.16,right,Math.min(body[1]+rise*.48,measured[1]-rise*.04)];
    const read=(fraction:number)=>{
      const trial:FastPerception={...hall,accessories:[{id:'hooks-view',parentId:'observed-body',kind:'hooks',bbox:relative(scan)}]};
      refinePhotographicHookRows(trial,raster,{brief,twoSidedOnly:true,inferUnmarkedRows:true,markerHalfHeight:width(scan)*sx*fraction});
      return trial.accessories;
    };
    const rows=read(.052), again=read(.064);
    if(rows.length>1&&rows.length===again.length&&rows.every((row,i)=>{
      const other=again[i], sameCentres=row.hookCenters&&other.hookCenters&&row.hookCenters.every((x,j)=>Math.abs(x-other.hookCenters![j])<=8);
      return row.count===other.count&&sameCentres&&Math.abs(row.bbox[1]+row.bbox[3]-other.bbox[1]-other.bbox[3])<=14;
    }))for(const row of rows)add({id:row.id,kind:'hooks',bbox:source(row.bbox),count:row.count});
  }
  return {...expanded,cabinet:{...expanded.cabinet,accessories}};
}

/** Restore an unmodelled bay without replacing the saved body, its fronts, or its stored dimensions. */
export async function recoverMissingSeatedEdit(layout:FastPerception, image:Buffer, brief:string) {
  if(layout.blocks.length!==1)return;
  const [block]=layout.blocks, seat=layout.accessories.filter(p=>p.kind==='seat'&&p.parentId===block.id);
  if(seat.length!==1||block.faces.some(f=>f.kind==='open')||!block.pockets?.length||excludesObservedSeat(brief))return;
  const sample=await sharp(image,{limitInputPixels:40_000_000}).rotate().resize({width:1500,height:1300,fit:'inside',withoutEnlargement:true})
    .removeAlpha().toColourspace('srgb').raw().toBuffer({resolveWithObject:true}).catch(()=>undefined);
  if(!sample)return;
  const raster={data:sample.data,width:sample.info.width,height:sample.info.height};
  const units=(box:Box,toPixels:boolean)=>box.map((n,i)=>Math.round(toPixels?n*(i%2?raster.height:raster.width)/1000:
    n*1000/(i%2?raster.height:raster.width))) as Box;
  const body=units(block.bbox,true), s=seat[0].bbox;
  const faces=block.faces.map(face=>({kind:face.kind,bbox:units(face.kind==='drawer'?
    [Math.max(face.bbox[0],s[0]),face.bbox[1],Math.min(face.bbox[2],s[2]),face.bbox[3]]:face.bbox,true)}));
  const photo:Cabinet={kind:'cabinet',subject:brief,sources:[{image:layout.visualImage,role:'appearance'}],overview:{image:layout.visualImage,
    pose:'front',framing:'full',quad:[[body[0],body[1]],[body[2],body[1]],[body[2],body[3]],[body[0],body[3]]]},
    cabinet:{faces,pockets:block.pockets.map(p=>({...p,opening:units(p.opening,true)}))}};
  const lane=sparseSeatedLane(photo,body);
  const measured=lane&&readSparseSeatedLane(photo,lane,raster,raster,body,brief);
  const open=measured?.cabinet?.faces.filter(face=>face.kind==='open'), parts=measured?.cabinet?.accessories??[];
  const light=parts.find(part=>part.kind==='light');
  const restoredHooks=parts.filter(part=>part.kind==='hooks');
  if(open?.length!==1||!light||/крюч|\bhooks?\b/iu.test(brief)&&restoredHooks.length<2)return;
  const output=structuredClone(layout), host=output.blocks[0];
  host.faces.push({kind:'open',bbox:units(open[0].bbox,false)});
  host.pockets=host.pockets?.filter(pocket=>pocket.id===light.pocketId);
  output.accessories=output.accessories.filter(part=>part.id!==seat[0].id);
  output.accessories.push(...parts.map(part=>({...part,bbox:units(part.bbox,false),parentId:host.id})));
  return output;
}

/** Reconcile a locally visible seat read as an anchor, without using an anchor as a physical size. */
export async function recoverCabinetAccessories(observation: PhotoDimensionPerception,
  images: readonly WebTurnInput['images'][number][], sizes: readonly FastImageSize[], brief=''): Promise<PhotoDimensionPerception> {
  if (observation.kind !== 'cabinet' || !observation.cabinet || excludesObservedSeat(brief) ||
      observation.cabinet.accessories?.some(part => part.kind === 'seat') ||
      !observation.sources.some(source => source.image === observation.overview.image && source.role === 'appearance')) return observation;
  const { overview } = observation, body = enclosure(overview.quad), original = images[overview.image - 1], size = sizes[overview.image - 1];
  if (!original?.data || !size || overview.framing === 'partial' || overview.pose === 'uncertain') return observation;
  const candidates = observation.anchors?.flatMap(anchor => {
    const evidence = [anchor.label, anchor.basis].join(' ');
    if (anchor.image !== overview.image || anchor.relation !== 'on-product' || !['coplanar', 'parallel-offset'].includes(anchor.plane) ||
        !saddle.test(evidence) || separate.test(evidence)) return [];
    const box = anchorBox(anchor, body);
    return box && ownsSeatBelowOpening(observation, box) ? [box] : [];
  }) ?? [];
  const sparse=sparseSeatedLane(observation,body);
  if (!candidates.length&&!sparse) return observation;
  const sampled = await sharp(Buffer.from(original.data, 'base64'), { limitInputPixels: 40_000_000 }).rotate()
    .resize({ width: 1500, height: 1300, fit: 'inside', withoutEnlargement: true }).removeAlpha().toColourspace('srgb')
    .raw().toBuffer({ resolveWithObject: true }).catch(() => undefined);
  if (!sampled) return observation;
  const { data, info } = sampled;
  const scaleX = info.width / size.width, scaleY = info.height / size.height;
  const raster = { data, width: info.width, height: info.height };
  if(sparse){
    const recovered=readSparseSeatedLane(observation,sparse,raster,size,body,brief);
    if(recovered)return recovered;
  }
  const matched = candidates.flatMap(box => {
    const hint: Box = [box[0] * scaleX, box[1] * scaleY, box[2] * scaleX, box[3] * scaleY];
    const margins = width(hint) * .14;
    const edges = photographicSeatEdges(raster, hint, Math.max(0, hint[0] + margins),
      Math.min(raster.width - 1, hint[2] - margins), height(body) * scaleY);
    if (!edges) return [];
    const seat: Box = [box[0], Math.round(edges[0] / scaleY), box[2], Math.round(edges[1] / scaleY)];
    return ownsSeatBelowOpening(observation, seat) ? [seat] : [];
  });
  const [seat] = matched;
  if (!seat || matched.some(box => xOverlap(seat, box) < .85 * Math.max(width(seat), width(box)) ||
      yOverlap(seat, box) < .8 * Math.max(height(seat), height(box)))) return observation;
  const accessories = [...(observation.cabinet.accessories ?? [])];
  const next = (name: string) => {
    let id = name;
    for (let i = 2; accessories.some(part => part.id === id); i++) id = name + '-' + i;
    return id;
  };
  accessories.push({ id: next('observed-seat'), kind: 'seat', bbox: seat,
    basis: 'Две границы мягкого сиденья подтверждены в кадре над опорой открытого отсека.' });
  const backing = panelBehindSeat(observation, seat);
  if (backing) accessories.push({ id: next('observed-lining'), kind: 'panel', bbox: backing.box, basis: backing.basis });
  return { ...observation, cabinet: { ...observation.cabinet, accessories } };
}
