import { rotateY, transformedAabb, yawMatrix } from '@bazis/geometry';
import type { z } from 'zod';
import { explicitEnvelope, resolveCaseworkDepthDatum, statedCaseworkDepthDatum, withoutDepthFittingExclusions,
  type CaseworkDepthDatum, type Envelope } from './dimensions.js';
import { reconcileInteriorBoards, repeatedOpeningAxis, requestsSharedInterior } from './interior-observations.js';
import { declaredCatalogStock, descriptiveSheetPreview, photoMaterialSchedule, printedSheetStock } from './fast-stock.js';
import { verifyCaseworkConstruction } from './casework-construction-check.js';
import { buildProfiledCabinet, profiledDrawerStock, profiledRunnerCount, scheduledWallHangers } from './casework-profile-construction.js';
import { applyCaseworkFacadeProfile } from './casework-profile-overlay.js';
import { photographedCornerBands } from './fast-appearance-corners.js';
import { visibleSlatMountAssumption } from './fast-appearance-slats.js';
import { documentsIndependentShelves } from './fast-measured-wall.js';
import { locateRearGripRows } from './drawer-photo-datums.js';
import { authoredFacadeFinishes } from './fast-appearance-materials.js';
import { specifiedUpperTreatment } from './fast-appearance-topology.js';
import { readConstructionInstructions } from './construction-evidence.js';
import { requestedDrawerFrontFit, type DrawerFrontFit } from './casework-front-fit.js';
import { applyPhotoCaseworkHardware, describedCaseworkName, photoCaseworkHardware } from './fast-casework-hardware.js';
import { furnishPhotoNiches, outsideCabinet, type PhotoNiche } from './fast-casework-niche.js';
import { seatedCaseworkRequirement } from './seated-casework-depth.js';
import { cutRoundNicheSockets } from './fast-casework-niche-light.js';
import { addPhotoLegs, checkPhotoLegs, resolvePhotoMount, viewAboveLegs } from './fast-casework-niche-mount.js';
import { addPhotoCasters, type MeasuredCasterFit } from './photo-casters.js';
import { discardDisplacedProjectingPulls, localizedProjectingPull, photoPullOwner, specifiesUniformDoorPulls } from './casework-pull-localization.js';
import { requestedCasterFit } from './photo-caster-instructions.js';
import { verifyPocketSections } from './fast-casework-niche-pocket.js';
import { reconcilePhotoCaseworkLayout, underSeatDrawerAssumptions } from './fast-casework-observation.js';
import { resolvePhotographicVerticalRows } from './fast-casework-repeat.js';
import { fastPerceptionSchema, type FastPerception } from './fast-perception.js';
import { caseworkEnvelopeOutlier, closedCaseworkBounds, measuredBoardConflict, verifyCompiledFastCasework, type CheckGroup, type FastCaseworkCheck, type FastStockProof,
  type WallShelfCheck } from './fast-casework-verify.js';
import { cutFastWallPanels, type WallStep } from './fast-casework-wall.js';
import type { SourceNote } from './reference-context.js';
import { verifiedReferenceCounts } from './reference-intent.js';
import { compileScene } from './scene.js';
import { verifySharedSides } from './shared-sides.js';
import { freePanelSchema, material, materialOptions, modelError, webSpecSchema, type Scene, type Vec3, type WebSpec } from './spec.js';
import { acceptsSeparateFrontSeam, buildStorageComposition, storageCompositionSchema, storageConstructionLimits, storageWallShelfId } from './storage-composition.js';
import { storageWidthBudget } from './storage-dimensions.js';
import { readMeasuredShelfSpecification } from './measured-shelf-specification.js';
import { applyStorageEnvelopes } from './storage-envelope.js';
import { specifiedStorageInventory } from './storage-inventory.js';
import { applyStorageOrder, recordStorageHardware, storageOrder } from './storage-order.js';
export { reconcilePhotoCaseworkLayout } from './fast-casework-observation.js';

/** Local drawing coordinates are in mm from the left edge and floor of a single elevation. */
export type FastCaseworkView = {
  image?: number;
  bounds: { left: number; top: number; right: number; bottom: number };
  widthMm: number; heightMm: number; depthMm?: number; plinthMm?: number;
  shells?: readonly { leftMm: number; rightMm: number; widthMm: number; topMm: number; clearWidthMm?: number;
    sharedSides?: { left?: true; right?: true } }[];
  columns?: readonly { leftMm: number; rightMm: number; clearWidthMm?: number; bottomMm: number; topMm: number;
    clearWidthSource?: string; shelfLevelsMm: readonly number[]; shelves?: readonly { levelMm: number; confirmed: boolean }[];
    rodLevelsMm?: readonly number[] }[];
  topBox?: { heightMm: number; bottomMm: number; clearHeightMm?: number };
  unresolved?: readonly string[];
};

type Composition = z.input<typeof storageCompositionSchema>;
type Block = Composition['blocks'][number];
type Bay = Block['bays'][number];
type Zone = Bay['zones'][number];
type Front = NonNullable<Bay['front']>;
type Yaw = NonNullable<Block['yaw']>;
type Wall = NonNullable<Composition['wallPanels']>[number];
type VisualBlock = FastPerception['blocks'][number];
type Accessory = FastPerception['accessories'][number];
type Face = VisualBlock['faces'][number];
type Box = readonly [left: number, top: number, right: number, bottom: number];
type Column = NonNullable<FastCaseworkView['columns']>[number];
type Shell = { left: number; width: number; height: number; clear?: number; sharedSides?: Block['sharedSides'] };
type Shape = { left: number; right: number; bottom: number; top: number };
type Leaf = { face: Face; shape: Shape; pull?: Shape; openingCell?:true };
type Placed = { visual: VisualBlock; view?: FastCaseworkView; id: string; name: string; width: number; height: number; depth: number;
  x: number; y: number; z: number; yaw: Yaw; plinth: number; signedDepth: boolean; signedPlinth: boolean;
  requestedDepth?: number; depthIncludesFittings?: boolean; mounting?: ReturnType<typeof resolvePhotoMount>['mounting'];
  signedSectionEnvelope?: boolean; signedBodyEnvelope?: boolean;
  legs?: ReturnType<typeof resolvePhotoMount>['legs'] };

const gap = 2;
const eps = .05;
const round = (value: number) => Math.round(value * 1000) / 1000;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const close = (a: number, b: number, tolerance = .2) => Math.abs(a - b) <= tolerance;
const width = (box: Box) => box[2] - box[0];
const height = (box: Box) => box[3] - box[1];
const middle = (lo: number, hi: number) => (lo + hi) / 2;
const overlap = (a: number, b: number, c: number, d: number) => Math.max(0, Math.min(b, d) - Math.max(a, c));
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
const ordinaryBoard = 'board-oak';
const silverMirror = 'front-mirror-silver-4';
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function fail(message: string): never { throw modelError('MODEL_INVALID', message); }

function cabinetYaw(raw = 0): Yaw {
  const yaw = ((raw % 360) + 360) % 360;
  if (yaw === 0 || yaw === 90 || yaw === 180 || yaw === 270) return yaw;
  return fail('Сборка по фронтальному виду поддерживает подтверждённый поворот корпуса с шагом 90°.');
}

function literalSize(text: string, label: string) {
  const match = new RegExp('(?:^|[^\\p{L}])(?:' + label + ')\\s*[:=–—-]?\\s*(\\d+(?:[.,]\\d+)?)\\s*(мм|см|мм\\.|mm|cm|м)(?!\\p{L})', 'iu').exec(text);
  if (!match) return;
  return Number(match[1].replace(',', '.')) * (/^см|^cm/iu.test(match[2]) ? 10 : match[2] === 'м' ? 1000 : 1);
}

type RecessSizes = Partial<Record<'length' | 'width' | 'depth', number>>;
const recessLabel = /фрезерованн\p{L}*\s+(?:ручк|захват)\p{L}*|(?:ручк|захват)\p{L}*\s+фрезерованн\p{L}*/iu;
function recessMeasurements(text: string): { envelopeText: string; sizes: RecessSizes } {
  const values = { length: new Set<number>(), width: new Set<number>(), depth: new Set<number>() };
  const envelopeText = text.split(/([;\n!?]|\.(?!\d))/u).map(clause => {
    const label = recessLabel.exec(clause);
    if (!label) return clause;
    const start = label.index + label[0].length;
    const context = clause.slice(start);
    const exact = !/примерн|ориентировоч|оценоч|прикин|на глаз/iu.test(clause);
    const withoutSizes = context.replace(/(?<!\p{L})(длин(?:а|ой)|ширин(?:а|ой)|глубин(?:а|ой))\s*(?:[:=–—-]\s*)?(\d+(?:[.,]\d+)?)\s*(мм|см|mm|cm)(?!\p{L})/giu,
      (measurement, label: string) => {
        const key = /^длин/iu.test(label) ? 'length' : /^ширин/iu.test(label) ? 'width' : 'depth';
        const value = literalSize(measurement, label);
        if (exact && value !== undefined && value > 0) values[key].add(value);
        return ' ';
      });
    return clause.slice(0, start) + withoutSizes;
  }).join('');
  const sizes: RecessSizes = {};
  for (const key of ['length', 'width', 'depth'] as const) if (values[key].size === 1) sizes[key] = [...values[key]][0];
  return { envelopeText, sizes };
}

function prohibitsProtrudingPulls(text: string) {
  const wording = withoutDepthFittingExclusions(text).toLowerCase().replaceAll('ё', 'е');
  if (/не\s+(?:обязательно|нужно)\s+без\s+(?:выступающ\p{L}*\s+)?ручек/u.test(wording)) return false;
  return /(?<!\p{L})(?:без\s+|(?:не\s+(?:добавля\p{L}*|устанавлива\p{L}*|предусматрива\p{L}*|став\p{L}*|дела\p{L}*|нужн\p{L}*|использу\p{L}*)|убер\p{L}*|исключ\p{L}*)\s+)(?:люб\p{L}*\s+)?(?:(?:выступающ\p{L}*|наружн\p{L}*|накладн\p{L}*)\s+)?руч(?:ек|к\p{L}*)(?!\p{L})/u.test(wording);
}

export function nominalDepth(text: string) {
  return /(?<!\p{L})(?:глубин|габарит|размер)\p{L}*\s+(?:(?:самого|закрытого)\s+)?(?:корпуса|каркаса)(?!\p{L})|(?:без\s+уч[её]та|не\s+считая|исключая)\s+(?:(?:вылет|выступающ|наружн)\p{L}*\s+){0,2}ручек/iu.test(text);
}

function dimensionsDeclared(brief: string, latest?: string): Envelope {
  return Object.fromEntries(Object.entries({
    width: literalSize(brief, 'ширина|width'), height: literalSize(brief, 'высота|height'), depth: literalSize(brief, 'глубина|depth'),
    ...explicitEnvelope(brief), ...explicitEnvelope(latest ?? ''),
  }).filter(([, amount]) => amount !== undefined));
}

function printedDepths(lines: readonly string[]) {
  return lines.flatMap(text => text.split(/[;\n]|\.(?=\s+\p{L})/u)).flatMap(line => {
    if (!/блок|издели|композици|шкаф|корпус|стеллаж|пенал|тумб/iu.test(line) || /приблизительно|примерно|ориентировочно/iu.test(line)) return [];
    const size = explicitEnvelope('Габарит: ' + line);
    if (size.width === undefined || size.height === undefined || size.depth === undefined) return [];
    const datum = statedCaseworkDepthDatum(line);
    const owner = line.split(/\d/u,1)[0];
    const bodyOnlyEnvelope = /(?:габарит|размер)\p{L}*\s+(?:(?:самого|закрытого)\s+)?(?:корпуса|каркаса)(?!\p{L})|^\s*(?:(?:лев|прав|средн|наружн|закрыт)\p{L}*\s+){0,2}(?:корпус|каркас)(?!\p{L})/iu.test(owner);
    const side = /лев\p{L}*\s+(?:корпус|каркас|блок|шкаф|изделие)/iu.test(owner) ? 'left'
      : /прав\p{L}*\s+(?:корпус|каркас|блок|шкаф|изделие)/iu.test(owner) ? 'right' : undefined;
    return [{ ...size, datum, side, bodyOnlyEnvelope,
      bodyOnly: datum ? datum === 'closed-panels' : nominalDepth(line) || /^\s*(?:наружн\p{L}*\s+)?(?:корпус|каркас)(?!\p{L})/iu.test(line) }];
  });
}

function matchViews(blocks: VisualBlock[], views: readonly FastCaseworkView[], drawingImages: ReadonlySet<number>) {
  const selected = new Map<VisualBlock, FastCaseworkView>();
  const remaining = new Set(views);
  for (const block of blocks) {
    const d = block.dimensions;
    const source = d?.sourceImage && drawingImages.has(d.sourceImage) ? d.sourceImage : undefined;
    const size = d?.widthMm !== undefined || d?.heightMm !== undefined;
    if (!size && source === undefined) continue;
    const matches = [...remaining].filter(view => (source === undefined || view.image === undefined || view.image === source) &&
      (d?.widthMm === undefined || close(d.widthMm, view.widthMm)) && (d?.heightMm === undefined || close(d.heightMm, view.heightMm)));
    if (matches.length === 1) {
      selected.set(block, matches[0]);
      remaining.delete(matches[0]);
    }
  }
  const unmatched = blocks.filter(block => !selected.has(block));
  if (unmatched.length && unmatched.length === remaining.size) {
    const drawings = [...remaining].sort((a, b) => (a.image ?? 0) - (b.image ?? 0) || a.bounds.left - b.bounds.left);
    const sameSheet = drawings.every(view => view.image === drawings[0].image);
    unmatched.forEach((block, i) => {
      const view = drawings[i], d = block.dimensions;
      const source = d?.sourceImage && drawingImages.has(d.sourceImage) ? d.sourceImage : undefined;
      if ((sameSheet || unmatched.length === 1 || source === view.image) &&
          (source === undefined || view.image === undefined || source === view.image) &&
          (d?.widthMm === undefined || close(d.widthMm, view.widthMm)) && (d?.heightMm === undefined || close(d.heightMm, view.heightMm)))
        selected.set(block, view);
    });
  }
  return selected;
}

function placement(layout: FastPerception, views: readonly FastCaseworkView[], brief: string, notes: readonly SourceNote[],
  assumptions: Set<string>, numeric: Envelope, requestText?: string, depthDatum?: CaseworkDepthDatum): Placed[] {
  const written = notes.filter(note => note.role === 'specification' && (!note.needsOriginal || note.transcribed)).flatMap(note => note.requirements);
  const requestedFacts = printedDepths([requestText ?? brief]);
  const depthFacts = [...requestedFacts,...printedDepths(written)];
  const scopedDepth = layout.blocks.length === 1 ? resolveCaseworkDepthDatum(brief,requestText,depthDatum==='including-hardware'?depthDatum:undefined) : undefined;
  const signedDepthFacts = printedDepths(notes.filter(note=>note.role==='specification'&&note.transcribed&&!note.needsOriginal).flatMap(note=>note.requirements));
  const signedSectionFacts = [...requestedFacts,...signedDepthFacts];
  const visual = [...layout.blocks].sort((a, b) => a.bbox[0] - b.bbox[0]).map(block => layout.blocks.length !== 1 ? block : ({
    ...block, dimensions: { ...block.dimensions,
      ...(numeric.width !== undefined && { widthMm: numeric.width }), ...(numeric.height !== undefined && { heightMm: numeric.height }),
    },
  }));
  const matched = matchViews(visual, views, new Set(layout.sources.filter(item => item.role === 'drawing').map(item => item.image)));
  const draft = visual.map((block, index) => {
    const d = block.dimensions, view = matched.get(block);
    return {
      id: block.id, name: (block.name ?? (visual.length === 1 ? 'Шкаф' : `Блок ${index + 1}`)).slice(0, 140),
      width: numeric.width ?? view?.widthMm ?? d?.widthMm ?? Math.max(100, width(block.bbox)),
      height: numeric.height ?? view?.heightMm ?? d?.heightMm ?? Math.max(100, height(block.bbox)),
      depth: numeric.depth ?? view?.depthMm ?? d?.depthMm ?? 440,
      x: 0, y: 0, z: 0, plinth: view?.plinthMm ?? d?.plinthMm ?? 0,
    };
  });
  // A temporary row associates labeled, signed envelopes with distinct visual groups.
  let offset = 0;
  for (const row of draft) {
    row.x = offset;
    offset += row.width + 100;
  }
  const corrected = applyStorageEnvelopes({ blocks: draft }, brief, notes);
  const anchored = new Set(corrected.adjustments.flatMap(adjustment => adjustment.blockIds));
  const shapes = corrected.layout.blocks.map((resolved, index): Placed => {
    const row = { ...resolved, ...numeric };
    const block = visual[index], d = block.dimensions, view = matched.get(block);
    const known = view || anchored.has(block.id) || ((d?.widthMm ?? numeric.width) && (d?.heightMm ?? numeric.height));
    if (!known) fail(row.name + ' — укажите наружные ширину и высоту или приложите размерный вид.');
    if (view && (!close(row.width, view.widthMm) || !close(row.height, view.heightMm)))
      fail(row.name + ' — наружные размеры чертежа и задания расходятся.');
    const bodyOnlyHeight=/(?<!\p{L})(?:габарит|размер|высот)\p{L}*\s+(?:(?:самого|закрытого)\s+)?(?:корпуса|каркаса)(?!\p{L})/iu.test(brief+'\n'+(requestText??''));
    const { mounting, legs, suppressPlinth, inferPlinth, plinthMm } = resolvePhotoMount(block, row.height,
      [...written, brief, requestText ?? ''], visual.length===1, assumptions, view?.plinthMm ?? d?.plinthMm,bodyOnlyHeight);
    if (suppressPlinth) row.plinth = 0;
    else if (plinthMm !== undefined) row.plinth = plinthMm;
    if (mounting?.support==='wall') assumptions.add('Подвесное крепление требует подтверждённой монтажной схемы и присадки.');
    if (inferPlinth && !suppressPlinth && !view && plinthMm === undefined && d?.plinthMm === undefined && block.observedClosureBottom !== undefined) {
      const estimated = (block.bbox[3] - block.observedClosureBottom) * row.height / height(block.bbox);
      if (estimated >= 18 && estimated <= Math.min(300, row.height * .11)) {
        row.plinth = Math.round(estimated);
        assumptions.add('Высота цоколя ' + row.plinth + ' мм оценена по общей нижней границе фасадов.');
      }
    }
    const signedDepth = anchored.has(block.id) || (view?.depthMm ?? d?.depthMm ?? numeric.depth) !== undefined;
    const matches = (fact: typeof depthFacts[number]) => close(row.width, fact.width!) && close(row.height, fact.height!) && close(row.depth, fact.depth!);
    const relevant = depthFacts.filter(matches);
    const measured = signedSectionFacts.filter(fact=>matches(fact)&&(!fact.side||(fact.side==='left'?index===0:index===visual.length-1)));
    const signedBodyEnvelope = measured.length>0&&measured.every(fact=>fact.bodyOnlyEnvelope&&fact.datum!=='including-hardware');
    const signedDatums = new Set(signedDepthFacts.filter(matches).flatMap(fact=>fact.datum?[fact.datum]:[]));
    if(!scopedDepth && signedDatums.size>1)fail(row.name+' — уточните, входит ли фурнитура в подписанную глубину '+row.depth+' мм.');
    const datum = scopedDepth ?? [...signedDatums][0];
    const legacyBodyDepth = !!block.profiledFront || depthDatum==='closed-panels' || nominalDepth(requestText ?? brief) ||
      (numeric.depth === undefined && relevant.some(fact => fact.bodyOnly));
    const provedDepth = signedDepth && (datum !== undefined || numeric.depth !== undefined || relevant.length > 0 || view?.depthMm !== undefined);
    const totalDepth = datum!==undefined ? datum==='including-hardware' : !legacyBodyDepth && (numeric.depth !== undefined || relevant.some(fact => !fact.bodyOnly));
    if (!signedDepth)
      assumptions.add(row.name + ' — глубина ' + row.depth + ' мм принята для эскиза.');
    return { ...row, height: legs&&!bodyOnlyHeight ? round(row.height - legs.height) : row.height, visual: block,
      view: legs && view && !bodyOnlyHeight ? viewAboveLegs(view, legs.height) : view,
      x: 0, y: mounting?.elevation ?? (d?.yMm ?? 0) + (legs?.height ?? 0), z: d?.zMm ?? 0, yaw: cabinetYaw(d?.yaw), mounting, legs,
      signedDepth, signedPlinth: (plinthMm ?? view?.plinthMm ?? d?.plinthMm) !== undefined && row.plinth > 0,
      signedSectionEnvelope: !!view || anchored.has(block.id), signedBodyEnvelope,
      ...(provedDepth && { requestedDepth: row.depth, depthIncludesFittings: totalDepth }) };
  });
  const distance = shapes.length === 2 ? literalSize([brief, ...notes.filter(n => n.role === 'specification').flatMap(n => n.requirements)].join('\n'),
    'зазор\\s+между\\s+(?:двумя\\s+)?(?:блоками|корпусами|шкафами|изделиями)') : undefined;
  let previous: Placed | undefined;
  for (const block of shapes) {
    const d = block.visual.dimensions;
    if (d?.xMm !== undefined) block.x = d.xMm;
    else if (previous) {
      const a = previous.visual.bbox, b = block.visual.bbox;
      const scale = middle(previous.width / width(a), block.width / width(b));
      const visualGap = (b[0] - a[2]) * scale;
      const stacked = overlap(a[0], a[2], b[0], b[2]) > Math.min(width(a), width(b)) * .5 && b[3] < a[1];
      if (stacked && !block.legs) {
        block.x = round(previous.x + (b[0] - a[0]) * previous.width / width(a));
        if (!block.mounting || block.mounting.source === 'assumed')
          block.y = d?.yMm ?? round(previous.y + previous.height + (a[1] - b[3]) * previous.height / height(a));
      } else {
        const opening = distance ?? Math.round(Math.max(0, visualGap));
        block.x = round(previous.x + previous.width + opening);
        if (distance === undefined && previous.visual.dimensions?.xMm === undefined && opening > 0 &&
            previous.y === block.y && previous.z === block.z && previous.yaw === block.yaw)
          assumptions.add('Зазор между соседними блоками оценён по общему виду примерно в ' + opening + ' мм.');
      }
    }
    previous = block;
  }
  return shapes;
}

function asShape(box: Box, body: Placed): Shape {
  const origin = body.visual.bbox, sx = body.width / width(origin), sy = body.height / height(origin);
  return { left: (box[0] - origin[0]) * sx, right: (box[2] - origin[0]) * sx,
    bottom: (origin[3] - box[3]) * sy, top: (origin[3] - box[1]) * sy };
}

function repeatsKnownPlinth(face: Face, body: Placed, stock: number) {
  if (face.kind !== 'fixed' || face.surface && face.surface !== 'front') return false;
  const box = asShape(face.bbox, body);
  const tolerance = Math.min(stock, body.plinth * .2);
  return Math.abs(box.bottom) <= tolerance && box.top <= body.plinth + tolerance &&
    overlap(box.left, box.right, 0, body.width) >= (box.right - box.left) * .9;
}

type OpeningAxis = 'x'|'y';
const interval=(shape:Shape,axis:OpeningAxis)=>axis==='x'?[shape.left,shape.right]:[shape.bottom,shape.top];
function distinctOpeningAnnotations(faces:Face[],name:string) {
  const result:Face[]=[];
  const known=new Map<string,number>();
  for(const face of faces){
    if(face.kind!=='open'){result.push(face);continue;}
    const box=face.bbox.join(',');
    const index=known.get(box);
    if(index===undefined){known.set(box,result.length);result.push(face);continue;}
    const previous=result[index], a=previous.count??1,b=face.count??1;
    if(a>1&&b>1&&(a!==b||previous.repeat&&face.repeat&&previous.repeat!==face.repeat))
      fail(name+' — для одного ряда открытых ячеек указаны разные числа или направления.');
    if(b>a||b===a&&(!previous.repeat&&face.repeat||previous.repeat===face.repeat&&!previous.openingCell&&face.openingCell))
      result[index]=face;
  }
  return result;
}
function openingRange(shape:Shape,axis:OpeningAxis,body:Placed,stock:number) {
  const [start,end]=interval(shape,axis);
  if(axis==='x')return [Math.max(start,stock),Math.min(end,body.width-stock)];
  const upper=body.view?.topBox?.bottomMm??(body.visual.dimensions?.topTierMm===undefined?undefined:
    body.height-body.visual.dimensions.topTierMm);
  const floor=upper!==undefined&&shape.bottom>=upper-eps?upper:body.plinth;
  return [Math.max(start,floor+stock),Math.min(end,body.height-stock)];
}

/** Independent cells can describe the same run more precisely than its aggregate count. */
function openingAliases(faces:Face[], run:Face, shape:Shape, axis:OpeningAxis, count:number, body:Placed, stock:number) {
  const [start,end]=interval(shape,axis), cross=axis==='x'?'y':'x';
  const [low,high]=interval(shape,cross), margin=Math.max(stock*1.5,(end-start)*.04);
  const possible=faces.flatMap(face=>{
    if(face===run||face.kind!=='open'||(face.count??1)!==1)return [];
    const box=asShape(face.bbox,body), bounds=interval(box,axis), crossBounds=interval(box,cross);
    if(Math.abs(crossBounds[0]-low)>Math.max(stock,(high-low)*.055)||
      Math.abs(crossBounds[1]-high)>Math.max(stock,(high-low)*.055)||
      bounds[0]<start-margin||bounds[1]>end+margin||bounds[1]-bounds[0]>(end-start)*.93)return [];
    return [{face,bounds}];
  }).sort((a,b)=>a.bounds[0]-b.bounds[0]);
  if(possible.length!==count||Math.abs(possible[0].bounds[0]-start)>margin||
    Math.abs(possible.at(-1)!.bounds[1]-end)>margin)return;
  if(possible.slice(1).some(({bounds},i)=>bounds[0]-possible[i].bounds[1]>2*stock||bounds[0]+3<possible[i].bounds[1]))return;
  return possible.map(({face})=>face);
}

function planOpenings(faces:Face[],body:Placed,stock:number) {
  const runs=new Map<Face,{axis:OpeningAxis;start:number;pitch:number;clear:number}>();
  const matched=new Set<Face>(), aggregates=new Set<Face>();
  for(const face of faces){
    if(face.kind!=='open'||(face.count??1)<=1)continue;
    const n=face.count!,shape=asShape(face.bbox,body);
    const error=(message:string):never=>fail(body.name+' — открытые ячейки. '+message);
    if(!Number.isSafeInteger(n)||n>storageConstructionLimits.extraPanels+1)
      error('Для '+n+' ячеек потребуется больше допустимых '+storageConstructionLimits.extraPanels+' дополнительных панелей.');
    if(faces.some(other=>{
      if(other.kind==='open')return false;
      const box=asShape(other.bbox,body);
      return overlap(shape.left,shape.right,box.left,box.right)>Math.max(stock,(box.right-box.left)*.085)&&
        overlap(shape.bottom,shape.top,box.bottom,box.top)>Math.max(stock,(box.top-box.bottom)*.085);
    })) error('Ряд накладывается на ранее указанный закрытый фасад. Уточните его границы.');
    const candidates=(['x','y'] as const).map(axis=>{
      const [start,end]=openingRange(shape,axis,body,stock),clear=(end-start-(n-1)*stock)/n;
      const usable=clear+eps>=(axis==='x'?storageConstructionLimits.width:storageConstructionLimits.height);
      return {axis,start,clear,pitch:clear+stock,usable,
        aliases:usable?openingAliases(faces,face,shape,axis,n,body,stock):undefined};
    });
    const physicallyPossible=candidates.filter(candidate=>candidate.usable);
    const observed=physicallyPossible.filter(candidate=>candidate.aliases);
    const declaredAxis = face.repeat ?? repeatedOpeningAxis(face,faces);
    const plan=declaredAxis?candidates.find(candidate=>candidate.axis===declaredAxis):
      observed.length===1?observed[0]:physicallyPossible.length===1?physicallyPossible[0]:undefined;
    if(!physicallyPossible.length||plan&&!plan.usable)
      error(n+' ячеек не помещаются в указанном проёме после учёта толщины плиты. Уточните число или габарит.');
    if(!plan)return error('Укажите направление '+n+' ячеек — в ряд по ширине или одна над другой.');
    if(plan.aliases){
      aggregates.add(face);
      for(const child of plan.aliases)matched.add(child);
      continue;
    }
    runs.set(face,plan);
  }
  return {runs,matched,aggregates};
}

type DoorPullPattern = (kind:'door'|'mirror',count:number)=>boolean;

function expandFaces(body: Placed,stock:number,locateDoorPulls?:DoorPullPattern) {
  const faces=distinctOpeningAnnotations(body.visual.faces,body.name);
  const {runs,matched,aggregates}=planOpenings(faces,body,stock);
  return faces.flatMap((face): Leaf[] => {
    const shape = asShape(face.bbox, body), pull = face.pull?.bbox && asShape(face.pull.bbox, body);
    const n = face.count ?? 1, vertical = face.repeat === 'y';
    if(aggregates.has(face))return [];
    const opening=runs.get(face);
    if(opening)return Array.from({length:n},(_,i)=>{
      const a=opening.start+i*opening.pitch,b=a+opening.clear;
      return {face,shape:opening.axis==='x'?{...shape,left:a,right:b}:{...shape,bottom:a,top:b},openingCell:true};
    });
    if(face.kind==='open')return [{face,shape,...(face.openingCell||matched.has(face)?{openingCell:true}:{})}];
    if (n > 24) fail(body.name + ' — уточните количество и положение фасадов.');
    const step = (vertical ? shape.top - shape.bottom : shape.right - shape.left) / n;
    const observed=n>1&&(face.kind==='door'||face.kind==='mirror')&&locateDoorPulls?.(face.kind,n)&&localizedProjectingPull(face);
    if(observed){
      const owner=photoPullOwner(face.bbox,observed,n,vertical?1:0);
      return Array.from({length:n},(_,i)=>({
        face:i===owner?face:{...face,pull:undefined},pull:i===owner?pull:undefined,
        shape:vertical?{...shape,top:shape.top-i*step,bottom:shape.top-(i+1)*step}:
          {...shape,left:shape.left+i*step,right:shape.left+(i+1)*step},
      }));
    }
    const template = pull && clamp(Math.floor((vertical ? shape.top - middle(pull.bottom, pull.top) :
      middle(pull.left, pull.right) - shape.left) / step), 0, n - 1);
    const pairSeam = pull && !vertical && n > 1 && n % 2 === 0 && pull.right - pull.left < .2 * step ?
      shape.left + (2 * Math.floor((template ?? 0) / 2) + 1) * step : undefined;
    return Array.from({ length: n }, (_, i) => {
      const delta = i * step;
      let handleDelta = (i - (template ?? 0)) * step;
      if (pull && pairSeam !== undefined && (face.kind === 'door' || face.kind === 'mirror')) {
        const center = middle(pull.left, pull.right), distance = Math.abs(center - pairSeam);
        if (distance < .37 * step) handleDelta = shape.left + (2 * Math.floor(i / 2) + 1) * step + (i % 2 ? distance : -distance) - center;
      }
      return vertical ? { face, shape: { ...shape, top: shape.top - delta, bottom: shape.top - delta - step },
        pull: pull && { ...pull, top: pull.top - handleDelta, bottom: pull.bottom - handleDelta } } :
        { face, shape: { ...shape, left: shape.left + delta, right: shape.left + delta + step },
          pull: pull && { ...pull, left: pull.left + handleDelta, right: pull.right + handleDelta } };
    });
  });
}

function drawingShells(body: Placed, thickness: number): Shell[] {
  const drawing = body.view;
  if (!drawing?.shells?.length) return [{ left: 0, width: body.width, height: body.height }];
  const rows = [...drawing.shells].sort((a, b) => a.leftMm - b.leftMm);
  const columns = drawing.columns ?? [];
  const clearShell = rows[0].clearWidthMm, clearBay = columns[0]?.clearWidthMm;
  const equal = clearShell && clearBay && rows.every(row => close(row.clearWidthMm ?? -1, clearShell)) &&
    columns.every(column => close(column.clearWidthMm ?? -1, clearBay));
  const budget = equal ? storageWidthBudget({ outerWidth: body.width, thickness,
    sections: { count: rows.length, clearWidth: clearShell! }, compartments: { count: columns.length, clearWidth: clearBay! } }) : undefined;
  const shells = rows.map((row, i): Shell => ({ left: budget ? i * budget.sectionWidth : round(row.leftMm),
    width: budget?.sectionWidth ?? round(row.widthMm), height: round(row.topMm), clear: row.clearWidthMm,
    ...(row.sharedSides && !budget && { sharedSides: row.sharedSides }) }));
  if (!close(shells[0].left, 0, 2) || !close(shells.at(-1)!.left + shells.at(-1)!.width, body.width, 2) ||
      shells.some(shell => shell.height > body.height + eps || shell.height <= body.plinth + 2 * thickness))
    fail(body.name + ' — наружный контур размерного вида не согласован с корпусами.');
  if (budget || rows.length < 2 || shells.some(shell => shell.sharedSides)) return shells;
  // A common side is assigned only when the measured clear chain needs exactly one plate per seam.
  const continuous = shells.every((shell, i) => i === 0 || close(shell.left, shells[i - 1].left + shells[i - 1].width));
  const oneWall = continuous && shells.every(shell => shell.clear !== undefined) &&
    close(sum(shells.map(shell => shell.clear!)) + (shells.length + 1) * thickness, body.width);
  if (oneWall) for (let i = 1; i < shells.length; i++) {
    const left = shells[i - 1], right = shells[i];
    if (left.height + eps >= right.height) right.sharedSides = { ...right.sharedSides, left: true };
    else left.sharedSides = { ...left.sharedSides, right: true };
  }
  return shells;
}

function baySpans(shell: Shell, columns: readonly Column[], leaves: Leaf[], thickness: number, photo: boolean) {
  if (columns.length) {
    const stocks = columns.map((_, index) => (index === 0 ? Number(!shell.sharedSides?.left) : .5) * thickness +
      (index === columns.length - 1 ? Number(!shell.sharedSides?.right) : .5) * thickness);
    const known = sum(columns.map(column => column.clearWidthMm ?? 0));
    const estimated = sum(columns.map(column => column.clearWidthMm === undefined ? column.rightMm - column.leftMm : 0));
    const available = shell.width - sum(stocks) - known;
    if (estimated ? available <= 0 : !close(available, 0, .3))
      fail('Чистые ширины проёмов и толщина плит не укладываются в наружный размер.');
    const widths = columns.map((column, index) => round(stocks[index] +
      (column.clearWidthMm ?? (column.rightMm - column.leftMm) * available / estimated)));
    widths[widths.length - 1] = round(widths.at(-1)! + shell.width - sum(widths));
    if (widths.some((w, i) => w - stocks[i] < 24)) fail('Чистый проём слишком узкий для конструкции.');
    return widths;
  }
  // A repeat is a facade count, not evidence of a material divider behind every leaf.
  const labels = [...new Set(leaves.map(leaf => leaf.face))];
  const boxes = labels.flatMap(face => {
    const same = leaves.filter(leaf => leaf.face === face);
    if (face.kind === 'drawer' && face.repeat !== 'y') return same.map(leaf => leaf.shape);
    return [{ left: Math.min(...same.map(leaf => leaf.shape.left)), right: Math.max(...same.map(leaf => leaf.shape.right)) }];
  }).sort((a, b) => a.left - b.left);
  if (photo && labels.some(face => face.kind === 'open') && labels.some(face => face.kind !== 'open')) {
    const supported = photographicBayWidths(shell, boxes, thickness);
    if (supported) return supported;
  }
  const edges = [shell.left];
  for (let i = 1; i < boxes.length; i++) {
    const previous = boxes[i - 1], next = boxes[i];
    const seam = middle(previous.right, next.left), margin = 2 * thickness + 24;
    if (previous.left + margin > next.left || previous.right > next.left + shell.width * .02 ||
        seam - edges.at(-1)! < margin || shell.left + shell.width - seam < margin ||
        boxes.some(box => box.left < seam - shell.width * .03 && box.right > seam + shell.width * .03)) continue;
    edges.push(seam);
  }
  edges.push(shell.left + shell.width);
  return edges.slice(1).map((edge, i) => round(edge - edges[i]));
}

function photographicBayWidths(shell: Shell, observations: { left: number; right: number }[], thickness: number) {
  const center = (box: { left: number; right: number }) => middle(box.left, box.right);
  const boxes = [...observations].sort((a, b) => center(a) - center(b));
  const end = shell.left + shell.width, edges = [shell.left], minimum = 2 * thickness + 24;
  for (let index = 1; index < boxes.length; index++) {
    const before = boxes.slice(0, index), after = boxes.slice(index);
    const preceding = before.at(-1)!, following = after[0];
    if (center(following) - center(preceding) < minimum) continue;
    const far = Math.max(...before.map(box => box.right)), near = Math.min(...after.map(box => box.left));
    const localScale = Math.min(preceding.right - preceding.left, following.right - following.left);
    const joint = middle(far, near);
    if (joint - edges.at(-1)! < minimum || end - joint < minimum || center(preceding) >= joint || center(following) <= joint ||
        Math.abs(far - near) > Math.min(localScale * .31, shell.width * .12)) continue;
    // A small annotation overhang may cross a seam. An observed field spanning two columns may not.
    if (before.some(box => box.right - joint > (box.right - box.left) * .19) ||
        after.some(box => joint - box.left > (box.right - box.left) * .19)) continue;
    edges.push(joint);
  }
  if (edges.length === 1) return;
  edges.push(end);
  const widths = edges.slice(1).map((edge, i) => round(edge - edges[i]));
  widths[widths.length - 1] = round(widths.at(-1)! + shell.width - sum(widths));
  return widths;
}

function previewStock(id: string, assumptions: Set<string>) {
  const resolved = material(id);
  if (resolved.product && resolved.appearanceEstimate)
    assumptions.add(resolved.product.manufacturer + ' ' + resolved.product.decor + ' ' + resolved.product.article +
      ' сохранён по каталогу. Цвет и степень матовости в модели эскизные. ' + resolved.thickness + ' мм — выбранный вариант толщины для эскиза.');
  else if (resolved.thicknessEstimate)
    assumptions.add('«' + resolved.name + '». Фактическую отделку, толщину и цену нужно подтвердить.');
  return id;
}

function finishEdge(materialId: string) {
  if (materialId === 'board-wood-light-preview-16') return 'edge-wood-light-preview';
  if (['front-eterno-symphony-etw01', 'front-beige-matte-preview-18', 'board-beige-matte-preview-16'].includes(materialId))
    return 'edge-beige-matte-preview';
}

function resolveMaterial(input: string | undefined, allowed: readonly string[], fallback: string, assumptions: Set<string>) {
  if (!input) return fallback;
  const catalog = declaredCatalogStock(input, allowed);
  if (catalog) return previewStock(catalog, assumptions);
  const name = normalize(input);
  const sku = name.match(/\b([a-z]\d{3,5})\s*(st\s*\d+)\b/u)?.[0].replaceAll(' ', '');
  const valid = materialOptions().filter(item => allowed.includes(item.kind));
  const matches = valid.filter(item => item.id === input || normalize(item.name) === name ||
    (sku && normalize(item.name).replaceAll(' ', '').includes(sku)));
  if (matches.length === 1) return previewStock(matches[0].id, assumptions);
  const stock = printedSheetStock(input, allowed);
  if (stock) return stock;
  const preview = !sku && descriptiveSheetPreview(input, allowed);
  if (preview) return previewStock(preview, assumptions);
  if (!sku && !matches.length) {
    const described = valid.filter(item => {
      const decor = /\begger\s+[a-z]\d{3,5}\s+st\s*\d+\s+(.+?)\s+\d+\s+мм$/u.exec(normalize(item.name))?.[1];
      return decor && (' ' + name + ' ').includes(' ' + decor + ' ');
    });
    if (described.length === 1) return described[0].id;
  }
  try { if (allowed.includes(material(input).kind)) return input; } catch { /* A printed name may lack a catalog id. */ }
  assumptions.add('Декор «' + input + '» требует уточнения артикула. Для эскиза использован «' + material(fallback).name + '».');
  return fallback;
}

/** An appearance guess may only override the signed common front stock with an expressly assigned local material. */
function lockFacadeStock(layout: FastPerception, confirmed: string | undefined, brief: string, notes: readonly SourceNote[], alternatives: string[] = []) {
  const exceptions = new Set<string>();
  const authored=authoredFacadeFinishes(layout,brief,notes);
  for(const [face,stock] of authored){
    face.finish=stock;
    if(stock!==confirmed)exceptions.add(stock);
  }
  if (!confirmed) return exceptions;
  const clauses = [brief, ...notes.filter(note => !note.needsOriginal && note.transcribed && (note.role === 'specification' || note.role === 'detail'))
    .flatMap(note => [...note.requirements, ...note.layout])].flatMap(line => line.split(/[;\n.!?]+/u))
    .filter(line => /фасад|створк|дверц|витрин|двер[ьи]/iu.test(line) &&
      !/(?<!\p{L})(?:без|отказаться|по желанию|или|вместо|не\s+(?:использу|став|дела|из|стекл|мдф|лдсп)\p{L}*)(?!\p{L})/iu.test(line));
  const contains = (text: string, value: string) => (' ' + normalize(text) + ' ').includes(' ' + normalize(value) + ' ');
  for (const block of layout.blocks) for (const face of block.faces) {
    if (face.kind === 'open') continue;
    if (authored.has(face)) continue;
    const candidate: string = face.kind !== 'mirror' ? resolveMaterial(face.finish, ['front', 'board'], confirmed, new Set()) : confirmed;
    const specific = candidate !== confirmed && clauses.some(line => {
      if ([candidate, material(candidate).name].every(value => !contains(line, value))) return false;
      if (layout.blocks.length > 1) {
        const owners = layout.blocks.filter(owner => [owner.id, owner.name].some(value => value &&
          !/^(?:шкаф|блок|корпус|тумба|витрина)$/iu.test(value) && contains(line, value)));
        if (owners.length !== 1 || owners[0] !== block) return false;
      }
      const region = [...line.toLowerCase().matchAll(/(?<!\p{L})(верх|ниж|лев|прав)\p{L}*\s+(?:(?:стеклян|зеркальн|глух)\p{L}*\s+)?(?:фасад|двер|створк|ряд)\p{L}*/gu)]
        .map(match => match[1]);
      const x = middle(face.bbox[0], face.bbox[2]) - middle(block.bbox[0], block.bbox[2]);
      const y = middle(face.bbox[1], face.bbox[3]) - middle(block.bbox[1], block.bbox[3]);
      return region.every(side => side === 'верх' ? y < 0 : side === 'ниж' ? y > 0 : side === 'лев' ? x < 0 : x > 0);
    });
    if (specific || candidate !== confirmed && alternatives.includes(candidate)) {
      face.finish = candidate;
      exceptions.add(candidate);
    } else delete face.finish;
  }
  return exceptions;
}

function rowsOf(leaves: Leaf[]) {
  const rows: Leaf[][] = [];
  for (const leaf of [...leaves].sort((a, b) => a.shape.bottom - b.shape.bottom)) {
    const a = leaf.shape;
    const row = rows.find(items => {
      const b = items[0].shape;
      return overlap(a.bottom, a.top, b.bottom, b.top) > .6 * Math.min(a.top - a.bottom, b.top - b.bottom);
    });
    if (row) row.push(leaf);
    else rows.push([leaf]);
  }
  return rows.map(row => row.sort((a, b) => a.shape.left - b.shape.left));
}

type Finishing = { front: string; metal: string; edgeMirrorPull: boolean; pushDrawer: boolean; pushFlap: boolean; assumptions: Set<string>; visualImage: number;
  sharedInterior: boolean; drawerFrontFit?: DrawerFrontFit;
  recessSizes: RecessSizes; preserveUpper?:boolean;
  photo: boolean; uniformDoorPulls: DoorPullPattern; niches: PhotoNiche[]; shelves: Accessory[]; structuralShelves: Set<string>; };

function observedRecess(leaf: Leaf, count: number, w: number, h: number, sizes: RecessSizes): Front['pull'] {
  const face = leaf.shape, grip = leaf.pull;
  const width = face.right - face.left, height = face.top - face.bottom;
  const projectedWidth = grip ? overlap(face.left, face.right, grip.left, grip.right) * w / width : 0;
  const projectedHeight = grip ? overlap(face.bottom, face.top, grip.bottom, grip.top) * h / height : 0;
  const visible = projectedWidth > 0 && projectedHeight > 0;
  const evidence = leaf.face.pull;
  const openEdge = evidence?.milling === 'edge-open' || !evidence?.milling && evidence?.openEdge ?
    evidence?.openEdge ?? (leaf.face.kind === 'drawer' ? 'top' : 'free') : undefined;
  const vertical = openEdge ? openEdge === 'left' || openEdge === 'right' || (openEdge === 'free' && leaf.face.kind !== 'drawer') :
    visible && Math.max(projectedWidth, projectedHeight) > Math.min(projectedWidth, projectedHeight) * 1.3 ?
    projectedHeight > projectedWidth : leaf.face.kind !== 'drawer';
  const x = grip ? clamp((middle(grip.left, grip.right) - face.left) / width, 0, 1) : .94;
  const y = grip ? clamp((middle(grip.bottom, grip.top) - face.bottom) / height, 0, 1) : .8;
  const atEdge = vertical ? x < .35 || x > .65 : y > .65;
  const side = !atEdge ? 'center' : count > 1 || !vertical ? 'free' : x < .5 ? 'left' : 'right';
  const span = vertical ? h : w;
  const inferredLength = visible ? (vertical ? projectedHeight : projectedWidth) : openEdge && !vertical ? span * .86 : Math.min(130, span * .55);
  const inferredMouth = visible ? (vertical ? projectedWidth : projectedHeight) : 16;
  const length = sizes.length ?? Math.max(1, Math.min(3000, round(inferredLength)));
  const mouth = sizes.width ?? Math.max(1, Math.min(100, round(inferredMouth)));
  return { kind: 'recessed', length, width: mouth, projection: sizes.depth ?? 8, orientation: vertical ? 'vertical' : 'horizontal', side,
    estimatedDimensions: (['length', 'width', 'depth'] as const).filter(key => sizes[key] === undefined),
    ...(openEdge && { openEdge }),
    ...(grip && vertical && { bottomOffset: round(Math.max(0, y * h - length / 2)) }),
    ...(grip && atEdge && !openEdge && { edgeOffset: round(Math.max(0, (vertical ? Math.min(x, 1 - x) * w : (1 - y) * h) - mouth / 2)) }),
  };
}

function frontFor(row: Leaf[], w: number, h: number, label: string, finishing: Finishing, outerBottom = 0): Front | undefined {
  if (!row.length || row.every(({ face }) => face.kind === 'open')) return;
  const materialFor = (face:Face) => {
    const genericMirror = face.kind==='mirror' && /зеркал|mirror/iu.test(face.finish??'') && !/egger|\b[a-z]\d{3,5}\s*st/iu.test(face.finish??'');
    return resolveMaterial(genericMirror?undefined:face.finish,['board','front'],finishing.front,finishing.assumptions);
  };
  const stocks=row.map(({face})=>materialFor(face)), materialId=stocks[0];
  if (row.every(({face})=>face.kind==='fixed')) {
    const ordered=[...row].sort((a,b)=>a.shape.bottom-b.shape.bottom), first=ordered[0];
    if(stocks.some(stock=>stock!==materialId))fail(label+' — неподвижные панели разной отделки требуют отдельных полей.');
    const edgeMaterialId=finishEdge(materialId);
    if(ordered.length===1)return {kind:'fixed',materialId,edgeMaterialId};
    const low=first.shape.bottom, high=ordered.at(-1)!.shape.top;
    const marks=[0,...ordered.slice(1).map(({shape},i)=>round(h*(middle(ordered[i].shape.top,shape.bottom)-low)/(high-low))),h];
    const fixedHeights=marks.slice(1).map((value,i)=>round(value-marks[i]));
    const alongside=ordered.slice(1).some(({shape},i)=>{
      const earlier=ordered[i].shape;
      return overlap(earlier.bottom,earlier.top,shape.bottom,shape.top)>.6*Math.min(earlier.top-earlier.bottom,shape.top-shape.bottom);
    });
    if(alongside||fixedHeights.some(height=>!Number.isFinite(height)||height<=0)){
      const question=label+' — уточните, какие глухие панели расположены рядом в отдельных полях и какие идут одна над другой.';
      throw Object.assign(modelError('MODEL_INVALID',question),{facadeRowQuestion:question});
    }
    return {kind:'fixed',count:ordered.length,materialId,edgeMaterialId,fixedHeights};
  }
  let leaf = row[0];
  if(finishing.photo&&row.length>1&&(leaf.face.kind==='door'||leaf.face.kind==='mirror')&&
    !finishing.uniformDoorPulls(leaf.face.kind,row.length)&&
    row.every((item,i)=>item.face.kind===leaf.face.kind&&stocks[i]===materialId)&&row.some(item=>localizedProjectingPull(item.face))){
    const edgeMaterialId=finishEdge(materialId);
    const doorPulls=row.map(item=>frontFor([item],w/row.length,h,label,finishing,outerBottom)?.pull??null);
    return {kind:leaf.face.kind==='door'?'doors':'mirror',count:row.length,materialId,doorPulls,...(edgeMaterialId&&{edgeMaterialId})};
  }
  const commonRecess = finishing.photo && row.length === 2 && row.every((item,i) => item.face.kind === 'door' &&
    stocks[i]===materialId && (!item.face.pull || item.face.pull.kind === 'recessed')) ?
    row.find(item => item.face.pull?.kind === 'recessed' && item.pull) : undefined;
  let paired = false;
  if (commonRecess?.pull) {
    const seam = middle(row[0].shape.right, row[1].shape.left);
    const grip = commonRecess.pull;
    if (Math.abs(middle(grip.left, grip.right) - seam) < w * .10) {
      leaf = { ...leaf, face: { ...leaf.face, pull: commonRecess.face.pull }, pull: middle(grip.left, grip.right) > seam ?
        { ...grip, left: 2 * seam - grip.right, right: 2 * seam - grip.left } : grip };
      paired = true;
    }
  }
  const { face } = leaf;
  const push = face.pull?.kind !== 'recessed' && (face.kind === 'drawer' && finishing.pushDrawer || face.kind === 'flap' && finishing.pushFlap);
  if (row.some((item,i) => item.face.kind !== face.kind || stocks[i]!==materialId || !push && !paired && item.face.pull?.kind !== face.pull?.kind))
    fail(label + ' — для разных фасадов в одном ряду нужны отдельные проёмы либо однозначные фасадные границы.');
  const kind = face.kind === 'door' ? 'doors' : face.kind === 'drawer' ? 'drawers' : face.kind;
  const edgeMaterialId = finishEdge(materialId);
  const spec: Front = { kind, count: row.length, materialId, ...(edgeMaterialId && { edgeMaterialId }) };
  if (push || !face.pull || face.pull.kind === 'push') return spec;
  const leafWidth = w / row.length - 2 * gap, leafHeight = h - 2 * gap;
  if (face.pull.kind === 'recessed') {
    if (face.pull.milling === 'uncertain') return spec;
    const recess = observedRecess(leaf, row.length, leafWidth, leafHeight, finishing.recessSizes);
    if(recess&&kind==='drawers'&&face.pull.throughNotch){
      spec.pull={...recess,profile:'edge-notch',openEdge:'top',orientation:'horizontal',side:'center',
        length:Math.max(24,recess.length),width:Math.max(6,recess.width??14)};
    }else if (recess && kind === 'drawers' && (recess.openEdge === 'top' || recess.openEdge === 'free') &&
        finishing.recessSizes.width === undefined && finishing.recessSizes.depth === undefined) {
      const { width: _width, projection: _depth, ...grip } = recess;
      spec.pull = { ...grip, profile: 'top-j', openEdge: 'top', orientation: 'horizontal' };
    } else spec.pull = recess;
    finishing.assumptions.add('Фрезерованные захваты показаны с эскизным сечением; профиль инструмента и перемычки подлежат согласованию.');
    return spec;
  }
  const source = leaf.shape, pull = leaf.pull;
  const inTone=face.pull.kind==='bar'&&face.pull.sameFinish===true;
  // Tonal profiles keep the photographed height and datum on the two independent leaves.
  const pw = pull ? (pull.right - pull.left) * (inTone?1:leafWidth/(source.right-source.left)) : 16;
  const ph = pull ? (pull.top - pull.bottom) * (inTone?1:leafHeight/(source.top-source.bottom)) : Math.min(130, leafHeight * .55);
  const vertical = ph >= pw;
  const length = round(clamp(Math.max(pw, ph), 4, (vertical ? leafHeight : leafWidth) - 2));
  const thickness = round(clamp(Math.min(pw, ph), 4, Math.min(100, (vertical ? leafWidth : leafHeight) - 2)));
  const x = pull ? (middle(pull.left, pull.right) - source.left) / (source.right - source.left) : .95;
  const y = pull ? (pull.bottom - source.bottom) / (source.top - source.bottom) : undefined;
  const bottomOffset=inTone&&pull?pull.bottom-outerBottom-gap:y===undefined?undefined:y*leafHeight;
  const edge = face.pull.kind === 'edge' || face.kind === 'mirror' && finishing.edgeMirrorPull;
  let side: NonNullable<Front['pull']>['side'] = 'center';
  if (row.length > 1 && (edge || inTone)) side = 'free';
  else if (edge || x < .35 || x > .65) side = x < .5 ? 'left' : 'right';
  spec.pull = { kind: edge ? 'edge' : 'bar', length: face.pull.kind === 'knob' ? thickness : length,
    width: thickness, orientation: vertical ? 'vertical' : 'horizontal', materialId: inTone ? materialId : finishing.metal,
    ...(inTone && { profile:'tonal-profile' as const, projection:22,
      ...(face.pull.evidence!=='brief'&&{estimatedDimensions:['width','depth'] as ('width'|'depth')[]}) }),
    side,
    ...(vertical && bottomOffset !== undefined && { bottomOffset: round(clamp(bottomOffset, 0, leafHeight - length)) }),
    ...(!edge && vertical && pull && x !== .5 && { edgeOffset: round(clamp((x < .5 ? x : 1 - x) * leafWidth - thickness / 2, 0, leafWidth - thickness)) }),
  };
  if(inTone)finishing.assumptions.add('Для ручек в тон принят эскизный профиль с вылетом 22 мм. Основание, отделка и крепёж требуют подтверждения.');
  if (face.pull.kind === 'knob') finishing.assumptions.add('В эскизе ручки-кнопки имеют компактный монтажный габарит.');
  return spec;
}

type Cavity = { zone: Zone; column: string; bottom: number; lo: number; hi: number; thickness: number; concealed: boolean; fixed?: Set<number> };

type OpenDivider = {kind:'shoe-shelf'|'open-shelf';level?:number};
const openRow=(row:Leaf[])=>row.length>0&&row.every(leaf=>leaf.face.kind==='open');
const hasCells=(row:Leaf[])=>row.some(leaf=>leaf.openingCell);
const splitOpenRows=(a:Leaf[],b:Leaf[])=>openRow(a)&&openRow(b)&&(hasCells(a)||hasCells(b));
function observedOpenDividers(rows:Leaf[][]):Map<number,OpenDivider>{
  return new Map(rows.slice(1).flatMap((row,i)=>splitOpenRows(rows[i],row)?[[i+1,{kind:'open-shelf'}]]:[]));
}

function dividerLevels(rows: Leaf[][], bottom: number, top: number, shelves: readonly number[], thickness: number,
  separators:Map<number,OpenDivider>, name: string, bay: number) {
  const result = [bottom];
  for (let i = 1; i < rows.length; i++) {
    const previous = rows[i - 1], next = rows[i];
    const seam = middle(Math.max(...previous.map(part => part.shape.top)), Math.min(...next.map(part => part.shape.bottom)));
    const drawn = [...shelves].sort((a, b) => Math.abs(a - seam) - Math.abs(b - seam))[0];
    const exact = drawn !== undefined && Math.abs(drawn - seam) < Math.max(2 * thickness, (top - bottom) * .02);
    const divider=separators.get(i);
    if(divider&&divider.level===undefined&&exact)divider.level=drawn;
    const y=divider?.level??(exact?drawn:round(seam));
    if(divider||separators.has(i-1)){
      if(y-result.at(-1)!<eps||top-y<eps)fail('Открытые ячейки пересекаются по высоте. Уточните уровни полок.');
    }else if (y - result.at(-1)! < 2 * thickness + 24 || top - y < 2 * thickness + 24) {
      const label = `${name}, вертикальный отсек ${bay}`;
      throw Object.assign(modelError('MODEL_INVALID', label + ' — распознанный горизонтальный ряд не помещается в отделение.'), {
        facadeRowQuestion: label + ' — уточните, где проходит стык соседних фасадов, или приложите фронтальный вид отсека.',
      });
    }
    result.push(y);
  }
  return [...result, top];
}

function photographRows(rows: Leaf[][], body: Placed, finishing: Finishing) {
  const merged: Leaf[][] = [];
  const separators=new Map<number,OpenDivider>();
  const shelves=finishing.shelves.filter(a=>a.parentId===body.id).map(a=>({a,b:asShape(a.bbox,body)}));
  const top=(row:Leaf[])=>Math.max(...row.map(leaf=>leaf.shape.top));
  const floor=(row:Leaf[])=>Math.min(...row.map(leaf=>leaf.shape.bottom));
  const left=(row:Leaf[])=>Math.min(...row.map(leaf=>leaf.shape.left));
  const right=(row:Leaf[])=>Math.max(...row.map(leaf=>leaf.shape.right));
  function boundShelves(previous:Leaf[],row:Leaf[]) {
    const sharedLeft=Math.max(left(previous),left(row)),sharedRight=Math.min(right(previous),right(row));
    const y=middle(top(previous),floor(row)), ordinaryTolerance=Math.min(32,Math.max(10,body.height*.012));
    const tolerance=splitOpenRows(previous,row)?Math.min(ordinaryTolerance,Math.min(top(previous)-floor(previous),top(row)-floor(row))*.46+2):ordinaryTolerance;
    return shelves.filter(({a:s,b:mark})=>!s.depthMm&&!s.widthMm&&!s.thicknessMm&&!finishing.structuralShelves.has(s.id) &&
      overlap(mark.left,mark.right,sharedLeft,sharedRight) >= .68*Math.min(right(previous)-left(previous),right(row)-left(row)) &&
      Math.abs(middle(mark.bottom,mark.top)-y)<=tolerance);
  }
  for (const row of rows) {
    const previous = merged.at(-1);
    if(previous?.length&&row.length&&previous.every(({face})=>face.kind==='fixed')&&row.every(({face})=>face.kind==='fixed')){
      const a=previous[0],b=row[0],w=Math.min(a.shape.right-a.shape.left,b.shape.right-b.shape.left);
      const materialFor=(l:Leaf)=>resolveMaterial(l.face.finish,['front','board'],finishing.front,finishing.assumptions);
      if (Math.abs(a.shape.left-b.shape.left)<=w*.08&&Math.abs(a.shape.right-b.shape.right)<=w*.08&&
          Math.abs(top(previous)-floor(row))<Math.min(42,body.height*.02)&&materialFor(a)===materialFor(b)) {
        previous.push(...row);
        continue;
      }
    }
    if(previous&&openRow(previous)&&openRow(row)){
      const marked=splitOpenRows(previous,row);
      const span=Math.min(right(previous)-left(previous),right(row)-left(row));
      if(overlap(left(previous),right(previous),left(row),right(row))>span*.92){
        const nearby=boundShelves(previous,row);
        const shoe=nearby.filter(({a:s})=>s.use==='shoe'||/обув\p{L}*\s+полк|полк\p{L}*\s+для\s+обув/iu.test(s.finish??''));
        const evidence=shoe.length?shoe:marked?nearby.filter(({a:s})=>s.projection!=='projecting'):[];
        if(evidence.length){
          const datum=evidence.map(({b:mark})=>mark.bottom);
          if(Math.max(...datum)-Math.min(...datum)<=5){
            const level=round(datum.reduce((sum,y)=>sum+y,0)/datum.length);
            separators.set(merged.length,{kind:shoe.length?'shoe-shelf':'open-shelf',level});
            for(const {a:s,b} of nearby)if(Math.abs(b.bottom-level)<=5&&s.projection!=='projecting'||evidence.some(mark=>mark.a.id===s.id))
              finishing.structuralShelves.add(s.id);
            merged.push(row);
            continue;
          }
          if(marked)fail(body.name+' — для одной разделяющей полки указаны несовместимые отметки.');
        }
        if(!marked&&previous.length===1&&row.length===1){
          merged[merged.length-1]=[{face:row[0].face,shape:{left:Math.min(left(previous),left(row)),
            right:Math.max(right(previous),right(row)),bottom:floor(previous),top:top(row)}}];
          continue;
        }
      }
      if(marked)separators.set(merged.length,{kind:'open-shelf'});
    }
    if(previous && (previous.every(({face})=>face.kind==='fixed')&&row.every(({face})=>face.kind==='open') ||
       previous.every(({face})=>face.kind==='open')&&row.every(({face})=>face.kind==='fixed')))
      for(const {a:s} of boundShelves(previous,row).filter(({a:s})=>s.projection!=='projecting'))finishing.structuralShelves.add(s.id);
    merged.push(row);
  }
  return {groups:merged,separators};
}

function rowOpenDividers(row:Leaf[],bayLeft:number,stock:number) {
  if(row.length<2||!openRow(row)||!hasCells(row))return;
  const sorted=[...row].sort((a,b)=>a.shape.left-b.shape.left);
  const joints=sorted.slice(1).flatMap(({shape,openingCell},i)=>{
    const prior=sorted[i];
    if(!openingCell||!prior.openingCell)return [];
    if(shape.left+stock*.35<prior.shape.right)
      fail('Соседние открытые ячейки пересекаются по ширине. Уточните границы стоек.');
    return [round(middle(prior.shape.right,shape.left)-bayLeft)];
  });
  return joints.length?joints:undefined;
}

function photographicDrawerStack(rows: Leaf[][], spans: number[], left: number, right: number, label: string,
  finishing: Finishing, body: Placed, stock: number) {
  if (rows.length < 2 || rows.length > 12 || rows.some(row => row.length !== 1 || row[0].face.kind !== 'drawer' ||
    row[0].face.finish !== rows[0][0].face.finish)) return;
  const width = right - left, height = spans.at(-1)! - spans[0], shapes = rows.map(row => row[0].shape);
  if (shapes.some(shape => !close(shape.left, shapes[0].left, width * .043) || !close(shape.right, shapes[0].right, width * .043))) return;
  const chosen = frontFor(rows[0], width, spans[1] - spans[0], label, finishing);
  if (!chosen) return;
  const margin = (n: number, span: number) => n > Math.max(5, span * .014) && n < span * .18 ? round(n - gap) : 0;
  const drawerFrame = { left: margin(Math.min(...shapes.map(shape => shape.left)) - left, width),
    right: margin(right - Math.max(...shapes.map(shape => shape.right)), width),
    bottom: margin(shapes[0].bottom - spans[0], height), top: margin(spans.at(-1)! - shapes.at(-1)!.top, height) };
  if (spans[1] - spans[0] - drawerFrame.bottom < 42 || spans.at(-1)! - spans.at(-2)! - drawerFrame.top < 42) return;
  let drawerHeights = spans.slice(1).map((y, index) => round(y - spans[index]));
  let drawerPulls = rows.map((row, index) => frontFor(row, width, drawerHeights[index], label, finishing)?.pull ?? null);
  const datums = body.visual.drawerPhotoDatums;
  const elevation = datums && datums.aboveBottomPx.length === rows.length && drawerPulls.every(pull => pull?.profile === 'top-j') &&
    spans[0] === 0 && close(height, body.height) && close(width, body.width) &&
    !body.visual.dimensions?.plinthMm && !body.legs && locateRearGripRows(datums, width, height, stock, gap);
  if (elevation) {
    drawerHeights = elevation.heights.map(round);
    drawerFrame.top = round(elevation.topRail);
    drawerPulls = rows.map((row, index) => frontFor(row, width, drawerHeights[index], label, finishing)?.pull ?? null);
    finishing.assumptions.add('Отметки межфасадных проёмов оценены по видимым горизонталям. Просветы и материал захвата сохранены.');
  }
  return { ...chosen, pull: undefined, count: rows.length, drawerHeights, ...(drawerPulls.some(Boolean) && { drawerPulls }),
    ...(Object.values(drawerFrame).some(Boolean) && { drawerFrame }) };
}

function photoFrontCorners(body: Placed, shell: Shell, bays: Bay[], many: boolean,
  { assumptions, visualImage, front: defaultFront }: Finishing): Block['frontCorners'] {
  const observed = body.visual.frontCorners;
  if (observed?.kind !== 'front-to-side') return;
  const front = bays.length === 1 && bays[0].zones.length === 1 ? bays[0].zones[0].front : undefined;
  if (many || front?.kind !== 'drawers') {
    if (observed.radiusMm !== undefined) fail(body.name + ' — заданному радиусу нужно отдельное неподвижное обрамление корпуса.');
    assumptions.add('Радиусный переход виден на фото. Конструкция неподвижного обрамления требует согласования.');
    return;
  }
  return fittedReturn(body,shell,front,observed,assumptions,visualImage,defaultFront);
}

function fittedReturn(body:Placed, shell:Pick<Shell,'width'|'sharedSides'>, front:Front,
  observed:NonNullable<VisualBlock['frontCorners']>, assumptions:Set<string>, visualImage:number, defaultFront:string):Block['frontCorners'] {
  const sides = [...new Set(observed.sides ?? ['left', 'right'] as const)];
  const bands = photographedCornerBands(body.visual, shell.width, visualImage);
  const frame = { ...(front.drawerFrame ?? { left: 0, right: 0, top: 0, bottom: 0 }) };
  if (bands) {
    // Small pixel differences are within the accuracy of a seam read on a textured photograph.
    const common = sides.length === 2 && Math.abs(bands.left - bands.right) <= 2.01 * bands.mmPerPixel ?
      (bands.left + bands.right) / 2 : undefined;
    frame.left = Math.max(0, Math.round(common ?? bands.left) - gap);
    frame.right = Math.max(0, Math.round(common ?? bands.right) - gap);
    assumptions.add('Видимая ширина неподвижных щёк около ' + Math.round(bands.left) + ' мм слева и ' + Math.round(bands.right) +
      ' мм справа по пропорции фронтального фото.');
  }
  const maximum = Math.min(3000, body.depth - gap);
  const savedStyleRadius = round(Math.min(28, shell.width * .028, body.depth * .08));
  const sideRadiiMm: Partial<Record<'left' | 'right', number>> = {};
  for (const side of sides) {
    // Leave a straight assembly land between the circular shoulder and the drawer gap.
    const radius = observed.radiusMm ?? (bands ? Math.min(maximum, Math.round(frame[side] - gap)) : savedStyleRadius);
    if (radius <= 0 || radius >= body.depth || shell.sharedSides?.[side])
      fail(body.name + ' — радиус ' + radius + ' мм не помещается в отдельном корпусе глубиной ' + body.depth + ' мм.');
    sideRadiiMm[side] = radius;
    frame[side] = Math.max(frame[side], radius + gap);
  }
  if (frame.left + frame.right > shell.width - 60)
    fail(body.name + ' — неподвижные щёки выбранного радиуса не оставляют рабочего проёма для ящиков в ширине ' + shell.width + ' мм.');
  front.drawerFrame = frame;
  const radii = sides.map(side => sideRadiiMm[side]!);
  const radiusMm = Math.min(...radii), asymmetric = new Set(radii).size > 1;
  if (observed.radiusMm === undefined) {
    const label = asymmetric ? sides.map(side => sideRadiiMm[side] + ' мм ' + (side === 'left' ? 'слева' : 'справа')).join(' и ') : radiusMm + ' мм';
    assumptions.add('Для эскиза принят круговой переход ' + label + (bands ? ' по видимой ширине щёк. ' : '. Ширина щёк по фото не подтверждена. ') +
      'Глубину поворота и профиль нужно сверить по виду сверху или обмеру.');
  } else if (bands && sides.some(side => frame[side] + gap > bands[side] + gap * 2)) {
    assumptions.add('Для заданного радиуса R' + radiusMm + ' мм ширина неподвижных щёк увеличена за счёт проёма ящиков.');
  }
  const separateStock = observed.separateStock;
  const cheekMaterialId = separateStock ? undefined : front.materialId ?? defaultFront;
  if (cheekMaterialId) assumptions.add('Щёки облицованы в отделке фасадов по всей дуге и прямой боковине. Для эскиза принят припуск облицовки 0,8 мм.');
  const sideWidthsMm = bands ? Object.fromEntries(sides.map(side => [side, frame[side]])) : undefined;
  return { radiusMm, sides, ...(asymmetric && { sideRadiiMm }), ...(sideWidthsMm && { sideWidthsMm }),
    ...(separateStock && { separateStock }), ...(cheekMaterialId && { cheekMaterialId }) };
}

function makeShell(body: Placed, shell: Shell, index: number, many: boolean, leaves: Leaf[], thickness: number,
  finishing: Finishing, cavities: Cavity[], tierSeams: Map<string, number>): Block {
  const id = many ? `${body.id}-b${index + 1}` : body.id;
  const name = many ? body.name.slice(0, 125) + ' · Корпус ' + (index + 1) : body.name;
  const drawnTier = body.view?.topBox;
  const fullHeight = close(shell.height, body.height);
  const tier = fullHeight ? drawnTier?.heightMm ?? body.visual.dimensions?.topTierMm : undefined;
  const tierBottom = tier === undefined ? shell.height : shell.height - tier;
  if (drawnTier && fullHeight && !close(tierBottom, drawnTier.bottomMm, .5))
    fail(name + ' — высота антресоли не совпадает с размерной отметкой её пола.');
  if(tier!==undefined&&leaves.some(({shape,openingCell})=>openingCell&&shape.bottom<tierBottom-thickness&&shape.top>tierBottom+thickness))
    fail(name+' — граница антресоли пересекает открытую ячейку. Уточните высоту ярусов.');
  const tierLeaves = tier === undefined ? [] : leaves.filter(({ shape,openingCell }) =>
    openingCell ? middle(shape.bottom,shape.top)>=tierBottom :
      shape.top >= shell.height - shell.height * .10 &&
        (middle(shape.bottom, shape.top) >= tierBottom || close(shape.bottom, tierBottom, shell.height * .06)));
  const lower = leaves.filter(leaf => !tierLeaves.includes(leaf));
  if (drawnTier && fullHeight && !tierLeaves.length) {
    const closed = lower.filter(({ face, shape }) => (face.kind === 'door' || face.kind === 'mirror') &&
      shape.bottom < tierBottom * .5 && Math.abs(shape.top - tierBottom) <= shell.height * .09 && shape.top < shell.height - 28);
    const span = sum(closed.map(({ shape }) => overlap(shape.left, shape.right, shell.left, shell.left + shell.width)));
    if (closed.length && span >= shell.width * .82 && closed.every(leaf => close(leaf.shape.top, closed[0].shape.top, 30))) {
      tierLeaves.push(...closed.map(({ shape, face }): Leaf => ({ face: { kind: 'door', bbox: face.bbox },
        shape: { ...shape, bottom: shape.top, top: shell.height } })));
      finishing.assumptions.add('Тип закрывания верхнего ряда без разметки принят по размерному коробу и шву соседних створок.');
    }
  }
  const columns = [...(body.view?.columns ?? [])].filter(c => {
    const x = middle(c.leftMm, c.rightMm);
    return x >= shell.left - eps && x < shell.left + shell.width + eps;
  }).sort((a, b) => a.leftMm - b.leftMm);
  const singleDoorRow = lower.length>0 && lower.every(f=>f.face.kind==='door'||f.face.kind==='mirror') && rowsOf(lower).length===1;
  const widths = finishing.sharedInterior && singleDoorRow && columns.length<=1 ? [shell.width] :
    baySpans(shell, columns, lower, thickness, finishing.photo && !body.view);
  const bays: Bay[] = [];
  let left = shell.left;
  for (const [bayIndex, w] of widths.entries()) {
    const right = left + w, column = columns[bayIndex];
    const local = lower.filter(({ shape }) => {
      const x = middle(shape.left, shape.right);
      return x >= left - eps && (bayIndex === widths.length - 1 || x < right - eps);
    });
    const rows=rowsOf(local);
    const {groups,separators}=finishing.photo&&!body.view?photographRows(rows,body,finishing):{groups:rows,separators:observedOpenDividers(rows)};
    const levels = [...new Set(column?.shelfLevelsMm ?? [])].filter(Number.isFinite).sort((a, b) => a - b);
    const limits = dividerLevels(groups, body.plinth, tierBottom, levels, thickness, separators, name, bayIndex + 1);
    const localSeams=finishing.photo&&column?body.visual.observedClosureSeams?.filter(seam=>
      close(seam.leftMm,column.leftMm)&&close(seam.rightMm,column.rightMm)&&
      column.shelves?.some(shelf=>shelf.confirmed&&close(shelf.levelMm,seam.dividerBottomMm))):undefined;
    const zones: Zone[] = [];
    const drawerStack = finishing.photo && !body.view ? photographicDrawerStack(groups, limits, left, right, name, finishing, body, thickness) : undefined;
    if (drawerStack) {
      bays.push({ id: `c${bayIndex + 1}`, name: 'Вертикальный отсек ' + (bayIndex + 1), width: w,
        zones: [{ id: 'drawers', name: 'Выдвижные ящики', height: round(tierBottom - body.plinth), shelves: [], front: drawerStack }] });
      left = right;
      continue;
    }
    for (let i = 1; i < limits.length; i++) {
      const lo = limits[i - 1], hi = limits[i], h = hi - lo;
      const group = groups[i - 1] ?? [];
      const divider=separators.get(i),openDividers=rowOpenDividers(group,left,thickness);
      const front = frontFor(group, w, h, name, finishing,lo);
      // A measured internal seam is represented by the physical bottom face of its divider.
      const upperDatum = i < limits.length - 1 ? divider&&divider.level===undefined?'center':'bottom' : undefined;
      const firstShelf = lo + thickness;
      const lastShelf = hi - thickness - (i === limits.length - 1 && tier === undefined ? thickness : 0);
      const shelves = levels.filter(y => y >= firstShelf - eps && y <= lastShelf + eps).map(y => round(y - lo));
      const measuredRods = (column?.rodLevelsMm ?? []).filter(level => level > lo && level < hi).map(level => ({ y: round(level - lo) }));
      if (front?.kind === 'drawers' && (shelves.length || measuredRods.length))
        fail(name + ' — чертёж показывает полку или штангу в объёме выдвижной коробки.');
      const matches=i<limits.length-1?localSeams?.filter(seam=>close(seam.dividerBottomMm,hi,.25)):[];
      const upperFrontSeam=matches?.length===1?matches[0].frontYmm:undefined;
      const zone: Zone = { id: `z${i}`, name: front?.kind === 'drawers' ? 'Выдвижное отделение' : 'Отделение ' + i,
        height: round(h), shelves, ...(measuredRods.length && { rods: measuredRods }), ...(front && { front }), ...(upperDatum && { upperDatum }),
        ...(upperFrontSeam!==undefined&&{upperFrontSeam}),
        ...(divider&&{upperDivider:divider.kind}),...(openDividers&&{openDividers}) };
      if (front?.kind !== 'drawers'&&!openDividers) cavities.push({ zone, column: `${id}/${bayIndex + 1}`, bottom: lo,
        lo: firstShelf, hi: lastShelf + thickness, thickness, concealed: !!front, fixed: new Set(shelves.filter(level => !column?.shelves ||
          column.shelves.some(item => item.confirmed && close(item.levelMm, level + lo)))) });
      if (finishing.photo && group.length === 1 && group[0].face.kind === 'open') {
        finishing.niches.push({ id: `${id}-niche-${bayIndex + 1}-${i}`, moduleId: id, body, observed: group[0].shape,
          inside: { left: left + (bayIndex === 0 ? (shell.sharedSides?.left ? 0 : thickness) : thickness / 2),
            right: right - (bayIndex === widths.length - 1 ? (shell.sharedSides?.right ? 0 : thickness) : thickness / 2),
            bottom: firstShelf, top: lastShelf + thickness }, clearFront: material(finishing.front).thickness });
      }
      zones.push(zone);
    }
    bays.push({ id: `c${bayIndex + 1}`, name: 'Вертикальный отсек ' + (bayIndex + 1), width: w, zones });
    left = right;
  }

  let topTier: Block['topTier'];
  if (tier !== undefined) {
    const hasOpenCells=hasCells(tierLeaves);
    if(hasOpenCells&&!openRow(tierLeaves))
      fail(name+' — укажите отдельные границы закрытых фасадов и открытых ячеек в антресоли.');
    const bottom = tierLeaves.length ? sum(tierLeaves.map(leaf => leaf.shape.bottom)) / tierLeaves.length : tierBottom;
    const visualHeight = round(shell.height - bottom - 2 * gap);
    const adjacent = bays.every(bay => {
      const f = bay.zones.at(-1)?.front;
      return f && (f.kind === 'doors' || f.kind === 'mirror' || f.kind === 'flap');
    });
    const frontHeight = !hasOpenCells && tierLeaves.length && (bottom >= tierBottom || adjacent) && !close(bottom, tierBottom, 2) &&
      visualHeight > 20 && visualHeight < shell.height - body.plinth - 4 * gap ? visualHeight : undefined;
    if (frontHeight !== undefined) tierSeams.set(id, frontHeight);
    const resolveFixedDoors=!!drawnTier&&adjacent&&!finishing.preserveUpper&&tierLeaves.length>=2&&rowsOf(tierLeaves).length===1&&
      tierLeaves.every(({face})=>face.kind==='fixed'&&!/неподвиж|намертв|фальш[- ]?панел|без\s+открыван/iu.test(face.basis??''));
    const observed=resolveFixedDoors?tierLeaves.map((leaf):Leaf=>({...leaf,face:{...leaf.face,kind:'door'}})):tierLeaves;
    if(resolveFixedDoors)finishing.assumptions.add('Отдельные фасады по швам начерченного верхнего яруса приняты распашными.');
    const front = frontFor(observed, shell.width, frontHeight === undefined ? tier : frontHeight + 2 * gap, name + ' · Антресоль', finishing,
      frontHeight===undefined?tierBottom:shell.height-frontHeight-2*gap);
    const topRows=hasOpenCells?rowsOf(tierLeaves):[];
    if(topRows.length>1&&topRows.some(row=>row.length!==1))
      fail(name+' — в антресоли совмещены стойки и полки нескольких ячеек. Уточните отдельные ярусы.');
    const openDividers=topRows.length===1?rowOpenDividers(topRows[0],shell.left,thickness):undefined;
    const shelves=topRows.slice(1).map(([leaf],i)=>round(middle(topRows[i][0].shape.top,leaf.shape.bottom)-thickness/2-tierBottom));
    topTier = { id: 'loft', name: 'Антресоль', height: tier, shelves, ...(front && { front }),...(openDividers&&{openDividers}),
      ...(frontHeight !== undefined && front?.kind !== 'drawers' && { frontHeight }) };
    if (front?.kind !== 'drawers'&&!openDividers) cavities.push({ zone: topTier, column: `${id}/upper`, bottom: tierBottom,
      lo: tierBottom + thickness, hi: shell.height - thickness, thickness, concealed: !!front });
  }
  const [dx, dy, dz] = rotateY([shell.left, 0, 0], yawMatrix(body.yaw));
  const frontCorners = photoFrontCorners(body, shell, bays, many, finishing);
  const fit = finishing.drawerFrontFit ?? body.visual.drawerBank?.frontFit;
  const drawerFrontFit = !many && !topTier && bays.length===1 && bays[0].zones.length===1 &&
    bays[0].zones[0].front?.kind==='drawers' && fit==='inset' ? fit : undefined;
  return { id, name, width: shell.width, height: shell.height, depth: body.depth, plinth: body.plinth,
    x: round(body.x + dx), y: round(body.y + dy), z: round(body.z + dz), yaw: body.yaw, bays, topTier, sharedSides: shell.sharedSides, frontCorners,
    flushFacades: true, ...(drawerFrontFit && {drawerFrontFit}) };
}

type RequiredClosings = { drawers?: number; flaps?: number };

function placeLowLeaves(body: Placed, shell: Shell, leaves: Leaf[], thickness: number, expected: RequiredClosings) {
  if (!body.view || shell.height >= body.height * .65) return leaves;
  const proved = body.view.columns?.filter(column => column.leftMm >= shell.left - eps &&
    column.rightMm <= shell.left + shell.width + eps);
  const moving = leaves.filter(item => item.face.kind === 'drawer' || item.face.kind === 'flap');
  if (proved?.length !== 1 || !moving.length || leaves.some(item => item.face.kind === 'door' || item.face.kind === 'mirror')) return leaves;
  const column = proved[0];
  const observed=body.visual.observedClosureSeams?.some(seam=>close(seam.leftMm,column.leftMm)&&close(seam.rightMm,column.rightMm));
  if(!observed&&(expected.drawers===undefined||expected.flaps===undefined))return leaves;
  const levels = [body.plinth, ...column.shelfLevelsMm.filter(level => level > body.plinth + 2 * thickness + 30 &&
    level < shell.height - 2 * thickness - 30), shell.height].sort((a, b) => a - b);
  const visualBottom = Math.min(...moving.map(leaf => leaf.shape.bottom));
  const visualTop = Math.max(...moving.map(leaf => leaf.shape.top));
  const rise = (height: number) => body.plinth + (height - visualBottom) * (shell.height - body.plinth) / (visualTop - visualBottom);
  const visualRows = rowsOf(moving);
  const own: Leaf[] = [];
  for (let i = 1; i < levels.length; i++) {
    const bottom = levels[i - 1], top = levels[i];
    const candidates = visualRows.length === levels.length - 1 ? visualRows[i - 1] : moving;
    const best = candidates.map(leaf => ({ leaf, span: overlap(bottom, top, rise(leaf.shape.bottom), rise(leaf.shape.top)) }))
      .sort((a, b) => b.span - a.span)[0];
    if (candidates === moving && best.span < (top - bottom) * .3) return leaves;
    const { shape, pull, face } = best.leaf;
    const x = (value: number) => shell.left + (value - shape.left) * shell.width / (shape.right - shape.left);
    const y = (value: number) => bottom + (value - shape.bottom) * (top - bottom) / (shape.top - shape.bottom);
    own.push({ face, shape: { left: shell.left, right: shell.left + shell.width, bottom, top },
      pull: pull && { left: x(pull.left), right: x(pull.right), bottom: y(pull.bottom), top: y(pull.top) } });
  }
  return own;
}

function separateFrontSeams(blocks:Block[]) {
  const active:Zone[]=[];
  for(const block of blocks)for(const bay of block.bays) {
    let bottom=block.plinth??0;
    const projected=bay.zones.map((zone,i)=>{
      const next=bay.zones[i+1], top=bottom+zone.height, seam=zone.upperFrontSeam;
      const valid=seam!==undefined&&next&&acceptsSeparateFrontSeam(zone.front)&&acceptsSeparateFrontSeam(next.front)&&
        !bay.front&&!zone.upperDivider&&seam-bottom>storageConstructionLimits.height+2*gap&&
        top+next.height-seam>storageConstructionLimits.height+2*gap;
      bottom=top;
      return {zone,seam:valid?seam:undefined,top};
    });
    const levels=[block.plinth??0,...projected.map(mark=>mark.seam??mark.top)];
    const fits=levels.every((level,i)=>!i||level-levels[i-1]>storageConstructionLimits.height+2*gap);
    for(const {zone,seam} of projected){
      if(seam===undefined||!fits)delete zone.upperFrontSeam;
      else active.push(zone);
    }
  }
  return active;
}

function makeBlocks(body: Placed, thickness: number, finishing: Finishing, cavities: Cavity[], expected: RequiredClosings, tierSeams: Map<string, number>) {
  const shells = drawingShells(body, thickness);
  const perShell = shells.map((): Leaf[] => []);
  const locateDoorPulls:DoorPullPattern|undefined=finishing.photo?(kind,count)=>!finishing.uniformDoorPulls(kind,count):undefined;
  for (const leaf of expandFaces(body,thickness,locateDoorPulls)) {
    const x = middle(leaf.shape.left, leaf.shape.right);
    let index = shells.findIndex(shell => x >= shell.left - eps && x <= shell.left + shell.width + eps);
    if (index < 0) {
      const coverage = shells.map(shell => overlap(shell.left, shell.left + shell.width, leaf.shape.left, leaf.shape.right));
      const span = Math.max(...coverage);
      if (span > (leaf.shape.right - leaf.shape.left) / 2) index = coverage.indexOf(span);
    }
    const shell=shells[index];
    if (body.view && shell && shell.height<body.height*.65 && leaf.face.kind==='fixed' &&
      !/мягк|обивк|подушк|фальш|накладк|отдельн\p{L}*\s+панел/iu.test(leaf.face.basis??'') &&
      Math.abs(leaf.shape.bottom-shell.height)<=Math.max(22,body.height*.045) && leaf.shape.top-leaf.shape.bottom<body.height*.08 &&
      overlap(shell.left,shell.left+shell.width,leaf.shape.left,leaf.shape.right)>.72*shell.width &&
      (/сидень|скамь|банкетк/iu.test(leaf.face.basis??'') || body.visual.faces.some(other=>
        other!==leaf.face && ['door','flap','drawer'].includes(other.kind) &&
        Math.abs(other.bbox[1]-leaf.face.bbox[3])<=(body.visual.bbox[3]-body.visual.bbox[1])*.045 &&
        overlap(leaf.face.bbox[0],leaf.face.bbox[2],other.bbox[0],other.bbox[2])>.75*(leaf.face.bbox[2]-leaf.face.bbox[0])))) continue;
    if (index < 0 || leaf.shape.bottom >= shells[index].height - eps) {
      if (leaf.face.kind === 'open') continue; // Open wall above a stepped corpus is a void, not another cabinet.
      fail(body.name + ' — видимый фасад не сопоставлен ни с одним корпусом на чертеже.');
    }
    perShell[index].push(leaf);
  }
  return shells.map((shell, i) => makeShell(body, shell, i, shells.length > 1,
    placeLowLeaves(body, shell, perShell[i], thickness, expected), thickness, finishing, cavities, tierSeams));
}

function countClosings(groups: Block[][], expected: RequiredClosings, cavities: Cavity[], assumptions: Set<string>, pushes: boolean) {
  if (expected.drawers === undefined || expected.flaps === undefined) return;
  const rows = groups.flatMap(blocks => {
    const tall = Math.max(...blocks.map(block => block.height));
    return blocks.flatMap(block => {
      const low = block.height < tall * .65;
      const zones = block.bays.flatMap(bay => bay.zones);
      const bench = low && zones.length === 1 && blocks.some(other => other.height > block.height && other.height < tall * .65 &&
        (close(other.x! + other.width, block.x!) || close(block.x! + block.width, other.x!)));
      return [...zones, ...(block.topTier ? [block.topTier] : [])].flatMap(zone => zone.front && (zone.front.kind === 'drawers' || zone.front.kind === 'flap')
        ? [{ zone, front: zone.front, bench, bank: low ? zones.length : 1, label: block.name }] : []);
    });
  });
  const actual = sum(rows.filter(row => row.front.kind === 'drawers').map(row => row.front.count ?? 1));
  const measuredGrouping = pushes && rows.some(row => row.bench) && rows.some(row => row.bank > 1);
  if (actual === expected.drawers && !measuredGrouping) return;
  if (rows.length !== expected.drawers + expected.flaps || rows.some(row => (row.front.count ?? 1) !== 1)) return;
  // Equal-looking push fronts can share a photo appearance while the literal card assigns different functions.
  const eligible = rows.filter(({ zone, front }) => (pushes || !front.pull) && !front.hinge && !front.travel && !zone.rods?.length &&
    !(Array.isArray(zone.shelves) ? zone.shelves.length : zone.shelves));
  const preserveDrawers = rows.filter(row => !eligible.includes(row) && row.front.kind === 'drawers').length;
  const count = expected.drawers - preserveDrawers;
  if (count < 0 || count > eligible.length) return;
  const ordered = [...eligible].sort((a, b) => Number(b.bench) - Number(a.bench) || a.bank - b.bank ||
    Number(b.front.kind === 'drawers') - Number(a.front.kind === 'drawers') || a.zone.height - b.zone.height);
  let reassigned = false;
  for (const [index, { zone, front }] of ordered.entries()) {
    const kind = index < count ? 'drawers' : 'flap';
    reassigned ||= front.kind !== kind;
    front.kind = kind;
    zone.name = index < count ? 'Выдвижное отделение' : 'Откидное отделение';
    const cell = cavities.findIndex(item => item.zone === zone);
    if (index < count && cell >= 0) cavities.splice(cell, 1);
  }
  if (reassigned) {
    const locations = [...new Set(ordered.slice(0, count).map(row => row.label))];
    const assignment = locations.length ? ' Эскизная привязка ящика: ' + locations.join(', ') + '.' : '';
    assumptions.add(('Число ящиков и откидных секций взято из карточки.' + assignment).slice(0, 300));
  }
}

function settleTopTier(groups: Block[][], bodies: Placed[], proof: RequiredClosings, written: string,
  assumptions: Set<string>, tierSeams: ReadonlyMap<string, number>) {
  if (proof.drawers === undefined || proof.flaps === undefined || proof.drawers + proof.flaps === 0) return;
  if (/(?:ящик|выдвижн|откидн)\p{L}*[^.;\n]{0,35}(?:в\s+антресол|верхн\p{L}*\s+ярус)|(?:верхн\p{L}*\s+(?:ярус|короб|фасад)|антресол\p{L}*)[^.;\n]{0,35}(?:выдвижн|ящик|откидн)/iu.test(written)) return;
  const lower = groups.flatMap((blocks, i) => bodies[i].view?.columns?.length ? blocks.flatMap(block =>
    block.bays.flatMap(bay => bay.zones.flatMap(zone => zone.front && (zone.front.kind === 'flap' || zone.front.kind === 'drawers') ? [zone.front] : []))) : []);
  if (lower.length !== proof.drawers + proof.flaps || lower.some(front => (front.count ?? 1) !== 1)) return;
  for (const [index, blocks] of groups.entries()) {
    if (!bodies[index].view?.topBox) continue;
    for (const block of blocks) {
      const tier = block.topTier, front = tier?.front;
      if (!tier || !front || (front.kind !== 'drawers' && front.kind !== 'flap') || front.hinge || front.travel || front.boxMaterialId || front.bottomMaterialId) continue;
      front.kind = 'doors';
      tier.frontHeight = tierSeams.get(block.id);
      assumptions.add('Нижние отделения вмещают указанное число ящиков и откидных секций. Верхние фасады приняты распашными.');
    }
  }
}

function shelfLevels(cell: Cavity) { return Array.isArray(cell.zone.shelves) ? cell.zone.shelves : []; }

function clearHeights(cell: Cavity) {
  const seats = shelfLevels(cell).map(level => ({ low: level + cell.bottom, high: level + cell.bottom + cell.thickness }));
  for (const rod of cell.zone.rods ?? []) seats.push({ low: rod.y + cell.bottom - 300, high: rod.y + cell.bottom + 22 });
  const result: { cell: Cavity; low: number; high: number }[] = [];
  let base = cell.lo;
  for (const seat of [...seats.sort((a, b) => a.low - b.low), { low: cell.hi, high: cell.hi }]) {
    if (seat.low > base + eps) result.push({ cell, low: base, high: seat.low });
    base = Math.max(base, seat.high);
  }
  return result;
}

function completeFittings(cavities: Cavity[], expected: { shelves?: number; rods?: number }, assumptions: Set<string>) {
  if (expected.shelves !== undefined) {
    let remove = sum(cavities.map(cell => shelfLevels(cell).length)) - expected.shelves;
    for (const cell of cavities) {
      if (remove <= 0) break;
      cell.zone.shelves = shelfLevels(cell).filter(level => {
        if (remove <= 0 || cell.fixed?.has(level)) return true;
        remove--;
        return false;
      });
    }
    if (remove > 0) fail('Число однозначно начерченных полок превышает количество по спецификации.');
  }
  const missingRods = (expected.rods ?? 0) - sum(cavities.map(cell => cell.zone.rods?.length ?? 0));
  if (missingRods > 0) {
    const available = cavities.filter(cell => cell.concealed).flatMap(clearHeights)
      .filter(span => span.high - span.low >= 250)
      .sort((a, b) => (b.high - b.low) - (a.high - a.low));
    const used = new Set(cavities.filter(cell => cell.zone.rods?.length).map(cell => cell.column));
    for (let count = 0; count < missingRods; count++) {
      const fresh = available.findIndex(span => !used.has(span.cell.column));
      const span = available.splice(fresh >= 0 ? fresh : 0, 1)[0];
      if (!span) fail('Штанги по спецификации не помещаются в распознанные закрытые отделения.');
      const { cell, high } = span;
      (cell.zone.rods ??= []).push({ y: round(high - 60 - cell.bottom) });
      used.add(cell.column);
    }
    assumptions.add('Отметки штанг в свободных отделениях приняты для эскиза.');
  }
  const missing = (expected.shelves ?? 0) - sum(cavities.map(cell => shelfLevels(cell).length));
  for (let count = 0; count < missing; count++) {
    const available = cavities.filter(cell => cell.concealed).flatMap(clearHeights)
      .filter(span => span.high - span.low >= span.cell.thickness + 60)
      .sort((a, b) => (b.high - b.low) - (a.high - a.low));
    const span = available[0];
    if (!span) fail('Полки по спецификации не помещаются в распознанные закрытые отделения.');
    const { cell, low, high } = span;
    cell.zone.shelves = [...shelfLevels(cell), round(middle(low, high - cell.thickness) - cell.bottom)].sort((a, b) => a - b);
  }
  if (missing > 0) assumptions.add('Неподписанные отметки части внутренних полок распределены по доступным отделениям.');
}

type WallMount = { wall: Wall; body: Placed; shape: Shape; steps?: WallStep[]; separate: boolean };

function slatFootprint(body: Placed, observed: Shape): Pick<WallMount, 'shape' | 'steps'> {
  const shells = body.view?.shells?.filter(shell => shell.topMm < body.height * .7 &&
    overlap(observed.left, observed.right, shell.leftMm, shell.rightMm) >= shell.widthMm * .65);
  if (!shells?.length || !shells.some(shell => close(observed.bottom, shell.topMm, body.height * .06))) return { shape: observed };
  const left = Math.min(...shells.map(shell => shell.leftMm)), right = Math.max(...shells.map(shell => shell.rightMm));
  const shape = { left: close(observed.left, left, body.width * .04) ? left : observed.left,
    right: close(observed.right, right, body.width * .04) ? right : observed.right,
    bottom: Math.min(...shells.map(shell => shell.topMm)), top: close(observed.top, body.height, body.height * .025) ? body.height : observed.top };
  const boundaries = [...new Set([shape.left, shape.right, ...shells.flatMap(shell => [shell.leftMm, shell.rightMm])])]
    .filter(value => value >= shape.left && value <= shape.right).sort((a, b) => a - b);
  const steps = boundaries.slice(1).map((end, i) => {
    const start = boundaries[i], center = middle(start, end);
    const support = shells.find(shell => center >= shell.leftMm && center < shell.rightMm);
    return { left: round(start - shape.left), right: round(end - shape.left), bottom: support?.topMm ?? shape.bottom };
  });
  return { shape, steps };
}

function signedWallShelf(brief: string, notes: readonly SourceNote[]) {
  const text = [brief, ...notes.filter(note => note.role === 'specification').flatMap(note => note.requirements)].join('\n');
  const results = [...text.matchAll(/полк\p{L}*\s*[:—–-]?\s*(\d+(?:[.,]\d+)?)\s*[×xх]\s*(\d+(?:[.,]\d+)?)\s*[×xх]\s*(\d+(?:[.,]\d+)?)\s*(мм|см|mm|cm)(?!\p{L})/giu)];
  const sizes = results.map(([, w, d, t, unit]) => {
    const multiplier = /^(?:cm|см)$/iu.test(unit) ? 10 : 1;
    const mm = (value: string) => Number(value.replace(',', '.')) * multiplier;
    return { width: mm(w), depth: mm(d), thickness: mm(t) };
  });
  const [first] = sizes;
  if (first && sizes.every(size => size.width === first.width && size.depth === first.depth && size.thickness === first.thickness)) return first;
}

function makeWallParts(layout: FastPerception, bodies: Placed[], board: string, metal: string, expectedHooks: number | undefined,
  brief: string, notes: readonly SourceNote[], assumptions: Set<string>) {
  const byId = new Map(bodies.map(body => [body.id, body]));
  const accessories = new Map(layout.accessories.map(item => [item.id, item]));
  const walls = new Map<string, WallMount>();
  const loose: WebSpec['panels'] = [];
  const attached = new Map<string, string[]>();
  const separate = new Set<string>();
  function countPart(bodyId: string, moduleId: string, standalone: boolean) {
    if (standalone) {
      separate.add(moduleId);
      return;
    }
    const list = attached.get(bodyId) ?? [];
    list.push(moduleId);
    attached.set(bodyId, list);
  }
  const wallMaterial = resolveMaterial(layout.finishes?.wall, ['board', 'front'], board, assumptions);
  const explicitSlatCounts = new Set([brief, ...notes.filter(note => note.role === 'specification').flatMap(note => note.requirements)]
    .flatMap(text => [...text.matchAll(/(?<![\p{L}\d])([1-9]\d*)\s+(?:реек|рейки|рейка)(?!\p{L})/giu)].map(match => Number(match[1]))));
  function bodyFor(accessory: Accessory): Placed {
    let id = accessory.parentId;
    while (!byId.has(id)) id = accessories.get(id)!.parentId;
    return byId.get(id)!;
  }
  function createWall(accessory: Accessory, materialId: string, name: string, offset = 0) {
    const body = bodyFor(accessory), visual = asShape(accessory.bbox, body);
    const { shape: observed, steps } = accessory.kind === 'slats' && accessory.widthMm === undefined && accessory.heightMm === undefined ?
      slatFootprint(body, visual) : { shape: visual };
    if(steps&&accessory.basis===visibleSlatMountAssumption)assumptions.add(visibleSlatMountAssumption);
    const shape = { ...observed, right: accessory.widthMm === undefined ? observed.right : observed.left + accessory.widthMm,
      top: accessory.heightMm === undefined ? observed.top : observed.bottom + accessory.heightMm };
    const thickness = accessory.thicknessMm ?? material(materialId).thickness;
    const clearance = (steps ? -thickness : 0) - offset;
    const [dx, y, dz] = rotateY([shape.left, shape.bottom, body.depth + clearance], yawMatrix(body.yaw));
    const wall: Wall = { id: accessory.id, name, x: round(body.x + dx), y: round(body.y + y), z: round(body.z + dz), yaw: body.yaw,
      width: round(shape.right - shape.left), height: round(shape.top - shape.bottom), materialId, thickness: accessory.thicknessMm };
    const mount = { wall, body, shape, steps, separate: outsideCabinet(shape, body) };
    walls.set(accessory.id, mount);
    return mount;
  }
  const bases = layout.accessories.filter(item => item.kind === 'panel' || item.kind === 'slats');
  const oneSlatRow = bases.filter(item => item.kind === 'slats').length === 1;
  for (const accessory of [...bases.filter(item => item.kind === 'panel'), ...bases.filter(item => item.kind === 'slats')]) {
    const mat = resolveMaterial(accessory.finish, ['board', 'front'], wallMaterial, assumptions);
    if (accessory.kind === 'panel') createWall(accessory, mat, 'Настенная панель');
    else {
      const parent = walls.get(accessory.parentId), shape = asShape(accessory.bbox, bodyFor(accessory));
      const same = parent && (['left', 'right', 'bottom', 'top'] as const).every(axis => close(shape[axis], parent.shape[axis], 10));
      const row = same ? createWall({ ...accessory, id: parent.wall.id, thicknessMm: parent.wall.thickness }, parent.wall.materialId, 'Реечная панель') :
        createWall(accessory, mat, 'Реечная панель', parent ? parent.wall.thickness ?? material(parent.wall.materialId).thickness : 0);
      if (same) walls.set(accessory.id, row);
      const single = row.wall.width <= 120 && accessory.count === 1;
      const observed = accessory.slatWidthMm && accessory.slatPitchMm && accessory.slatWidthMm < accessory.slatPitchMm && accessory.slatWidthMm <= row.wall.width;
      const proven = oneSlatRow && explicitSlatCounts.size === 1 ? [...explicitSlatCounts][0] : undefined;
      const observedCount = observed ? 1 + Math.floor((row.wall.width - accessory.slatWidthMm!) / accessory.slatPitchMm!) : undefined;
      const parsedCount = accessory.count && (accessory.count > 1 || single) ? accessory.count : undefined;
      const measuredCount = parsedCount && observedCount !== undefined && parsedCount <= observedCount &&
        parsedCount>=(accessory.slatMinimumCount??1) ? parsedCount : observedCount;
      const count = proven ?? measuredCount ?? parsedCount ?? clamp(Math.round(row.wall.width / 42), 1, 120);
      const step = row.wall.width / count;
      const measuredFit = observed && count <= observedCount!;
      row.wall.slats = { count, width: measuredFit ? accessory.slatWidthMm! : round(step * .52), projection: accessory.depthMm ?? 12, materialId: mat,
        ...(measuredFit && { spacing: accessory.slatPitchMm }) };
      if (!measuredFit) assumptions.add('Ширина и шаг реек без подписанных размеров приняты для эскиза.');
      if (accessory.depthMm === undefined) assumptions.add('Глубина реек без подписанного размера принята для эскиза.');
    }
  }
  function mountFor(accessory: Accessory, body: Placed, shape: Shape, w: number, h: number) {
    const explicit = walls.get(accessory.parentId);
    const fits = ({ shape: boundary, body: owner, steps }: WallMount) => owner === body && shape.left >= boundary.left - eps &&
      shape.left + w <= boundary.right + eps && shape.bottom >= boundary.bottom - eps && shape.bottom + h <= boundary.top + eps &&
      !steps?.some(step => overlap(step.left + boundary.left, step.right + boundary.left, shape.left, shape.left + w) > eps && shape.bottom < step.bottom - eps);
    if (explicit && fits(explicit)) return explicit;
    return [...walls.values()].filter(fits).sort((a, b) => Number(!!b.wall.slats) - Number(!!a.wall.slats) ||
      a.wall.width * a.wall.height - b.wall.width * b.wall.height)[0];
  }
  const shelves = layout.accessories.filter(item => item.kind === 'shelf');
  const verifiedCards=notes.filter(note=>note.role==='specification'&&note.transcribed&&!note.needsOriginal);
  const shelfRequirements=[brief,...verifiedCards.flatMap(note=>[...note.requirements,...note.layout])];
  const documentation=readMeasuredShelfSpecification(shelfRequirements);
  if(documentation?.count!==undefined&&documentation.count!==shelves.length)
    throw measuredBoardConflict('В задании указано отдельных настенных полок — '+documentation.count+
      '. Удалось привязать к сборке '+shelves.length+'. Уточните расположение полок на общем виде.');
  const authorizedExtras=documentsIndependentShelves(shelfRequirements.join('\n'));
  const legacyShelf=shelves.length===1?signedWallShelf(brief,notes):undefined;
  const documentedSizes=documentation?.sizesMm?.map(([width,depth,thickness])=>({width,depth,thickness}))??(legacyShelf?[legacyShelf]:[]);
  const signedByPart=new Map<string,(typeof documentedSizes)[number]>();
  if(shelves.length===1&&documentedSizes.length===1)signedByPart.set(shelves[0].id,documentedSizes[0]);
  const pendingSizes=signedByPart.size?[]:documentedSizes.filter(size=>{
    const {width,depth,thickness}=size;
    const measured=shelves.filter(part=>part.widthMm===width&&part.depthMm===depth&&part.thicknessMm===thickness);
    for(const part of measured)signedByPart.set(part.id,size);
    return !measured.length;
  });
  while(pendingSizes.length){
    const available=shelves.filter(part=>!signedByPart.has(part.id));
    const options = pendingSizes.map(size=>available.filter(part=>{
      const body=bodyFor(part);
      if(!body.view||(part.widthMm!==undefined&&part.widthMm!==size.width)||(part.depthMm!==undefined&&part.depthMm!==size.depth)||
        (part.thicknessMm!==undefined&&part.thicknessMm!==size.thickness))return false;
      const span=asShape(part.bbox,body);
      return close(span.right-span.left,size.width,size.width*.13);
    }));
    const unique=options.findIndex(parts=>parts.length===1&&options.filter(other=>other.length===1&&other[0]===parts[0]).length===1);
    if(unique<0){
      const {width,depth,thickness}=pendingSizes[0];
      throw measuredBoardConflict('Настенная полка '+[width,depth,thickness].join(' × ')+
        ' мм указана в задании. Уточните её положение и опору на общем виде.');
    }
    signedByPart.set(options[unique][0].id,pendingSizes[unique]);
    pendingSizes.splice(unique,1);
  }
  const shelfChecks: WallShelfCheck[]=[];
  const rows = layout.accessories.filter(item => item.kind === 'hooks');
  for (const addon of layout.accessories) {
    if (addon.kind === 'panel' || addon.kind === 'slats') continue;
    const body = bodyFor(addon), shape = asShape(addon.bbox, body);
    const signed = signedByPart.get(addon.id);
    if(addon.kind==='shelf'&&addon.shelfEvidence==='uncertain'&&!signed&&!authorizedExtras)
      throw measuredBoardConflict(body.name+' — кроме полки по заданию видна ещё одна горизонтальная линия. Покажите её торец и просвет или подтвердите отдельную полку.');
    const w = signed && addon.kind === 'shelf' ? signed.width : addon.widthMm ?? round(shape.right - shape.left);
    const h = addon.heightMm ?? round(shape.top - shape.bottom);
    const finish = /^(?:полк|вешалк|настенное зеркало)/iu.test(addon.finish ?? '') && !/egger|шпон|мдф|лдсп|акрил/iu.test(addon.finish ?? '')
      ? undefined : addon.finish;
    const mat = addon.kind === 'mirror' ? silverMirror : resolveMaterial(finish, ['board', 'front'], wallMaterial, assumptions);
    const t = signed && addon.kind === 'shelf' ? signed.thickness : addon.thicknessMm ?? material(mat).thickness;
    const parent=addon.kind==='shelf'&&signed?walls.get(addon.parentId):undefined;
    if(parent&&w<=parent.wall.width+eps){
      const registered=clamp(shape.left,parent.shape.left,parent.shape.right-w);
      if(Math.abs(registered-shape.left)<=Math.max(12,parent.wall.width*.09)){
        shape.left=registered;shape.right=registered+w;
      }
    }
    const mount = mountFor(addon, body, shape, w, addon.kind === 'shelf' ? t : h);
    const x = mount ? round(Math.max(0, shape.left - mount.shape.left)) : 0;
    const y = mount ? round(Math.max(0, shape.bottom - mount.shape.bottom)) : 0;
    if (addon.kind === 'mirror') {
      if (mount) (mount.wall.mirrors ??= []).push({ id: addon.id, name: 'Настенное зеркало', x, y, width: w, height: h,
        materialId: mat, thickness: addon.thicknessMm });
      else createWall(addon, mat, 'Настенное зеркало');
      continue;
    }
    if (addon.kind === 'shelf') {
      const depth = signed?.depth ?? addon.depthMm ?? 220;
      shelfChecks.push({partId:(mount?storageWallShelfId(mount.wall.id,addon.id):addon.id)+'/panel',ownerId:body.id,
        yaw:body.yaw,width:signed?.width??addon.widthMm,depth:signed?.depth??addon.depthMm,thickness:signed?.thickness??addon.thicknessMm});
      if (!signed && addon.depthMm === undefined) assumptions.add('Глубина настенной полки без подписанного размера принята для эскиза.');
      if (mount) (mount.wall.shelves ??= []).push({ id: addon.id, name: 'Настенная полка', x, y, width: w, depth, thickness: t, materialId: mat });
      else {
        const from: Vec3 = [shape.left, shape.bottom, body.depth - depth];
        const to: Vec3 = [shape.left + w, shape.bottom + t, body.depth];
        const bounds = transformedAabb(from, to, body.yaw, [body.x, body.y, body.z]);
        loose.push(freePanelSchema.parse({ id: addon.id, name: 'Настенная полка', role: 'shelf', materialId: mat, plane: 'xz', thickness: t,
          uSize: round(bounds.max[0] - bounds.min[0]), vSize: round(bounds.max[2] - bounds.min[2]),
          x: round(bounds.min[0]), y: round(bounds.min[1]), z: round(bounds.min[2]) }));
        countPart(body.id, addon.id, outsideCabinet({ ...shape, right: shape.left + w, top: shape.bottom + t }, body));
      }
      continue;
    }
    const count = (rows.length === 1 ? expectedHooks : undefined) ?? addon.count;
    if (!count) fail('Число крючков не определено по исходному виду или карточке.');
    if (!mount && (walls.has(addon.parentId) || !outsideCabinet(shape, body) ||
      body.visual.kind !== 'composition' && !/настенн\p{L}*\s+вешалк|отдельн\p{L}*\s+вешалк|крючк\p{L}*[^.!?\n]{0,32}на\s+стене\s+(?:слева|справа|рядом)/iu.test(brief)))
      fail('Уточните опору крючков на общем виде. Они крепятся к облицовке ниши, к отдельной доске или к соседней стене?');
    const target = mount?.wall ?? createWall(addon, mat, 'Планка вешалки').wall;
    const hookHeight = round(clamp(h * .8, Math.min(8, h), Math.min(65, h)));
    (target.hookRows ??= []).push({ count, x, y, width: w, height: hookHeight, materialId: metal,
      hookWidth: round(Math.min(20, w / (count * 1.5))),
      ...(mount?.wall.slats && { mountRail: { height: Math.min(h, 32), thickness: 12, materialId: mat } }) });
  }
  const mounts = [...new Set(walls.values())];
  for (const mount of mounts) countPart(mount.body.id, mount.wall.id + '-panel-assembly', mount.separate);
  return { wallPanels: mounts.map(entry => entry.wall), loose, shelfChecks,
    cuts: mounts.flatMap(({ wall, steps, body }) => steps ? [{ id: wall.id, steps, yaw: body.yaw, y: body.y }] : []), attached, separate };
}

function standardCasework(layout: FastPerception, bodies: Placed[], board: string, front: string, exterior: string | undefined,
  expected: ReturnType<typeof specifiedStorageInventory>, name: string, assumptions: Set<string>, backMaterial?: string) {
  if (bodies.length !== 1 || (exterior && exterior !== board) || layout.accessories.length || expected.rods || expected.mirrors || expected.wallMirrors ||
      expected.hooks || expected.flaps || layout.finishes?.grain === 'horizontal') return;
  const body = bodies[0], { view, visual } = body;
  if (visual.kind !== 'cabinet' || visual.frontCorners?.kind === 'front-to-side' || visual.pockets?.some(pocket=>pocket.shape==='inset') || view?.topBox || visual.dimensions?.topTierMm || (view?.shells?.length ?? 0) > 1 ||
      (view?.columns?.length ?? 0) > 1 || view?.columns?.some(column => column.shelfLevelsMm.length || column.rodLevelsMm?.length)) return;
  const [face] = visual.faces;
  if (visual.faces.some(item => item.kind !== face.kind || item.pull || item.kind === 'mirror' || item.kind === 'flap' || item.kind==='fixed' ||
      (item.kind === 'door' && item.repeat === 'y') || item.kind==='open'&&((item.count??1)>1||item.openingCell))) return;
  const leaves = expandFaces(body,material(board).thickness);
  const doors = face?.kind === 'door' ? leaves.length : 0;
  if (visual.faces.length > 1) {
    if (!doors || rowsOf(leaves).length !== 1 || doors > 12) return;
    const span = body.width / doors, margin = span * .16;
    const sorted = [...leaves].sort((a, b) => a.shape.left - b.shape.left);
    if (sorted.some(({ shape }, i) => !close(shape.left, i * span, margin) || !close(shape.right, (i + 1) * span, margin) ||
        shape.bottom > body.plinth + body.height * .08 || shape.top < body.height * .92)) return;
  }
  const drawers = face?.kind === 'drawer' ? face.count ?? 1 : 0;
  if (expected.drawers !== undefined && expected.drawers !== drawers) return;
  const finishes = new Set(visual.faces.map(item => resolveMaterial(item.finish, ['front', 'board'], front, assumptions)));
  if (finishes.size > 1) return;
  const chosen = [...finishes][0] ?? front;
  const facing = material(chosen).kind === 'front' ? chosen : !layout.finishes?.front && chosen === board ? 'front-sage' : undefined;
  if (!facing) return;
  const parallel = drawers > 1 && face?.repeat === 'x';
  const spec = webSpecSchema.parse({ version: 1, name, panels: [], assumptions: [...assumptions], modules: [{
    id: body.id, name: body.name, x: body.x, y: body.y, z: body.z, yaw: body.yaw,
    width: body.width, height: body.height, depth: body.depth, plinth: body.plinth,
    boardMaterial: board, frontMaterial: facing, shelves: expected.shelves ?? 0, doors, drawers, ...(backMaterial && { backMaterial }),
    ...(parallel && { drawerLayout: 'side-by-side', partitions: drawers - 1 }),
  }] });
  const summary = body.name + ' — ' + [body.width, body.height, body.depth].join(' × ') + ' мм' + (body.legs ? ' без ножек.' : '.');
  return { spec, text: [name, summary, ...assumptions].join('\n\n') };
}

function orientPulledDoors(spec: WebSpec, scene: Scene) {
  const modules = new Map(spec.modules.map(module => [module.id, module]));
  const panels = new Map(scene.panels.filter(part => part.role === 'front').map(part => [part.id, part]));
  const handles = new Map((scene.solids ?? []).filter(part => part.role === 'handle').map(part => [part.id, part]));
  let changed = false;
  for (const motion of spec.motions ?? []) for (const track of motion.tracks) {
    if (track.type !== 'hinge' || Math.abs(track.axis[1]) < .999) continue;
    const door = track.partIds.map(id => panels.get(id)).find(Boolean);
    const pull = track.partIds.map(id => handles.get(id)).find(Boolean);
    const module = door && modules.get(door.moduleId);
    if (!door || !pull || !module) continue;
    const side = rotateY([1, 0, 0], yawMatrix(module.yaw));
    const axis = Math.abs(side[0]) > .5 ? 0 : 2;
    const span = door.max[axis] - door.min[axis], center = middle(door.min[axis], door.max[axis]);
    const grip = middle(pull.min[axis], pull.max[axis]) - center;
    const hinge = track.pivot[axis] - center;
    if (Math.abs(grip) < span * .25 || grip * hinge <= 0) continue;
    track.pivot[axis] = round(center - hinge);
    track.angleDegrees = -track.angleDegrees;
    changed = true;
  }
  return changed;
}

export type CaseworkInput = {
  depthDatum?: CaseworkDepthDatum;
  closurePlacement?: 'measured-slots';
  casterRevision?: {moduleId:string;height:number;measured:MeasuredCasterFit};
  layout: FastPerception; views?: readonly FastCaseworkView[]; brief: string; requestText?: string; notes?: readonly SourceNote[]; name?: string;
};
type CaseworkResult = { spec: WebSpec; text: string; checks: FastCaseworkCheck[]; unresolved: string[] };
type CaseworkCheckOptions = { verifySeatClearance?: boolean; measuredHandlePreflight?: true };

export function compileFastCasework(input: CaseworkInput, options?: CaseworkCheckOptions): CaseworkResult {
  return solveCasework(input, options);
}

function solveCasework(input: CaseworkInput, options:CaseworkCheckOptions = {}, allowances?: ReadonlyMap<string, number>, overlayProfile=false): CaseworkResult {
  const notes = input.notes ?? [], assumptions = new Set<string>();
  const annotation = fastPerceptionSchema.parse(input.layout);
  const photo = annotation.sources.some(source => source.image === annotation.visualImage && source.role === 'appearance');
  if (photo && !input.views?.length) for (const block of annotation.blocks) resolvePhotographicVerticalRows(block);
  if (photo) for (const block of annotation.blocks) discardDisplacedProjectingPulls(block.faces);
  const measuredHandlePreflight = input.closurePlacement==='measured-slots' && options.measuredHandlePreflight===true;
  const layout = reconcilePhotoCaseworkLayout(annotation, input.brief, notes, input, measuredHandlePreflight);
  layout.accessories = reconcileInteriorBoards(layout,input.brief);
  for(const note of underSeatDrawerAssumptions(layout))assumptions.add(note);
  // A named wall element on the technical sheet must survive a visual annotation that omitted it.
  const clauses = notes.filter(note => note.role === 'specification').flatMap(note => note.requirements)
    .flatMap(line => line.split(/[.;\n]/u)).filter(line => !/без\s+|не\s+(?:треб|нуж|предусмотр)|убра(?:ть|н)|вместо\s+/iu.test(line));
  const signedParts=specifiedStorageInventory(input.brief,notes);
  const requiresRear=[['slats','реечная панель',clauses.some(line=>/реечная\s+(?:стеновая\s+)?панель/iu.test(line))],
    ['shelf','настенная полка',clauses.some(line=>/(?:настенная\s+полка|реечная\s+панель\s+и\s+полка)\s*[:—–-]?\s*\d/iu.test(line))]] as const;
  const missingRear=requiresRear.filter(([kind,,required])=>required&&!layout.accessories.some(part=>part.kind===kind)).map(([,word])=>word);
  if(missingRear.length){
    const companions=[...(signedParts.hooks&&!layout.accessories.some(part=>part.kind==='hooks')?['ряд крючков']:[]),
      ...(signedParts.wallMirrors&&!layout.accessories.some(part=>part.kind==='mirror')?['настенное зеркало']:[])];
    fail('По карточке требуется '+[...missingRear,...companions].join(', ')+'. Уточни видимые области этих деталей на референсе.');
  }
  const order = storageOrder(input.brief, notes);
  const profile = layout.blocks.length === 1 ? layout.blocks[0].profiledFront?.features : undefined;
  const specialStocks = lockFacadeStock(layout, order.frontMaterial, input.brief, notes, order.facadeAlternatives);
  const printed = [input.brief, ...clauses];
  if(profile && scheduledWallHangers(printed.join('\n'))){
    const block=layout.blocks[0];
    if(!block.mounting||block.mounting.support==='unknown')block.mounting={support:'wall',evidence:'brief',basis:'В ведомости указаны настенные навесы.'};
  }
  const writtenHardware=photoCaseworkHardware(printed);
  const photoHardware=layout.confirmedCounts?.drawers===0?{...writtenHardware,drawers:undefined}:writtenHardware;
  const photoStock = photoMaterialSchedule(printed);
  if(photo && !input.name)for(const block of layout.blocks)block.name=describedCaseworkName(block.name,photoHardware);
  const requestedRecess = recessMeasurements(input.brief);
  const latestRecess = input.requestText ? recessMeasurements(input.requestText) : undefined;
  const recessSizes = { ...recessMeasurements(clauses.join('\n')).sizes, ...requestedRecess.sizes, ...latestRecess?.sizes };
  for (const block of layout.blocks) for (const face of block.faces) {
    if (face.pull?.kind === 'recessed' && !face.pull.bbox && !photoHardware.recessed && face.pull.milling !== 'edge-open' &&
        !(face.pull.milling === 'face-groove' && face.pull.evidence === 'brief')) delete face.pull;
  }
  const handleFree = prohibitsProtrudingPulls(input.requestText ?? input.brief);
  if(photoHardware.recessed && photoHardware.push && !readConstructionInstructions(input.brief).pulls.some(item=>item.target==='drawers')){
    for(const block of layout.blocks){
      if(!block.faces.some(face=>face.kind==='door'&&face.pull?.kind==='recessed'))continue;
      for(const face of block.faces)if(face.kind==='drawer' && (!face.pull ||
        face.pull.kind==='recessed'&&!face.pull.bbox&&!face.pull.openEdge&&face.pull.evidence!=='brief')){
        face.pull={kind:'push'};
      }
    }
  }
  if (handleFree || photoHardware.recessed && photoHardware.push) {
    for (const block of layout.blocks) for (const face of block.faces) {
      if (!face.pull || face.pull.kind === 'push' || face.pull.kind === 'recessed') continue;
      if (photoHardware.recessed && face.pull.bbox && (face.pull.kind === 'edge' || face.pull.kind === 'bar')) face.pull.kind = 'recessed';
      else delete face.pull;
    }
    order.edgeMirrorPull = false;
  }
  const absolute = verifiedReferenceCounts(input.brief);
  const inventory = specifiedStorageInventory(input.brief, notes);
  const drawerCount = photoHardware.drawers?.count;
  if (layout.confirmedCounts?.drawers===undefined && drawerCount !== undefined &&
      [inventory.drawers, absolute.drawers].some(total => total !== undefined && total !== drawerCount))
    fail('Количество выдвижных ящиков и комплектов направляющих в задании различается.');
  const observedHooks = layout.accessories.filter(item => item.kind === 'hooks');
  const hookCount = observedHooks.length && observedHooks.every(item => item.count !== undefined) ? sum(observedHooks.map(item => item.count!)) : undefined;
  const expected = { ...layout.inventory, ...inventory,
    ...(hookCount !== undefined && inventory.hooks === undefined && { hooks: hookCount }),
    ...(drawerCount !== undefined && { drawers: drawerCount }), ...(absolute.drawers !== undefined && { drawers: absolute.drawers }),
    ...(absolute.doors !== undefined && { doors: absolute.doors }), ...layout.confirmedCounts };
  const enamelBody = profile && [input.brief,...clauses].flatMap(text=>text.split(/[.;!?\n]/u))
    .some(line => /корпус|каркас/iu.test(line) && /мдф|\bmdf\b/iu.test(line) && /эмал|enamel|RAL/iu.test(line));
  const board = order.boardMaterial ? previewStock(order.boardMaterial, assumptions) : enamelBody ? 'board-enamel-ivory' :
    resolveMaterial(layout.finishes?.body, ['board'], layout.blocks.some(block=>block.drawerBank)&&/бел\p{L}*\s+тумб|\bwhite\b/iu.test(input.brief)?'board-white':ordinaryBoard, assumptions);
  const veneer = 'front-oak-veneer-19', enamel = 'front-enamel-ivory';
  const authoredFront = photoStock.enamelFronts !== photoStock.veneeredFronts ? photoStock.enamelFronts ? enamel : veneer : undefined;
  const front = order.frontMaterial ? previewStock(order.frontMaterial, assumptions) :
    authoredFront ?? resolveMaterial(layout.finishes?.front, ['front', 'board'], board, assumptions);
  if (photoStock.matchingDecor && photoStock.veneeredFronts)
    assumptions.add('Отделка фасадов — натуральный дубовый шпон. Тонировку под «' + photoStock.matchingDecor + '» следует сверить на образце.');
  if (photoStock.carcassBrands.length && !order.boardMaterial)
    assumptions.add('Корпус — ЛДСП, ' + photoStock.carcassBrands.join(' или ') + ' по ТЗ. Артикул и фактическую толщину материала следует подтвердить.');
  if (photoStock.enamelFronts)
    assumptions.add(photoStock.ral ? 'Для эмали указан RAL ' + photoStock.ral + '. Оттенок 3D-просмотра эскизный.' : 'Фасады под эмаль. Оттенок показан по референсу, номер RAL следует подтвердить.');
  if (photoHardware.drawers?.name)
    assumptions.add('Направляющие ' + photoHardware.drawers.name + ' по ТЗ. Исполнение, длину и присадку следует выбрать по монтажной карте.');
  if (photoHardware.hinges) assumptions.add('Петли ' + photoHardware.hinges + ' по ТЗ. Артикул, число и присадка по монтажной карте.');
  if (authoredFront && !order.frontMaterial) for (const block of layout.blocks) {
    const openings = block.faces.filter(face => face.kind === 'open');
    for (const face of block.faces) {
      if (face.kind === 'open' || face.kind === 'mirror' || face.kind==='fixed') continue;
      const byNiche = face.kind === 'drawer' && photoStock.veneeredOpen && openings.some(opening =>
        overlap(face.bbox[0], face.bbox[2], opening.bbox[0], opening.bbox[2]) >= width(face.bbox) * .75 && face.bbox[1] >= opening.bbox[1]);
      face.finish = byNiche ? veneer : front;
      if (byNiche) specialStocks.add(veneer);
    }
  }
  const hardware = layout.finishes?.hardware;
  const metal = resolveMaterial(hardware && !prohibitsProtrudingPulls(hardware) && !(handleFree && !layout.accessories.some(item => item.kind === 'hooks')) &&
    normalize(hardware) !== normalize(order.brand ?? '') && !/^(?:blum|hettich|hafele|grass|camar)$/iu.test(hardware)
    ? hardware : undefined, ['metal'], 'metal-aluminum-graphite', assumptions);
  const verifiedExterior = order.exteriorMatchesFront ? order.frontMaterial : undefined;
  const perceivedExterior = layout.finishes?.visibleEnds;
  const thickness = material(board).thickness;
  const backOnly = order.backMaterial && perceivedExterior &&
    (perceivedExterior === order.backMaterial || printedSheetStock(perceivedExterior, ['back']) === order.backMaterial);
  // A confirmed carcass stock includes its exterior unless the brief assigns a separate finish.
  const inferredExterior = !order.boardMaterial && perceivedExterior && !backOnly ?
    resolveMaterial(perceivedExterior, ['front', 'board'], board, assumptions) : undefined;
  const exteriorMaterial = verifiedExterior ?? (inferredExterior && material(inferredExterior).thickness === thickness ? inferredExterior : undefined);
  const numeric = layout.blocks.length === 1 ? dimensionsDeclared(requestedRecess.envelopeText, latestRecess?.envelopeText) : {};
  const bodies = placement(layout, input.views ?? [], input.brief, notes, assumptions, numeric, input.requestText, input.depthDatum);
  for (const body of bodies) {
    if (body.signedPlinth) {
      // The signed case already generates this strip. Its visual trace cannot create another bay.
      body.visual = { ...body.visual, faces: body.visual.faces.filter(face => !repeatsKnownPlinth(face, body, thickness)) };
    }
    const allowance = allowances?.get(body.id);
    if (allowance !== undefined) {
      body.depth = round(body.depth - allowance);
      if (body.depth < 60) fail(body.name + ' — в общую глубину ' + body.requestedDepth + ' мм не помещаются корпус и выступающая фурнитура ' + allowance + ' мм.');
    }
  }
  const name = (input.name ?? (bodies.length === 1 ? bodies[0].name : 'Мебельная композиция')).slice(0, 140);
  const unresolved = [...new Set(bodies.flatMap(body => (body.view?.unresolved ?? []).map(issue => body.name + ' — ' + issue)))];
  function finalize(spec: WebSpec, scene: Scene, text: string, targets: CheckGroup[], shelfChecks?: readonly WallShelfCheck[],
    attachments?: ReadonlyMap<string, string[]>, separate?: ReadonlySet<string>): CaseworkResult {
    const casterMeasurements=targets.length===1&&targets[0].blockIds.length===1 ?
      requestedCasterFit(input.requestText??'')??requestedCasterFit(input.brief) : undefined;
    const supports = targets.flatMap((target, i) => {
      const legs = bodies[i].legs;
      return legs ? target.blockIds.map(id => ({ id, height: legs.height, casters:legs.casters,
        placement:bodies[i].visual.drawerBank?.casterPlacement,measured:casterMeasurements??
          (input.casterRevision?.moduleId===id&&close(input.casterRevision.height,legs.height,.1)?input.casterRevision.measured:undefined) })) : [];
    });
    if (supports.length) {
      spec = addPhotoLegs(spec, scene, supports.filter(owner=>!owner.casters));
      spec = addPhotoCasters(spec,scene,supports.filter(owner=>owner.casters).map(owner=>({moduleId:owner.id,height:owner.height,
        placement:owner.placement,measured:owner.measured})));
      scene = compileScene(spec);
    }
    if(overlayProfile){
      const [body]=bodies,[owner]=targets,details=body.visual.profiledFront!;
      ({spec,scene}=applyCaseworkFacadeProfile({spec,scene,body,ownerIds:owner.blockIds,bodyBox:body.visual.bbox,
        details,authored:printed.join('\n'),wall:body.mounting?.support==='wall',assumptions}));
    }
    const stock: FastStockProof = { front: order.frontMaterial, board: order.boardMaterial, back: order.backMaterial,
      exterior: verifiedExterior, exteriorUnspecified: exteriorMaterial !== undefined && exteriorMaterial !== board && !verifiedExterior,
      specialFronts: new Map(spec.panels.filter(part => (part.role === 'front' || part.role === 'drawer-front') &&
        (part.materialId === silverMirror || specialStocks.has(part.materialId))).map(part => [part.id + '/panel', part.materialId])),
      specialModules: new Map(spec.modules.filter(module => !!(module.doors || module.drawers) && specialStocks.has(module.frontMaterial))
        .map(module => [module.id, module.frontMaterial])),
    };
    const closedScene=spec.motions?.some(motion=>motion.base!==0) ?
      compileScene({...spec,motions:spec.motions.map(motion=>({...motion,base:0}))}) : scene;
    const checks = verifyCompiledFastCasework(closedScene, spec, targets, expected, shelfChecks, stock);
    const padding = new Map<string, number>(), reports: string[] = [];
    const oneProduct = bodies.length === 1;
    const wholeScene = oneProduct && !separate?.size;
    for (const [i, target] of targets.entries()) {
      const body = bodies[i];
      if (body.mounting) {
        const owned = new Set(target.blockIds);
        const shell = scene.panels.filter(part=>owned.has(part.moduleId) && ['side-l','side-r','top','bottom','back','plinth'].includes(part.role));
        const low = Math.min(...shell.map(part=>part.min[1])), high = Math.max(...shell.map(part=>part.max[1]));
        const hasLegs = scene.solids?.some(part=>owned.has(part.moduleId) && part.role==='leg');
        const addedWallHardware = body.mounting.support==='unknown' && spec.modules.some(module=>owned.has(module.id)&&module.hanging);
        if (shell.some(part=>part.role==='plinth') || hasLegs || addedWallHardware || !close(low, body.y, .1) || !close(high-low,body.height,.1))
          fail(target.name + ' — отметка низа, высота или опора корпуса расходятся с геометрией.');
        if (body.mounting.source==='user') checks.push({ scope:target.name,label:'Низ корпуса от пола',expected:body.y,actual:round(low),unit:'mm',source:'size' });
      }
      const extras = attachments?.get(target.id) ?? [];
      const closed = closedCaseworkBounds(closedScene, spec, target, extras, wholeScene);
      const actual = closed.max.map((end, axis) => end - closed.min[axis]);
      const widthScope=/(?<!\p{L})(?:размер|габарит|ширин)\p{L}*\s+(?:(?:самого|закрытого)\s+)?(?:корпуса|каркаса)(?!\p{L})/iu;
      const fullWidthScope=/ширин\p{L}*\s+(?:всего\s+)?издели|(?:общ|полн|наружн)\p{L}*\s+ширин\p{L}*\s+(?:с|вместе)\s+(?:колес|ролик)|включая\s+(?:колес|ролик)/iu;
      const current=input.requestText??'';
      const namedSize=widthScope.test(current)||fullWidthScope.test(current)?current:input.brief;
      const closedCasterWidth=body.legs?.casters&&widthScope.test(namedSize)&&!fullWidthScope.test(namedSize);
      const panelBounds = profile || closedCasterWidth ? closedCaseworkBounds({ ...closedScene, solids: [] }, spec, target, [], false) : closed;
      if (profile && target.requestedDepth !== undefined && !target.depthIncludesFittings) {
        const panelDepth = round(panelBounds.max[2] - panelBounds.min[2]);
        if (!close(panelDepth, target.requestedDepth, .1)) fail(target.name + ' — глубина панелей с фасадами не совпала с заданием.');
        checks.push({ scope: target.name, label: 'Глубина с фасадом без выступающей фурнитуры', expected: target.requestedDepth,
          actual: panelDepth, unit: 'mm', source: 'size' });
      }
      if (body.legs) {
        const {height,source} = body.legs;
        if(body.legs.casters){
          const owners=new Set(target.blockIds);
          const rollers=scene.solids?.filter(part=>owners.has(part.moduleId)&&/^Колесо \d+$/u.test(part.name))??[];
          const expected=owners.size*4;
          if(new Set(rollers.map(part=>part.groupId)).size!==expected||rollers.some(part=>!close(part.min[1],body.y-height,.1)))
            fail(target.name+' — роликовые опоры не замкнули опорный контур на полу.');
          checks.push({scope:target.name,label:'Роликовые опоры',expected,actual:new Set(rollers.map(part=>part.groupId)).size,unit:'count',source:'specification'});
        }else for (const id of target.blockIds) checkPhotoLegs(scene,id,height,body.y-height);
        if (!close(actual[1],body.height+height,.1)) fail(target.name+' — полная высота корпуса с ножками расходится с геометрией.');
        reports.push(target.name + ' — высота с ножками ' + round(actual[1]) + ' мм.');
        if (source==='user') checks.push({scope:target.name,label:'Высота ножек',expected:height,actual:height,unit:'mm',source:'size'});
      }
      if(body.visual.drawerBank){
        const declared=body.visual.faces.filter(face=>face.pull?.throughNotch).length;
        const owners=new Set(target.blockIds), panels=scene.panels.filter(part=>owners.has(part.moduleId)&&part.role==='drawer-front');
        const open=panels.filter(part=>part.contours?.[0]?.some(segment=>segment.type==='arc')).length;
        if(panels.length!==body.visual.faces.length||open!==declared)
          fail(target.name+' — выдвижные фасады и сквозные выемки не совпали с разметкой рядов.');
      }
      const needsOverall = target.requestedDepth !== undefined && target.depthIncludesFittings;
      const checkWholeSection=oneProduct||target.signedSectionEnvelope&&!target.signedBodyEnvelope;
      const dimensions = checkWholeSection ? [target.width, target.height + (body.legs?.height ?? 0),
        needsOverall ? target.requestedDepth : undefined] :
        [undefined, undefined, needsOverall ? target.requestedDepth : undefined];
      if (oneProduct && panelBounds.max[2] > target.depth + .1)
        fail(target.name + ' — привязанная деталь выходит за заднюю плоскость корпуса. Проверьте опору и принадлежность настенных элементов.');
      for (const [axis, size] of dimensions.entries()) {
        if (size === undefined) continue;
        const bodyWidth=axis===0&&closedCasterWidth, observed=bodyWidth?panelBounds.max[0]-panelBounds.min[0]:actual[axis];
        const label = bodyWidth?'Ширина корпуса':['Полная ширина', 'Полная высота', 'Полная глубина'][axis];
        if (!close(size, observed, .1)) {
          if (axis === 2 && !allowances && observed > size) padding.set(target.id, round(observed - size));
          else {
            const outlier=axis<2&&!bodyWidth?caseworkEnvelopeOutlier(closedScene,spec,target,extras,wholeScene,axis as 0|1,
              axis===1?-(body.legs?.height??0):0,axis===1?target.height:target.width):undefined;
            fail(target.name + ' — ' + label.toLowerCase() + ' по заданию ' + size + ' мм, в сборке ' + round(observed) + ' мм.'+
              (outlier?' За границу выходит «'+outlier+'». Уточните её опору или требуемый вынос.':''));
          }
        } else checks.push({ scope: target.name, label, expected: size, actual: round(observed), unit: 'mm',
          source: [target.view?.widthMm,target.view?.heightMm,target.view?.depthMm][axis] === size ? 'drawing' : 'size' });
        if(bodyWidth&&!close(size,actual[0],.1))reports.push(target.name+' — ширина корпуса '+round(size)+
          ' мм. Полная ширина с повёрнутыми роликами '+round(actual[0])+' мм.');
      }
      if(!oneProduct&&target.signedSectionEnvelope&&target.signedBodyEnvelope){
        if(!close(target.width,actual[0],.1))reports.push(target.name+' — ширина корпуса '+round(target.width)+
          ' мм. Ширина с выступающими деталями '+round(actual[0])+' мм.');
        const elevation=target.height+(body.legs?.height??0);
        if(!close(elevation,actual[1],.1))reports.push(target.name+' — высота корпуса '+round(elevation)+
          ' мм. Высота с выступающими деталями '+round(actual[1])+' мм.');
      }
      if (target.signedDepth && !close(target.depth, actual[2], .1)) {
        reports.push(target.name + ' — глубина корпуса ' + round(target.depth) + ' мм. Полная глубина с фурнитурой ' + round(actual[2]) + ' мм.');
      }
    }
    if (padding.size) return solveCasework(input, options, padding, overlayProfile);
    reports.push(...verifyCaseworkConstruction(layout,input.brief,spec,scene,bodies[0]?.mounting?.support==='wall'));
    return { spec, text: [text, ...reports].join('\n'), checks, unresolved };
  }
  const shelfGrid = bodies.length === 1 ? bodies[0].visual.shelfGrid : undefined;
  if (shelfGrid) {
    if(shelfGrid.back && shelfGrid.backObserved===false)assumptions.add('Задняя стенка принята для эскиза. На снимке её закрывают предметы.');
    const body=bodies[0], rackBoard = order.boardMaterial ? board : shelfGrid.tone === 'dark' ? 'board-graphite' :
      shelfGrid.tone==='light-wood'?'board-wood-light-preview-16':shelfGrid.tone==='white'?'board-white':board;
    const envelope = webSpecSchema.parse({version:1,name,panels:[],assumptions:[...assumptions],modules:[{
      id:body.id,name:body.name,x:body.x,y:body.y,z:body.z,yaw:body.yaw,width:body.width,height:body.height,depth:body.depth,
      shelves:0,doors:0,drawers:0,plinth:body.signedPlinth?body.plinth:Math.round(shelfGrid.baseFraction*body.height),
      shelfGrid,boardMaterial:rackBoard,back:shelfGrid.back,...(order.backMaterial && {backMaterial:order.backMaterial}),
    }]});
    return finalize(envelope,compileScene(envelope),body.name,[{...body,blockIds:[body.id]}]);
  }
  if (profile && !overlayProfile) {
    const [body] = bodies;
    const moving=profile.kind==='drawers'?'drawer':'door';
    const heterogeneous=layout.accessories.length||body.legs||body.plinth||body.visual.pockets?.length||
      body.visual.faces.some(face=>face.kind!==moving)||body.visual.profiledFront?.targetFaces&&
      sum(body.visual.faces.filter(face=>face.kind===moving).map(face=>face.count??1))!==profile.count;
    if(heterogeneous)return solveCasework(input,options,allowances,true);
    const specified = profile.kind === 'drawers' ? absolute.drawers ?? inventory.drawers ?? profiledRunnerCount(printed.join('\n')) : absolute.doors;
    if (specified !== undefined && specified !== profile.count)
      fail(body.name + ' — число движущихся фасадов по ТЗ и снимку различается.');
    const corner=body.visual.frontCorners;
    const returns=corner?.kind==='front-to-side' ? fittedReturn(body,{width:body.width},
      {kind:profile.kind==='drawers'?'drawers':'doors',materialId:front},corner,assumptions,layout.visualImage,front) : undefined;
    const spec = buildProfiledCabinet(body, profile, { board, front, back: order.backMaterial }, printed.join('\n'),
      body.mounting?.support === 'wall', inventory.shelves ?? 0, assumptions, returns);
    return finalize(spec, compileScene(spec), [...assumptions].join('\n'), [{ ...body, blockIds: [body.id] }]);
  }
  const drawerStock=overlayProfile?profiledDrawerStock(printed.join('\n')):undefined;
  const standard = !drawerStock && !order.brand && !order.pushDrawer && !order.pushFlap && !photoHardware.drawers && !photoHardware.hinges && !photoHardware.push ?
    standardCasework(layout, bodies, board, front, exteriorMaterial, expected, name, assumptions, order.backMaterial) : undefined;
  if (standard) {
    return finalize(standard.spec, compileScene(standard.spec), standard.text, [{ ...bodies[0], blockIds: [bodies[0].id] }]);
  }
  const cavities: Cavity[] = [], tierSeams = new Map<string, number>();
  const niches: PhotoNiche[] = [];
  const drawerFrontFit = layout.blocks.length===1 ? requestedDrawerFrontFit(input.requestText??'') ?? requestedDrawerFrontFit(input.brief) ??
    requestedDrawerFrontFit(notes.filter(note=>note.role==='specification'&&note.transcribed&&!note.needsOriginal).flatMap(note=>note.requirements).join('\n')) : undefined;
  const pullInstructions=printed.join('\n');
  const uniformDoorPulls:DoorPullPattern=(kind,count)=>specifiesUniformDoorPulls(pullInstructions,kind,count);
  const finishing = { front, metal, edgeMirrorPull: order.edgeMirrorPull, pushDrawer: order.pushDrawer, pushFlap: order.pushFlap, drawerFrontFit,
    assumptions, photo, sharedInterior:requestsSharedInterior(input.brief), visualImage: layout.visualImage, niches, recessSizes,
    uniformDoorPulls,
    preserveUpper:specifiedUpperTreatment(printed.join('\n')),
    shelves:layout.accessories.filter(a=>a.kind==='shelf'),structuralShelves:new Set<string>() };
  const groups = bodies.map(body => makeBlocks(body, thickness, finishing, cavities, expected, tierSeams));
  settleTopTier(groups, bodies, inventory, [input.brief, ...clauses].join('\n'), assumptions, tierSeams);
  if (input.closurePlacement !== 'measured-slots') countClosings(groups, expected, cavities, assumptions, order.pushDrawer && order.pushFlap);
  const observedSeams=separateFrontSeams(groups.flat());
  if(drawerStock)for(const block of groups.flat()){
    const zones=block.bays.flatMap(bay=>bay.zones).concat(block.topTier??[]);
    for(const section of zones)if(section.front?.kind==='drawers'){
      section.front.boxMaterialId??=drawerStock;
      section.front.bottomMaterialId??=drawerStock;
    }
  }
  const structuralShelves=groups.flat().flatMap(block=>block.bays.flatMap(bay=>bay.zones))
    .filter(section=>section.upperDivider).length;
  completeFittings(cavities,{...expected,shelves:expected.shelves===undefined?undefined:Math.max(0,expected.shelves-structuralShelves)},assumptions);
  const accessoryLayout={...layout,accessories:layout.accessories.filter(a=>!finishing.structuralShelves.has(a.id))};
  const wallMaterial = layout.finishes?.wall ? resolveMaterial(layout.finishes.wall, ['board', 'front'], board, assumptions) : undefined;
  const seatingBrief=[input.brief,input.requestText].filter(Boolean).join('\n');
  const minimumSeatDepth=options.verifySeatClearance ? new Map(accessoryLayout.blocks.flatMap(block=>{
    const required=seatedCaseworkRequirement(accessoryLayout,block,seatingBrief,notes);
    return required?[[required.seatId,required.useful] as const]:[];
  })) : undefined;
  const niche = furnishPhotoNiches(accessoryLayout, niches, { veneer: photoStock.veneeredOpen ? veneer : undefined, board,
    wallMaterial, minimumSeatDepth,
    back: order.backMaterial ?? 'back-hdf', metal: photoStock.veneeredOpen ? 'metal-bronze-satin' : metal, lightKelvin: photoHardware.lightKelvin, assumptions,
    writtenShelfRequirements: notes.filter(note=>note.role==='specification'&&note.transcribed&&!note.needsOriginal).flatMap(note=>note.requirements),
    brief: seatingBrief });
  if (photoHardware.lightKelvin !== undefined && !niche.lights) unresolved.push('Монтажное место подсветки по исходному виду не определено.');
  const seatCaps = new Map<string, number>();
  const rest = accessoryLayout.accessories.flatMap(item => {
    if (niche.consumed.has(item.id)) return [];
    if (item.kind === 'seat' && !item.thicknessMm && !item.depthMm && !item.widthMm &&
      (!item.projection || item.projection === 'flush') && !/мягк|обивк|подушк|ткан|кожзам|upholster|cushion/iu.test(
        [item.finish,item.basis,input.brief,...notes.flatMap(note=>note.requirements)].join(' '))) {
      const ownerIndex=bodies.findIndex(body=>body.visual.id===item.parentId), owner=bodies[ownerIndex];
      if(owner?.view?.shells) {
        const surface=asShape(item.bbox,owner);
        const caps=owner.view.shells.map((shell,i)=>({shell,module:groups[ownerIndex][i]})).filter(({shell,module})=>
          module && shell.topMm<owner.height*.65 && surface.top-surface.bottom<owner.height*.085 &&
          Math.abs(surface.bottom-shell.topMm)<owner.height*.07 &&
          overlap(shell.leftMm,shell.rightMm,surface.left,surface.right)>.78*Math.max(shell.widthMm,surface.right-surface.left));
        if(caps.length===1) {
          seatCaps.set(caps[0].module.id,owner.y+caps[0].shell.topMm);
          return [];
        }
      }
    }
    if (item.kind === 'light' || item.kind === 'seat') {
      unresolved.push(item.kind === 'seat' ? 'По фото не удалось определить опору сиденья.' : 'По фото не удалось определить место крепления светильника.');
      return [];
    }
    return [{ ...item, parentId: niche.consumed.get(item.parentId) ?? item.parentId }];
  });
  const { wallPanels, loose, shelfChecks, cuts, attached, separate } = makeWallParts({ ...layout, accessories: rest }, bodies, front, metal, expected.hooks, input.brief, notes, assumptions);
  const sharedPlinths = groups.flatMap((blocks, index) => {
    const first = blocks[0];
    if (blocks.length < 2 || !first.plinth || first.yaw !== 0 || blocks.some((b, i) => !close(b.depth, first.depth) ||
        (i > 0 && !close(b.x!, blocks[i - 1].x! + blocks[i - 1].width)))) return [];
    return [{ id: bodies[index].id + '-plinth', name: 'Общий цоколь · ' + first.name.slice(0, 120), blockIds: blocks.map(b => b.id) }];
  });
  const params: Composition = { name, finishes: { boardMaterial: board, frontMaterial: front, exteriorMaterial, plinthMaterial: verifiedExterior,
    edgeMaterial: finishEdge(board) },
    blocks: groups.flat(), wallPanels: [...wallPanels, ...niche.wallPanels], sharedPlinths, assumptions: [...assumptions] };
  // The fast path has already applied the common stock to each planned facade and certified its local exceptions.
  const compose=()=>buildStorageComposition(applyStorageOrder(params,{...order,frontMaterial:undefined,pushDrawer:false,pushFlap:false,
    edgeMirrorPull:order.edgeMirrorPull && !measuredHandlePreflight}));
  let result;
  try { result=compose(); }
  catch(error){
    if(!observedSeams.length||!(error instanceof Error)||!('frontSeamMotionConflict' in error))throw error;
    for(const zone of observedSeams)delete zone.upperFrontSeam;
    unresolved.push('Для наружного стыка по фото нужна сверка открывания. В эскизе сохранена граница по чертежу.');
    result=compose();
  }
  const panels = cutFastWallPanels(result.spec.panels, cuts).flatMap(panel => niche.panelReplacements.get(panel.id) ?? [panel])
    .map(panel=>niche.roundSockets.has(panel.id)?cutRoundNicheSockets(panel,niche.roundSockets.get(panel.id)!):panel);
  let spec = recordStorageHardware({ ...result.spec, panels: [...panels, ...loose],
    solids: [...(result.spec.solids ?? []), ...niche.solids],
    groups: result.spec.groups?.map(group => niche.groupOwners.has(group.id) ? { ...group, moduleId: niche.groupOwners.get(group.id) } : group) }, order);
  const mechanisms = new Map<string, 'drawer-slide' | 'flap-horizontal'>();
  for (const motion of spec.motions ?? []) {
    if (motion.kind === 'drawer') mechanisms.set(motion.id, 'drawer-slide');
    else if (motion.tracks.some(track => track.type === 'hinge' && Math.abs(track.axis[1]) < .001))
      mechanisms.set(motion.id, 'flap-horizontal');
  }
  if (spec.groups && mechanisms.size) spec.groups = spec.groups.map(group => {
    const motion = mechanisms.get(group.id);
    if (!motion) return group;
    return { ...group, properties: { ...group.properties, PERO_MECHANISM_TYPE: motion } };
  });
  const publishedGrain = layout.finishes?.grain;
  const revisions = spec.panels.flatMap(part => {
    const facade = part.role === 'front' || part.role === 'drawer-front' ||
      part.role === 'fixed-fascia' && /-fixed-band-\d+$/u.test(part.id);
    const across = publishedGrain === 'horizontal' && part.role === 'front' ||
      photo && facade && part.plane === 'xy' && part.materialId === 'board-wood-light-preview-16' &&
        publishedGrain !== 'vertical' && part.uSize > part.vSize * 1.6;
    const texture = across && part.plane !== 'xz' ? material(part.materialId).texture : undefined;
    return texture ? [{
      action: 'setAppearance' as const, target: { kind: 'part' as const, id: part.id + '/panel' }, texture: { ...texture, rotationDeg: 90 },
    }] : [];
  });
  if (revisions.length) spec.objectEdits = [...(spec.objectEdits ?? []), ...revisions];
  const recessedCount = spec.panels.filter(panel => panel.milling?.some(operation => operation.id === 'finger-pull')).length;
  if (photoHardware.recessed && !recessedCount) unresolved.push('Положение фрезерованных захватов по исходному виду не определено.');
  const pushParts = new Set<string>();
  if (photoHardware.push) for (const panel of spec.panels) {
    if (panel.role !== 'drawer-front' || panel.milling?.length) continue;
    if (photoHardware.drawers?.count === 1 || order.pushDrawer) pushParts.add(panel.id + '/panel');
  }
  spec = applyPhotoCaseworkHardware(spec, photoHardware, pushParts);
  verifySharedSides(spec.modules);
  const scene = compileScene(spec);
  const established = orientPulledDoors(spec, scene) ? compileScene(spec) : scene;
  for(const [moduleId,elevation] of seatCaps) {
    const top=established.panels.find(panel=>panel.moduleId===moduleId && panel.role==='top');
    if(!top || !close(top.max[1],elevation,.1)) fail('Высота опорной плоскости сиденья расходится с размерным чертежом.');
  }
  verifyPocketSections(established,niche.sections);
  return finalize(spec, established, result.text, bodies.map((body, i) => ({ ...body, blockIds: groups[i].map(b => b.id) })), shelfChecks, attached, separate);
}
