import type { z } from 'zod';
import { readConstructionInstructions } from './construction-evidence.js';
import { roundedRect } from './contours.js';
import type { FastPerception } from './fast-perception.js';
import { mountRoundNicheLight, type RoundNicheSocket } from './fast-casework-niche-light.js';
import { authoredPocketBounds, authoredPocketSetback, consolidatePocketObservations, pocketDepthEstimatePrefix, requestsDistinctPocketOpenings,
  solvePocketOpenings, unconfirmedPocket } from './fast-casework-niche-opening.js';
import { buildPocketLining, nichePartId, nichePosition, overlapOf, pocketFrontPlane, requestedPocketFrontConstruction,
  type NicheBox, type PocketSectionProof } from './fast-casework-niche-pocket.js';
import { seatClearanceConflict, seatFrontAllowance } from './seated-casework-depth.js';
import { freeSolidSchema, material, materialOptions, modelError, type FreePanel, type Vec3, type WebSpec } from './spec.js';
import type { storageCompositionSchema } from './storage-composition.js';

type Accessory = FastPerception['accessories'][number];
type Wall = NonNullable<z.input<typeof storageCompositionSchema>['wallPanels']>[number];
type Shape = NicheBox;
type Box = readonly [number, number, number, number];
type Pocket = NonNullable<FastPerception['blocks'][number]['pockets']>[number];
type Owner = { id: string; x: number; y: number; z: number; yaw: 0 | 90 | 180 | 270; depth: number;
  visual: FastPerception['blocks'][number]; width: number; height: number };

export type PhotoNiche = { id: string; moduleId: string; body: Owner; inside: Shape; observed: Shape; clearFront: number; };

const round = (value: number) => Math.round(value * 1000) / 1000;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const width = (shape: Shape) => shape.right - shape.left;
const height = (shape: Shape) => shape.top - shape.bottom;
const blend = (a: number, b: number) => (a + b) / 2;
function pose(body: Owner, point: Vec3) {
  const [x, y, z] = nichePosition(body, point);
  return { x: round(x), y: round(y), z: round(z) };
}
function shapeOnOwner(bbox: Box, body: Owner): Shape {
  const box = body.visual.bbox, sx = body.width / (box[2] - box[0]), sy = body.height / (box[3] - box[1]);
  return { left: round((bbox[0] - box[0]) * sx), right: round((bbox[2] - box[0]) * sx),
    bottom: round((box[3] - bbox[3]) * sy), top: round((box[3] - bbox[1]) * sy) };
}

const occupied = (a: Shape,b: Shape) => { const shape=overlapOf(a,b); return shape ? width(shape)*height(shape) : 0; };
export function outsideCabinet(shape: Shape, body: Pick<Owner, 'width' | 'height'>) {
  return occupied(shape, { left: 0, right: body.width, bottom: 0, top: body.height }) <= width(shape) * height(shape) * .15;
}

function hookAtNicheEdge(shape: Shape, { observed, inside, body }: PhotoNiche) {
  const center = blend(shape.left, shape.right);
  const tolerance = clamp(width(observed) * .085, 10, 42);
  const sight = Math.min(shape.right, observed.right) - Math.max(shape.left, observed.left);
  const support = Math.min(shape.right, inside.right) - Math.max(shape.left, inside.left);
  const rise = Math.min(shape.top, inside.top) - Math.max(shape.bottom, inside.bottom);
  return !outsideCabinet(shape, body) && center >= observed.left - tolerance && center <= observed.right + tolerance &&
    sight >= width(shape) * .18 && support >= width(shape) * .35 && rise >= height(shape) * .65;
}

/** A thin full-width marker at an existing opening boundary denotes the cap or base. */
function marksOpeningBoundary(addon: Accessory, shape: Shape, { observed, inside, body }: PhotoNiche,
  panelThickness: number, requested: boolean) {
  if (requested || addon.use === 'shoe' || addon.pocketId || addon.projection === 'projecting' || addon.projection === 'inset' ||
      [addon.widthMm, addon.heightMm, addon.depthMm, addon.thicknessMm].some(mm=>mm!==undefined))
    return false;
  const overlap = (box: Shape) => Math.min(shape.right, box.right) - Math.max(shape.left, box.left);
  if (height(shape) > panelThickness * 3 || overlap(observed) < width(observed) * .86 || overlap(inside) < width(inside) * .86)
    return false;
  const [ , top, , bottom] = body.visual.bbox;
  const tolerance = Math.min(14, body.height / (bottom - top) * 4);
  const distance = (datum: number) => Math.max(0, shape.bottom - datum, datum - shape.top);
  return (['top','bottom'] as const).some(edge=>distance(observed[edge])<=tolerance &&
    distance(inside[edge])<=panelThickness+tolerance);
}

const asksPocket = (brief: string) => /карман|ниш/iu.test(brief) &&
  /двойн\p{L}*\s+стенк|(?:карман|ниш)\p{L}*[^.!?\n]{0,56}(?:в\s+толщ\p{L}*|внутри\s+стенк)|(?:передн|задн)\p{L}*\s+(?:стенк|плоскост)\p{L}*[^.!?\n]{0,65}(?:карман|ниш)\p{L}*/iu.test(brief);

function sameObservedOutline(a: Shape, b: Shape) {
  const common = overlapOf(a, b);
  return !!common && width(common) >= Math.max(width(a), width(b)) * .94 &&
    height(common) >= Math.max(height(a), height(b)) * .94;
}

function repeatsNicheOutline(opening: Shape, front: Shape | undefined, observed: Shape) {
  if (!sameObservedOutline(opening, observed)) return false;
  if (!front || sameObservedOutline(front, observed)) return true;
  // A narrow strip beside the opening can be a jamb of the ordinary compartment.
  const widthRatio = width(front) / width(opening), heightRatio = height(front) / height(opening);
  return Math.min(widthRatio, heightRatio) < .25 || Math.max(widthRatio, heightRatio) < .65;
}

function observedPocket(niche: PhotoNiche, selected: Accessory[], brief: string, needVisibleSill = false): { pocket: Pocket; exactSill: boolean } | undefined {
  // Old observations called a flush reveal a shelf. Reuse the actual two visible edges when the brief specifies a pocket.
  const seats=selected.filter(item=>item.kind==='seat');
  if ((!needVisibleSill && (!asksPocket(brief) || niche.body.visual.pockets?.some(pocket=>pocket.shape==='inset'))) || !seats.length) return;
  const sharesLane=(a:Box,b:Box)=>Math.min(a[2],b[2])-Math.max(a[0],b[0])>=.60*Math.min(a[2]-a[0],b[2]-b[0]);
  const matches = selected.filter(item => item.kind === 'shelf' && item.projection !== 'projecting' &&
    seats.every(seat=>!sharesLane(item.bbox,seat.bbox)||item.bbox[3]<seat.bbox[1])).flatMap(shelf =>
    selected.filter(item => item.kind === 'light' && item.fixture !== 'round-flush' && shelf.bbox[1] > item.bbox[3] &&
      Math.min(shelf.bbox[2], item.bbox[2]) - Math.max(shelf.bbox[0], item.bbox[0]) >= (shelf.bbox[2] - shelf.bbox[0]) * .6)
      .map(light => ({ shelf, light })));
  if (matches.length === 1) {
    const [{ shelf, light }] = matches;
    return {pocket:{id:shelf.id,shape:'inset',opening:[shelf.bbox[0],light.bbox[1],shelf.bbox[2],shelf.bbox[1]],evidence:'visual'},exactSill:true};
  }
  if (needVisibleSill) return;
  const pairs = seats.flatMap(seat => selected.filter(item => item.kind === 'light' && item.fixture !== 'round-flush' &&
    item.bbox[3] < seat.bbox[1] && sharesLane(item.bbox,seat.bbox))
    .map(light=>({seat,light})));
  if(pairs.length!==1)return;
  const [{seat,light}]=pairs;
  return {pocket:{id:light.id,shape:'inset',opening:[light.bbox[0],light.bbox[1],light.bbox[2],seat.bbox[3]],evidence:'visual'},exactSill:false};
}

function seatFootprint(addon: Accessory, niche: PhotoNiche, hasPocket: boolean) {
  const inside=niche.inside, shape=shapeOnOwner(addon.bbox,niche.body);
  if (Math.abs(shape.bottom - inside.bottom) > Math.min(120, niche.body.height * .09)) return;
  const l = clamp(shape.left, inside.left, inside.right - 12), r = clamp(shape.right, l + 12, inside.right);
  const limit = Math.min(100, height(inside) / 4);
  const h = hasPocket && addon.thicknessMm !== undefined ? addon.thicknessMm : clamp(addon.thicknessMm ?? height(shape), 18, limit);
  const w = hasPocket ? addon.widthMm ?? r-l : r-l;
  if (hasPocket && (w > width(inside) + .05 || h > height(inside) + .05))
    throw modelError('MODEL_INVALID', 'Ниша — заданные размеры сиденья выходят за границы открытого отсека.');
  const left = clamp(blend(l,r) - w/2, inside.left, inside.right-w);
  return { bounds:{left,right:left+w,bottom:inside.bottom,top:inside.bottom+h}, observed:shape };
}

export function furnishPhotoNiches(layout: FastPerception, niches: PhotoNiche[], options: {
  veneer?: string; wallMaterial?:string; board: string; back: string; metal: string; lightKelvin?: number; assumptions: Set<string>; brief?: string;
  writtenShelfRequirements?: readonly string[];
  minimumSeatDepth?: ReadonlyMap<string,number>;
}) {
  const wallPanels: Wall[] = [], solids: NonNullable<WebSpec['solids']> = [];
  const panelReplacements = new Map<string, FreePanel[]>();
  const roundSockets = new Map<string, RoundNicheSocket[]>();
  const sections: PocketSectionProof[] = [];
  const consumed = new Map<string, string>(), groupOwners = new Map<string, string>();
  const byId = new Map(layout.accessories.map(addon => [addon.id, addon]));
  const bindings = new Map<PhotoNiche, Accessory[]>();
  const pocketPlans = new Map<PhotoNiche, Pocket[]>();
  const brief = options.brief ?? '';
  const requestedShelf=[brief,...options.writtenShelfRequirements??[]].some(text=>
    /отдельн\p{L}*\s+полк\p{L}*|полк\p{L}*\s+(?:(?:в|внутри)\s+)?(?:открыт\p{L}*\s+)?ниш\p{L}*|внутри\s+ниш\p{L}*[^.!?;\n]{0,35}полк\p{L}*/iu.test(text));
  const instructions = readConstructionInstructions(brief).pocket;
  const writtenSetback=authoredPocketSetback([...(options.writtenShelfRequirements??[]),brief].join('\n'))??instructions?.setbackMm;
  const requestedPocket = asksPocket(brief) || instructions !== undefined;
  const pocketScope = requestedPocket || layout.blocks.some(block => block.pockets?.some(pocket => pocket.shape === 'inset'));
  const required = pocketScope && (requestsDistinctPocketOpenings(brief) || writtenSetback !== undefined ||
    Object.values(authoredPocketBounds(brief)).some(value => value !== undefined));
  for (const block of layout.blocks) for (const pocket of block.pockets ?? []) {
    if (pocket.shape !== 'inset') continue;
    const candidates = niches.filter(niche => {
      if (niche.body.id !== block.id) return false;
      const opening = shapeOnOwner(pocket.opening, niche.body);
      const outer = pocket.wallFront && shapeOnOwner(pocket.wallFront, niche.body);
      return occupied(opening, niche.inside) >= width(opening) * height(opening) * .65 &&
        (!outer || occupied(outer, niche.inside) > 0);
    });
    if (candidates.length !== 1) {
      if (required || pocket.evidence === 'brief')
        throw modelError('MODEL_INVALID', 'Ниша — карман нельзя однозначно совместить с открытым отсеком. Проверьте границы проёма.');
      options.assumptions.add(unconfirmedPocket);
      continue;
    }
    const target = candidates[0];
    // A second reading of the full open compartment gives no separate front plane or aperture.
    if (!required && !requestedPocket && pocket.evidence !== 'brief' && repeatsNicheOutline(
        shapeOnOwner(pocket.opening, target.body), pocket.wallFront && shapeOnOwner(pocket.wallFront, target.body), target.observed)) {
      options.assumptions.add(unconfirmedPocket);
      continue;
    }
    const plans = pocketPlans.get(target) ?? [];
    pocketPlans.set(target, [...plans, pocket]);
  }
  const readings = new Map([...pocketPlans].map(([niche, candidates]) =>
    [niche, consolidatePocketObservations(candidates, brief)]));
  const hasAlias = (niche: PhotoNiche, id: string) => readings.get(niche)?.some(item => item.aliases.includes(id));
  for (const addon of layout.accessories) {
    let owner = addon.parentId;
    const parents: Accessory[] = [];
    while (byId.has(owner)) {
      const parent = byId.get(owner)!;
      parents.push(parent);
      owner = parent.parentId;
    }
    if (addon.kind === 'slats') continue;
    const candidates = niches.filter(niche => {
      if (niche.body.id !== owner) return false;
      if (parents.some(part => part.kind === 'slats' || part.kind === 'panel' && outsideCabinet(shapeOnOwner(part.bbox, niche.body), niche.body)))
        return false;
      const a = shapeOnOwner(addon.bbox, niche.body), b = niche.observed;
      if (outsideCabinet(a, niche.body)) return false;
      if (addon.pocketId && hasAlias(niche, addon.pocketId)) return true;
      if (addon.pocketId && niches.some(other => other.body.id === owner && hasAlias(other, addon.pocketId!))) return false;
      const x = blend(a.left, a.right), y = blend(a.bottom, a.top);
      const inset = addon.kind === 'seat' ? Math.min(100, niche.body.height * .08) : 30;
      const centerInOpening = x >= b.left && x <= b.right && y >= Math.min(b.bottom, niche.inside.bottom) - inset && y <= b.top + 30 &&
        Math.min(a.right, b.right) - Math.max(a.left, b.left) >= width(a) * .60;
      return centerInOpening || addon.kind === 'hooks' && hookAtNicheEdge(a, niche);
    });
    if (candidates.length !== 1) continue;
    const niche = candidates[0], list = bindings.get(niche) ?? [];
    const canonical = addon.pocketId && readings.get(niche)?.find(item => item.aliases.includes(addon.pocketId!))?.pocket.id;
    list.push(canonical ? { ...addon, pocketId: canonical } : addon);
    bindings.set(niche, list);
  }
  const lightObserved = layout.accessories.some(addon => addon.kind === 'light');
  const removeProjection = instructions?.forbidProjectingShelf;
  let lights = 0;
  for (const niche of niches) {
    const selected = bindings.get(niche) ?? [], inside = niche.inside, body = niche.body;
    let inferred = observedPocket(niche, selected, brief);
    const readingsForNiche = readings.get(niche) ?? (inferred ? [{ pocket:inferred.pocket, aliases:[inferred.pocket.id] }] : []);
    // A literal LED requirement can be assigned without ambiguity when there is a single niche.
    const useDefaultLight = options.lightKelvin !== undefined && !lightObserved && niches.length === 1;
    if (!selected.length && !options.veneer && !useDefaultLight && !readingsForNiche.length) continue;
    const wallMaterial = options.wallMaterial ?? options.veneer ?? options.board;
    const shelfMaterial = options.veneer ?? options.board;
    const t = material(wallMaterial).thickness;
    const rearFace = round(body.depth - material(options.back).thickness - t);
    const seats = new Map(selected.filter(item=>item.kind==='seat').flatMap(item=>{
      const placed=seatFootprint(item,niche,Boolean(readingsForNiche.length));
      return placed ? [[item.id,placed] as const] : [];
    }));
    const markers = selected.flatMap(item=>item.kind==='shelf'||item.kind==='light'&&item.fixture!=='round-flush' ? [{kind:item.kind,
      bounds:shapeOnOwner(item.bbox,body),pocketId:item.pocketId,projecting:item.projection==='projecting'}] : []);
    const scoped = layout.blocks.length === 1 && pocketPlans.size <= 1 && (!inferred || niches.length === 1);
    const exact = [...new Set(readingsForNiche.flatMap(({pocket}) =>
      pocket.evidence === 'brief' && pocket.setbackMm !== undefined ? [pocket.setbackMm] : []))];
    if (exact.length > 1) throw modelError('MODEL_INVALID', 'В общей стенке указаны разные отступы её задней плоскости. Уточните отступ кармана.');
    const picture = body.visual.bbox;
    const solve = (planned: typeof readingsForNiche) => solvePocketOpenings({
      readings:planned.map(reading => ({ ...reading, bounds:shapeOnOwner(reading.pocket.opening,body),
        back:reading.pocket.back && shapeOnOwner(reading.pocket.back,body),
        wallFront:reading.pocket.wallFront && shapeOnOwner(reading.pocket.wallFront,body) })),
      cover:inside, unitX:body.width/(picture[2]-picture[0]), unitY:body.height/(picture[3]-picture[1]),
      seats:[...seats.values()], markers, wallThickness:t, elevation:body.y, brief, scoped, assumptions:options.assumptions,
    });
    let resolution = solve(readingsForNiche);
    const strict = resolution.strict || required;
    if (!strict && !resolution.openings.length && readingsForNiche.length && !inferred) {
      inferred = observedPocket(niche, selected, brief, true);
      if (inferred) resolution = solve([{ pocket:inferred.pocket, aliases:[inferred.pocket.id] }]);
    }
    const fixedSeat = Math.max(0,...selected.flatMap(item => item.kind === 'seat' && item.depthMm !== undefined ? [item.depthMm] : []));
    const setback = exact[0] ?? (scoped && resolution.openings.length === 1 ? writtenSetback : undefined);
    const requiredSeats=selected.filter(item=>seats.has(item.id)).flatMap(seat=>{
      const minimum=options.minimumSeatDepth?.get(seat.id);
      return minimum===undefined?[]:[{minimum,frontSpace:seat.depthMm===undefined?seatFrontAllowance:0}];
    });
    const maximumSeat=rearFace-niche.clearFront-(setback??t+10);
    if(resolution.openings.length&&fixedSeat>maximumSeat+.05&&requiredSeats.length)
      throw seatClearanceConflict(body.depth,maximumSeat,fixedSeat);
    let possibleWall = resolution.openings.length ?
      pocketFrontPlane(rearFace, niche.clearFront, t, setback, fixedSeat, options.assumptions, !strict) : undefined;
    const reserve = Math.max(0,...requiredSeats.map(({minimum,frontSpace})=>minimum+frontSpace));
    if(possibleWall!==undefined&&setback===undefined&&reserve>possibleWall-niche.clearFront+.05&&maximumSeat>=reserve){
      possibleWall=pocketFrontPlane(rearFace,niche.clearFront,t,undefined,reserve,options.assumptions);
    }
    const openings = possibleWall === undefined ? [] : resolution.openings;
    if (!openings.length && readingsForNiche.length) options.assumptions.add(unconfirmedPocket);
    const wallZ = possibleWall === undefined ? rearFace : round(possibleWall);
    const clearDepth = wallZ - niche.clearFront;
    if (clearDepth < 32 || width(inside) < 35 || height(inside) < 35) {
      if (strict && openings.length) throw modelError('MODEL_INVALID', 'Ниша — двойная стенка не помещается в открытом отсеке.');
      continue;
    }
    const wall: Wall = { id: niche.id, name: 'Отделка открытой ниши', yaw: body.yaw, ...pose(body, [inside.left, inside.bottom, wallZ]),
      width: round(width(inside)), height: round(height(inside)), materialId: wallMaterial };
    const groupId = nichePartId(niche.id, 'panel-assembly');
    groupOwners.set(groupId, niche.moduleId);
    wallPanels.push(wall);
    let rear: Wall | undefined;
    let section: PocketSectionProof | undefined;
    if (openings.length) {
      if(setback===undefined&&seats.size)options.assumptions.add(pocketDepthEstimatePrefix+round(rearFace-wallZ)+
        ' мм между передней и задней плоскостями. Размер рассчитан по глубине корпуса с учётом места для сиденья.');
      rear = { ...wall, id: nichePartId(niche.id, 'rear'), name: 'Задняя стенка кармана', ...pose(body, [inside.left, inside.bottom, rearFace]) };
      wallPanels.push(rear);
      groupOwners.set(nichePartId(rear.id,'panel-assembly'), niche.moduleId);
      const lining=buildPocketLining({ id: niche.id, groupId, owner: body, cover: inside, openings,
        frontFace:wallZ, rearFace, materialId:wallMaterial, thickness:t, construction:requestedPocketFrontConstruction(brief) });
      panelReplacements.set(niche.id, lining);
      const fronts=lining.filter(part=>part.name==='Передняя стенка кармана');
      const sills=openings.flatMap(({id,bounds})=>{
        const panelId=nichePartId(niche.id,`${id}-sill`);
        return lining.some(part=>part.id===panelId) ? [{id:panelId+'/panel',top:bounds.bottom}] : [];
      });
      section={ owner:body,moduleId:niche.moduleId,frontFace:wallZ,rearFace,thickness:t,materialId:wallMaterial,
        frontPanelIds:fronts.map(part=>part.id+'/panel'),rearPanelId:rear.id+'/panel',liners:lining.filter(part=>!fronts.includes(part)).map(part=>part.id+'/panel'),
        sills,seatIds:[],openings };
      sections.push(section);
      if (inferred?.exactSill) options.assumptions.add('Проём кармана принят по видимой линии подсветки и нижнему откосу на общем виде.');
    }
    const halfYaw = body.yaw * Math.PI / 360;
    const add = (id: string, name: string, role: string, materialId: string, x: number, y: number, depth: number, w: number, h: number, radius = 0, z = wallZ - depth) => {
      solids.push(freeSolidSchema.parse({ id, name, groupId, role, materialId,
        ...pose(body, [x, y, z]), rotation: [0, Math.sin(halfYaw), 0, Math.cos(halfYaw)],
        geometry: { kind: 'extrusion', height: round(depth), contours: [roundedRect(round(w), round(h), radius)] } }));
    };
    function lightInPocket(id: string, kelvin: number, r: Shape, left = r.left, right = r.right) {
      const l = Math.max(r.left, left), w = Math.min(r.right, right) - l;
      const d = Math.min(12, rearFace - wallZ - t);
      if (w <= 0 || d <= 0) return false;
      add(id, `Встроенный LED ${kelvin} K`, 'lighting', 'component-light-diffuser', l, r.top - 8, d, w, 8, 0, wallZ + t);
      lights++;
      return true;
    }
    const separateBoards=new Map<string,{wall:Wall;shape:Shape;thickness:number}>();
    const hookParents=new Set(selected.filter(item=>item.kind==='hooks').map(item=>item.parentId));
    for(const part of selected){
      if(!body.visual.photoFrontAspect||part.kind!=='panel'||!hookParents.has(part.id)||
        part.projection!=='projecting'&&part.thicknessMm===undefined)continue;
      const observed=shapeOnOwner(part.bbox,body);
      const shape={...observed,right:part.widthMm===undefined?observed.right:observed.left+part.widthMm,
        top:part.heightMm===undefined?observed.top:observed.bottom+part.heightMm};
      const stock=materialOptions().find(item=>item.id===part.finish&&(item.kind==='board'||item.kind==='front'))??material(wallMaterial);
      const thickness=part.thicknessMm??stock.thickness;
      const area=width(shape)*height(shape);
      if(area<=0||occupied(shape,inside)<area-.05||clearDepth-thickness<8||openings.some(hole=>occupied(hole.bounds,shape)>.1)||
        [...seats.values()].some(seat=>occupied(seat.bounds,shape)>.1))
        throw modelError('MODEL_INVALID','Уточните, где крепится отдельная доска с крючками относительно кармана и сиденья.');
      const board:Wall={id:part.id,name:'Монтажная доска для крючков',yaw:body.yaw,materialId:stock.id,thickness,
        ...pose(body,[shape.left,shape.bottom,wallZ-thickness]),width:round(width(shape)),height:round(height(shape))};
      separateBoards.set(part.id,{wall:board,shape,thickness});
      wallPanels.push(board);
      groupOwners.set(nichePartId(board.id,'panel-assembly'),niche.moduleId);
    }
    for (const addon of selected) {
      const pocketId = addon.pocketId && resolution.aliases.get(addon.pocketId);
      const shape = shapeOnOwner(addon.bbox, body);
      const l = clamp(shape.left, inside.left, inside.right - 12), r = clamp(shape.right, l + 12, inside.right);
      const w = r - l;
      const y = clamp(shape.bottom, inside.bottom, inside.top - 10);
      const x = blend(l,r), yc = blend(shape.bottom,shape.top);
      const aligned = openings.filter(({bounds:b}) => x >= b.left && x <= b.right && yc >= b.bottom - 22 && yc <= b.top + 22);
      const pocket = openings.find(hole => hole.id === pocketId) ?? (aligned.length===1 ? aligned[0] : undefined);
      const sameLane = (b:Shape) => Math.min(r,b.right)-Math.max(l,b.left)>=w*.65;
      const mayAliasShelf = addon.projection !== 'projecting' || removeProjection;
      const flushSill = openings.some(({bounds:b}) =>
        sameLane(b) && Math.min(Math.abs(b.bottom-shape.top),Math.abs(b.bottom-shape.bottom))<=22);
      const headerAlias = openings.some(({bounds:b})=>sameLane(b) && b.top>=shape.bottom-22 && b.top<=shape.top+22 &&
        markers.some(marker=>marker.kind==='light'&&sameLane(marker.bounds)&&occupied(marker.bounds,shape)>0));
      const seatConflict = openings.length>0 && [...seats.values()].some(seat=>sameLane(seat.bounds) && occupied(shape,seat.bounds)>0);
      const seatAlias = seatConflict || openings.length>0 && [...seats.values()].some(seat=>sameLane(seat.bounds) &&
        (occupied(shape,seat.observed)>0 || occupied(shape,seat.bounds)>0));
      const unbuiltReturn = addon.pocketId && mayAliasShelf && addon.depthMm === undefined &&
        body.visual.pockets?.some(candidate => candidate.id === addon.pocketId) && !openings.some(hole => hole.id === pocketId);
      if (addon.kind==='shelf' && mayAliasShelf &&
          (unbuiltReturn || flushSill || ((headerAlias||seatAlias) && addon.projection!=='inset' && (removeProjection || addon.depthMm===undefined)))) {
        consumed.set(addon.id, body.id);
        continue; // Returns and duplicate edges around the seat or light belong to the pocket assembly.
      }
      const insidePocket = !!pocket && occupied(shape, pocket.bounds) >= width(shape)*height(shape)*.75;
      const support = insidePocket && rear ? rear : wall;
      if (addon.kind === 'panel') {
        consumed.set(addon.id, body.id);
        continue;
      }
      if (addon.kind === 'hooks' && addon.count) {
        const board=separateBoards.get(addon.parentId);
        const boundary = board?.shape ?? (support === rear && pocket ? pocket.bounds : inside);
        const span = Math.min(width(shape), width(boundary));
        const h = Math.min(clamp(height(shape), 10, 70), height(boundary));
        const left = clamp(shape.left, boundary.left, boundary.right - span);
        // A nominal hook smaller than the observed box keeps its photographed centre.
        const bottom = clamp(blend(shape.bottom,shape.top)-h/2, boundary.bottom, boundary.top - h);
        const projection = Math.min(38, board ? clearDepth-board.thickness : support === rear ? rearFace - wallZ - t : clearDepth);
        const row = { left, right: left + span, bottom, top: bottom + h };
        if (occupied(shape, boundary) < width(shape) * height(shape) * (board?.shape ? .82 : .22) || span < addon.count * 8 || h < 10 || projection < 8 ||
          !board && support === wall && openings.some(({bounds}) => occupied(row, bounds) > .1))
          throw modelError('MODEL_INVALID', 'Ряд крючков не помещается на сплошной опоре ниши. Уточните положение крючков.');
        const hw = clamp(span / (addon.count * 2.4), 6, 20);
        const mounted=board?.wall??support, origin=board?.shape??inside;
        const visual = body.visual.bbox;
        const centres = addon.hookCenters?.map(x => round((x - visual[0]) * body.width / (visual[2] - visual[0]) - left));
        (mounted.hookRows ??= []).push({ count: addon.count, x: round(left - origin.left), y: round(bottom - origin.bottom),
          width: round(span), hookWidth: round(hw), height: round(h), projection: round(projection), materialId: options.metal,
          ...(centres ? { centres } : addon.count > 1 ? { spacing: (round(span) - round(hw)) / (addon.count - 1) } : {}) });
      } else if (addon.kind === 'shelf') {
        const shelfStock = material(shelfMaterial);
        if (marksOpeningBoundary(addon, shape, niche, shelfStock.thickness, requestedShelf)) {
          consumed.set(addon.id, body.id);
          continue;
        }
        if (seatConflict && support===wall) throw modelError('MODEL_INVALID','Ниша — отдельная полка пересекает сиденье. Уточните положение полки.');
        const available = support === rear ? rearFace - wallZ - t : clearDepth;
        const depth = Math.min(addon.depthMm ?? Math.max(35, available * .48), available);
        if (openings.length && addon.depthMm !== undefined && addon.depthMm > available + .05)
          throw modelError('MODEL_INVALID', 'Ниша — заданная полка выступает из своего отсека. Уточните её глубину.');
        const thick = addon.thicknessMm ?? shelfStock.thickness;
        if (thick > height(inside) - 5) continue;
        (support.shelves ??= []).push({ id: addon.id, name: 'Полка открытой ниши', x: round(l - inside.left),
          y: round(clamp(y, inside.bottom, inside.top - thick) - inside.bottom), width: round(w), depth: round(depth),
          thickness: thick, materialId: shelfMaterial });
        if (addon.depthMm === undefined) options.assumptions.add('Глубина полки открытой ниши принята по доступному проёму и требует сверки.');
      } else if (addon.kind === 'light') {
        const kelvin = options.lightKelvin ?? 3000;
        if(addon.fixture==='round-flush'){
          if((addon.count??1)!==1)throw modelError('MODEL_INVALID','Для каждого круглого светильника требуется отдельный центр.');
          const existing=roundSockets.get(support.id)??[];
          const mounted=mountRoundNicheLight({id:addon.id,groupId,frame:body,cover:support===rear&&pocket?pocket.bounds:inside,observed:shape,
            face:support===rear?rearFace:wallZ,stock:t,kelvin,diameterMm:addon.widthMm,pattern:addon.lightPattern,existing});
          existing.push(mounted.socket);
          roundSockets.set(support.id,existing);
          solids.push(...mounted.solids);
          lights++;
          options.assumptions.add('Круглые светильники показаны заподлицо под прозрачными накладками. Монтажный диаметр и артикул требуют сверки.');
        } else if (!pocket || !lightInPocket(addon.id,kelvin,pocket.bounds,l,r)) {
          add(addon.id, `Встроенный LED ${kelvin} K`, 'lighting', 'component-light-diffuser', l,
            clamp(y, inside.bottom + 12, inside.top - 8), 12, w, 8);
          lights++;
        }
      } else if (addon.kind === 'seat') {
        const seat=seats.get(addon.id)?.bounds;
        if (!seat)continue;
        const h=height(seat), seatWidth=width(seat);
        if (openings.length && openings.some(({bounds}) => overlapOf(seat,bounds)))
          throw modelError('MODEL_INVALID', 'Ниша — сиденье попадает в проём кармана и теряет опору у передней стенки. Уточните высоту сиденья.');
        const depth = openings.length && addon.depthMm !== undefined ? addon.depthMm :
          clamp(addon.depthMm ?? clearDepth - seatFrontAllowance, 24, clearDepth);
        const minimum=options.minimumSeatDepth?.get(addon.id);
        if(minimum!==undefined&&depth<minimum-.05)throw seatClearanceConflict(body.depth,depth,minimum);
        add(addon.id, 'Мягкое сиденье', 'seat', 'component-upholstery-neutral', seat.left, seat.bottom, depth, seatWidth, h,
          Math.min(h * .2, seatWidth / 5, 12));
        section?.seatIds.push(addon.id+'/solid');
        options.assumptions.add('Обивка, наполнение и монтаж мягкого сиденья требуют выбора перед изготовлением.');
      } else continue;
      consumed.set(addon.id, body.id);
    }
    if (useDefaultLight) {
      if (openings.length===1 && lightInPocket(nichePartId(niche.id,'light'), options.lightKelvin!, openings[0].bounds)) {
        options.assumptions.add('Линия света размещена внутри кармана под верхним откосом.');
        continue;
      }
      if (openings.length) continue;
      add(nichePartId(niche.id,'light'), `Встроенный LED ${options.lightKelvin} K`, 'lighting', 'component-light-diffuser', inside.left + 8,
        inside.top - 8, 12, width(inside) - 16, 8);
      lights++;
      options.assumptions.add('Линия света поставлена под верхней опорой ниши. Монтажная отметка требует сверки по месту.');
    }
  }
  if (!panelReplacements.size) {
    if (required) throw modelError('MODEL_INVALID', 'Ниша — не удалось выделить верх и нижний откос кармана в двойной стенке. Укажите его границы на исходном виде.');
    if (asksPocket(brief)) options.assumptions.add(unconfirmedPocket);
  }
  if (lights && options.lightKelvin === undefined) options.assumptions.add('Для наблюдаемой подсветки показан тёплый свет 3000 K; цветовая температура уточняется.');
  if(options.minimumSeatDepth&&[...options.minimumSeatDepth.keys()].some(id=>!consumed.has(id)))
    throw modelError('MODEL_INVALID','Не удалось разместить сиденье на опоре под открытым отсеком. Укажите отметку и глубину сиденья.');
  return { wallPanels, solids, consumed, groupOwners, lights, panelReplacements, roundSockets, sections };
}
