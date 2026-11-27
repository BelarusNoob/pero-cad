import { applyConstructionInstructions, readConstructionInstructions } from './construction-evidence.js';
import { answerHookPlane, askHookPlane, checkHookPlane, hookPlaneReport, hookPoseConstraint, liningAtMount } from './casework-hook-plane.js';
import { readCaseworkMountDatum } from './casework-mount-datum.js';
import { requestsCasterPhotoEdit } from './caster-photo-edit.js';
import { readCaseworkFeedback, readCaseworkTopologyFeedback } from './casework-feedback.js';
import { applyScopedCaseworkTopology, type CaseworkEditTargets } from './casework-topology-edit.js';
import { describeExistingCasework, mergeCaseworkEdit, summarizeCaseworkEdit } from './casework-edit-scope.js';
import { CaseworkRevisionConflict, caseworkParameterExtent, mergeCaseworkParameterRevision, pocketOpening, summarizeCaseworkParameters,
  type ParameterRevisionScope } from './casework-parameter-revision.js';
import { caseworkTopologyRaster, type FixedDoorPair, type TopologyRaster } from './fast-appearance-topology.js';
import { refineCaseworkCornerProfile } from './fast-appearance-corners.js';
import { explicitEnvelope } from './dimensions.js';
import { isProviderError } from './model-limit.js';
import { requestedProductDimensions } from './reference-measurements.js';
import { asksForInformation } from './reference-context.js';
import { compileFastCasework, nominalDepth, type CaseworkInput } from './fast-casework.js';
import { authoredPocketBounds, requestsDistinctPocketOpenings } from './fast-casework-niche-opening.js';
import { refineConstructionDetails, refineFacadeLayout } from './fast-appearance.js';
import { recoverMissingSeatedEdit } from './photo-casework-accessories.js';
import { hasSpecifiedHookCount } from './fast-appearance-hooks.js';
import type { SourceNote } from './reference-context.js';
import type { FastPerception } from './fast-perception.js';
import type { WebTurnInput, WebTurnResult } from './planner.js';
import { compileScene } from './scene.js';
import { modelError, type Module, type Scene, type Vec3, type WebSpec } from './spec.js';
import { samePublishedShape } from './edit-scope.js';
import { isSeatClearanceConflict } from './seated-casework-depth.js';

type Block = FastPerception['blocks'][number];
type Face = Block['faces'][number];
type Box = Face['bbox'];
type Addon = FastPerception['accessories'][number];
type EditScope = { pulls: boolean; mounting: boolean; corners: boolean; pocket: boolean; hooks: boolean };

function scope(text: string): EditScope {
  const exact = readConstructionInstructions(text);
  const feedback = readCaseworkFeedback(text);
  const pulls = !feedback.keepHandles && (exact.pulls.length > 0 || feedback.mentionsHandles || feedback.functionalGrip);
  const mounting = !!exact.mounting || /подвес|навесн|цокол|ножк|wall.mount/iu.test(text);
  const corners = !feedback.keepCorners && (
    !!exact.frontCorners || feedback.matchCorners || /радиусн\p{L}*\s+переход|скругл\p{L}*[\s\S]{0,35}боков|front.to.side/iu.test(text));
  const pocket = !!exact.pocket || /ниш[а-я]*|карман|втор\p{L}*\s+стенк|двойн\p{L}*\s+стенк|pocket/iu.test(text);
  const hooks = /крюч|hooks?/iu.test(text);
  return { pulls, mounting, corners, pocket, hooks };
}

/** Gates the reference-backed edit. Ordinary CAD edits and questions keep their usual entry points. */
export function requestsCaseworkConstruction(text: string) {
  const topology = readCaseworkTopologyFeedback(text);
  const scheduled=!!(topology.fronts.length||topology.fixtures.length||topology.shoe);
  if (
    !text.trim() ||
    asksForInformation(text) ||
    (/[?？]\s*$/u.test(text) && !/(?:исправ|сдела|передела|поменя|увелич|уменьш|добав|замени|поправ|измени)/iu.test(text)) ||
    /^(?:покажи список|открой|закрой)(?!\p{L})/iu.test(text.trim()) ||
    (/^(?:каки[ем]|кака[яю]|како[ей]|как|где|сколько)(?!\p{L})/iu.test(text.trim()) &&
      !/(?:исправь|переделай|сделай|измени|замени|построй|добавь|убери)/iu.test(text)) ||
    /(?:нов(?:ый|ую|ое)|друг(?:ой|ую|ое))\s+(?:шкаф|комод|тумб|издели)/iu.test(text) ||
    !scheduled && /перекрас|замени\s+материал/iu.test(text)
  )
    return false;
  if (numericFeature(text)) return true;
  if (scheduled) return true;
  const feature = scope(text);
  return (
    Object.values(feature).some(Boolean) ||
    /(?:пересобери|исправь|переделай|сверь|не\s+похож)\p{L}*[^.!?]{0,90}(?:референс|фото|изображени)/iu.test(text)
  );
}

function singleOuterEdit(text: string) {
  const part =
    /^(?:измени(?:те)?|поставь(?:те)?|сделай(?:те)?|задай(?:те)?|увеличь(?:те)?|уменьши(?:те)?)\s+(ширину|высоту|глубину)(?:\s+(?:корпуса|шкафа|комода|тумбы|изделия))?\s*(?:до\s+|[:=–—]\s*)?(\d+(?:[.,]\d+)?)\s*(мм|см|м)?[.!]?\s*$/iu.exec(
      text.trim(),
    );
  if (!part) return;
  const mm = Number(part[2].replace(',', '.')) * (part[3] === 'см' ? 10 : part[3] === 'м' ? 1000 : 1);
  if (!(mm > 0 && mm <= 12000)) return;
  return {
    [part[1].toLowerCase() === 'ширину' ? 'width' : part[1].toLowerCase() === 'высоту' ? 'height' : 'depth']: mm,
  };
}

export function needsCaseworkSource(text: string) {
  return requestsCasterPhotoEdit(text) || requestsCaseworkConstruction(text) || !!singleOuterEdit(text);
}

export function isExactCaseworkParameterEdit(text: string) {
  return !!(singleOuterEdit(text) || numericFeature(text));
}

export function approvesCaseworkDoorPair(text: string) {
  return /^(?:да(?:\s*,?\s+(?:сделай(?:те)?|согласен|согласна|подтверждаю))?|подтверждаю(?:\s+изменени[ея])?|соглас(?:ен|на))[.!]*$/iu.test(text.trim());
}

const remainingParts = '(?:остальное|прочее|(?:остальные|прочие)\\s+(?:размеры|детали|материалы)(?:\\s*(?:,|\\s+и)\\s+(?:размеры|детали|материалы))*)';
const preserve = '(?:сохрани(?:те)?|оставь(?:те)?|не\\s+меняй(?:те)?|без\\s+изменений)';
const preservationSuffix = new RegExp('(?:[,.;\\n]\\s*|\\s+и\\s+)(?:а\\s+)?(?:' + remainingParts + '\\s+' + preserve +
  '|' + preserve + '\\s+' + remainingParts + ')(?:\\s+(?:как\\s+есть|без\\s+изменений))?[.!]?$', 'u');

function numericFeature(text: string) {
  const original = text.toLowerCase().replaceAll('ё', 'е').trim();
  const normalized = original.replace(preservationSuffix, '').trim();
  const radiusNotation=/^(?:(?:установи|задай|сделай|поставь)(?:те)?\s+)?(?:радиус\s+)?[rр]\s*(\d+(?:[.,]\d+)?)\s*(мм|mm)?[.!]?$/iu.exec(normalized);
  if(radiusNotation){
    const mm=Number(radiusNotation[1].replace(',','.'));
    if(mm>0&&mm<=3000)return {kind:'radius',mm};
  }
  const match =
    /^(?:(?:поставь|сделай|задай|измени|увеличь|уменьши)\s+)?(радиус(?:\s+(?:перехода|закругления|скругления)(?:\s+(?:корпуса|боковин))?)?|(?:глубин[ау]|отступ)\s+(?:кармана|ниши)|просвет\s+(?:под\s+корпусом|от\s+пола)|отметк[ау]\s+низа\s+от\s+пола)\s*(?:(?:до|равн(?:ым|ой))\s+|[:=—-]\s*)?(\d+(?:[.,]\d+)?)\s*(мм|см|м)?\s*[.!]?$/u.exec(
      normalized,
    );
  if (!match) return;
  const mm = Number(match[2].replace(',', '.')) * (match[3] === 'см' ? 10 : match[3] === 'м' ? 1000 : 1);
  if (!Number.isFinite(mm) || mm <= 0 || mm > 12000) return;
  const kind = match[1].startsWith('радиус') ? 'radius' : /просвет|отметк/u.test(match[1]) ? 'gap' : 'pocket';
  if (kind === 'radius' || normalized === original) return { kind, mm };
}

function mapBox(b: Box, from: Box, to: Box): Box {
  const coord = (value: number, axis: 0 | 1) =>
    Math.round(
      Math.max(
        0,
        Math.min(1000, to[axis] + ((value - from[axis]) * (to[axis + 2] - to[axis])) / (from[axis + 2] - from[axis])),
      ),
    );
  const left = Math.min(999, coord(b[0], 0)),
    top = Math.min(999, coord(b[1], 1));
  return [left, top, Math.max(left + 1, coord(b[2], 0)), Math.max(top + 1, coord(b[3], 1))];
}
const overlap = (a: Box, b: Box) =>
  Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));

function bestMatch<T extends { bbox: Box }>(box: Box, items: T[]): T | undefined {
  const candidates = items.map((item) => ({ item, score: overlap(box, item.bbox) })).filter((pair) => pair.score > 0);
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.item;
}

function projectDetails(
  base: FastPerception,
  observation: FastPerception,
  what: EditScope,
  brief: string,
  notes: readonly SourceNote[],
  preserveLights: boolean,
  samePhoto: boolean,
) {
  const output = structuredClone(base),
    target = output.blocks[0],
    newBlock = observation.blocks[0];
  const transform = (b: Box) => mapBox(b, newBlock.bbox, target.bbox);
  // Both readings of the same attachment already share its pixel datum.
  const placeDetail = (bbox:Box):Box => samePhoto ? [...bbox] : transform(bbox);
  if (what.pulls) {
    const faces = newBlock.faces.map((f) => ({
      ...f,
      bbox: transform(f.bbox),
      pull: f.pull && { ...f.pull, bbox: f.pull.bbox && transform(f.pull.bbox) },
    }));
    const prescribedDrawerGrip = readConstructionInstructions(brief).pulls.some((r) => r.target === 'drawers');
    for (const f of target.faces) {
      if (f.kind === 'open') continue;
      const observed = bestMatch(
        f.bbox,
        faces.filter((candidate) => candidate.kind === f.kind),
      );
      if (
        observed &&
        f.kind === 'drawer' &&
        !prescribedDrawerGrip &&
        /нажати|push[- ]?to[- ]?open/iu.test(brief) &&
        !observed.pull?.bbox &&
        newBlock.faces.some((other) => other.kind === 'door' && other.pull?.kind === 'recessed')
      )
        f.pull = { kind: 'push' };
      else if (observed?.pull) f.pull = { ...observed.pull, bbox: observed.pull.bbox ?? f.pull?.bbox };
    }
  }
  if (what.mounting && newBlock.mounting)
    target.mounting = { ...newBlock.mounting, gap: newBlock.mounting.gap && transform(newBlock.mounting.gap) };
  if (what.corners && newBlock.frontCorners) target.frontCorners = newBlock.frontCorners;
  if (what.pocket && newBlock.pockets?.length)
    target.pockets = newBlock.pockets.map((p) => ({
      ...p,
      opening: placeDetail(p.opening),
      wallFront: p.wallFront && placeDetail(p.wallFront),
      back: p.back && placeDetail(p.back),
    }));
  if (what.pocket || what.hooks) {
    const observed = observation.accessories
      .filter((a) => a.parentId === newBlock.id)
      .map((a) => ({ ...a, bbox: placeDetail(a.bbox) }));
    // Preserve accessory identities and their agreed stock. Only fill in the
    // newly observed depth relationships on the parts of the pocket.
    for (const a of output.accessories.filter((a) => a.parentId === target.id)) {
      if (a.kind === 'hooks' ? !what.hooks : !what.pocket) continue;
      const same = bestMatch(
        a.bbox,
        observed.filter((item) => item.kind === a.kind),
      );
      if (!same) continue;
      a.pocketId = same.pocketId;
      a.projection = same.projection;
      // A detail re-read may resolve two hook rows that used to have the
      // same assumed count. Do not copy the count for a combined multi-row box.
      if (
        a.kind === 'hooks' &&
        same.count !== undefined &&
        same.bbox[3] - same.bbox[1] <= (a.bbox[3] - a.bbox[1]) * 2.5 &&
        !hasSpecifiedHookCount(brief, notes)
      ) {
        if(a.count!==same.count)delete a.hookCenters;
        a.count = same.count;
      }
      if (same.depthMm !== undefined) {
        a.depthMm = same.depthMm;
        a.depthQuote = same.depthQuote;
      }
    }
    for (const a of observed.filter(
      (a) => what.hooks && a.kind === 'hooks' || what.pocket && (a.kind === 'seat' || a.kind === 'light' && !preserveLights),
    )) {
      if (
        output.accessories.some(
          (existing) =>
            existing.parentId === target.id && existing.kind === a.kind && overlap(existing.bbox, a.bbox) > 0,
        )
      )
        continue;
      const used = new Set(output.accessories.map((existing) => existing.id));
      let id = a.id;
      for (let n = 2; used.has(id); n++) id = a.id.slice(0, 25) + '-' + n;
      output.accessories.push({ ...a, id, parentId: target.id } as Addon);
    }
  }
  return output;
}

/** Finish an explicitly illuminated pocket using the existing light attached to the former lining. */
function carryPocketLight(layout: FastPerception, previous: Scene, bodyId: string, request: string) {
  if (!/(?:освещ[её]нн|подсвеченн)\p{L}*\s+(?:ниш|карман)|(?:подсветк|светильник|\bled\b)\p{L}*\s+(?:в|внутри)\s+(?:углубл\p{L}*\s+)?(?:ниш|карман)/iu.test(request)) return;
  const block = layout.blocks.find(item => item.id === bodyId);
  const pockets = block?.pockets?.filter(pocket => pocket.shape==='inset');
  const installed = (previous.solids??[]).filter(solid => solid.moduleId===bodyId && solid.role==='lighting');
  if (pockets?.length!==1 || installed.length!==1) return;
  const [pocket] = pockets, [light] = installed;
  if (!pocket.verifiedOpening&&!(pocket.back&&pocket.wallFront) || light.max[0]-light.min[0] < 4*(light.max[1]-light.min[1]) || !liningAtMount(previous,light)) return;
  const marker = layout.accessories.find(part=>part.kind==='light'&&part.parentId===bodyId&&part.id+'/solid'===light.id);
  if (!marker || marker.pocketId || marker.fixture==='round-flush') return;
  const [l,t,r,b] = pocket.opening, [x,y,right,bottom] = marker.bbox;
  const centre = (y+bottom)/2, height=b-t;
  if (Math.min(r,right)-Math.max(l,x) >= .75*(right-x) && centre>=t-.25*height && centre<=b+.45*height)
    marker.pocketId=pocket.id;
}

async function recoverUncutPocketHeight(layout: FastPerception, source: CaseworkInput, image: Buffer) {
  const [draft] = layout.blocks;
  const openings = draft.pockets?.filter(pocket=>pocket.shape==='inset');
  if (openings?.length!==1 || openings[0].verifiedOpening || source.views?.length || source.layout.visualImage!==layout.visualImage) return;
  const [opening] = openings;
  const [l,oldTop,r,oldBottom] = opening.opening;
  const local = await refineFacadeLayout(source.layout,image,[],source.notes??[],source.brief);
  const [registered] = local.blocks.filter(block=>block.id===draft.id);
  const measured = registered?.pockets?.filter(pocket=>pocket.verifiedOpening &&
    overlap(pocket.opening,opening.opening)>=.65*(r-l)*(oldBottom-oldTop));
  if (measured?.length!==1) return;
  // This optical reading measures horizontal boundaries across a lane.
  // The scoped view still owns its side reveals and the saved cabinet owns the scale.
  const [,t,,b] = measured[0].opening;
  opening.opening=[l,t,r,b];
  opening.verifiedOpening=true;
}

const extents = (scene: Scene) => scene.bounds.max.map((n, i) => n - scene.bounds.min[i]) as Vec3;
const mechanisms = (scene: Scene) =>
  scene.motions
    ?.map((m) => m.kind)
    .sort()
    .join('|') ?? '';
const sameSize = (a: Vec3, b: Vec3) => a.every((v, i) => Math.abs(v - b[i]) <= 0.11);

function alignScopedObservation(base:FastPerception, observation:FastPerception, sameFrame:boolean): FastPerception | undefined {
  if(observation.blocks.length!==1)return;
  if(sameFrame&&observation.visualImage===base.visualImage)return observation;
  const copy=structuredClone(observation), [read]=copy.blocks;
  const transform=(box:Box)=>mapBox(box,read.bbox,base.blocks[0].bbox);
  for(const face of read.faces){face.bbox=transform(face.bbox);if(face.pull?.bbox)face.pull.bbox=transform(face.pull.bbox);}
  for(const part of copy.accessories)part.bbox=transform(part.bbox);
  read.bbox=base.blocks[0].bbox;
  return copy;
}

function verifyMotionDelta(before:Scene, after:Scene, targets:CaseworkEditTargets) {
  const final = (scene:Scene, role:'drawer'|'door') => scene.motions?.filter(m=>m.kind===role).length??0;
  const membership = (kind:string, role:'drawer'|'door') => +((role==='door'&&(kind==='door'||kind==='flap'))||kind===role);
  for(const role of ['drawer','door'] as const){
    const change=targets.fronts.reduce((n,item)=>n+(item.afterCount??item.count)*membership(item.to,role)-
      (item.beforeCount??item.count)*membership(item.from,role),0);
    if(final(after,role)!==final(before,role)+change)throw modelError('MODEL_INVALID','Допустимое изменение количества подвижных фасадов не совпало с собранной редакцией.');
  }
  if(targets.fixtures.length){
    const lights=(scene:Scene)=>scene.solids?.filter(p=>p.role==='lighting'&&p.name.startsWith('Круглый встроенный светильник')).length??0;
    const covers=(scene:Scene)=>scene.solids?.filter(p=>p.role==='light-cover').length??0;
    const expected=targets.fixtures.reduce((n,f)=>n+f.count,0);
    if(lights(after)!==lights(before)+expected||covers(after)!==covers(before)+expected)
      throw modelError('MODEL_INVALID','В построенной редакции не совпало число встроенных светильников и прозрачных накладок.');
  }
}

function applyReachableDrawerPulls(block: Block){
  for(const face of block.faces) if(face.kind==='drawer'){
    const previous=face.pull?.kind==='recessed' ? face.pull : undefined;
    face.pull={kind:'recessed', form:'recess', milling:'edge-open', openEdge:'top', evidence:'brief',
      ...(previous?.openEdge==='top' && previous.bbox && {bbox:previous.bbox}), basis:'Для пальцев требуется захват за верхнюю кромку ящика.'};
  }
}

type Corners=NonNullable<Module['frontCorners']>;
const cornerSides=(corners:Corners):('left'|'right')[]=>corners.sides??['left','right'];
const radiusOn=(corner:Corners,side:'left'|'right')=>corner.sideRadiiMm?.[side]??corner.radiusMm;
const roundMm=(mm:number)=>Math.round(mm*1000)/1000;

export async function editCaseworkConstruction(
  input: WebTurnInput,
  read: () => Promise<FastPerception | undefined>,
): Promise<WebTurnResult | undefined> {
  const hookAnswer=answerHookPlane(input);
  if(hookAnswer)return hookAnswer;
  const pending=input.pendingEdit;
  const approval=pending?.caseworkDoorPair&&approvesCaseworkDoorPair(input.text)&&!input.images.some(image=>image.source==='current')?
    pending:undefined;
  if(pending?.caseworkDoorPair&&/^(?:нет|не\s+надо|отмена)[.!]*$/iu.test(input.text.trim()))
    return {kind:'answer',execution:'local-parameters',text:'Текущая редакция сохранена.'};
  if(approval)input={...input,text:approval.request};
  const base = input.caseworkSource;
  if (!input.current || !base || base.layout.blocks.length !== 1) return;
  const sizeOnly = singleOuterEdit(input.text);
  if (!sizeOnly && !requestsCaseworkConstruction(input.text)) return;
  const topology=readCaseworkTopologyFeedback(input.text);
  const scoped=!!(topology.fronts.length||topology.fixtures.length||topology.shoe);
  // Keep an independent move in the general editor when the radius solver cannot apply both operations.
  const move = /(?:[,.;\n]\s*|\s+и\s+)(?=(?:(?:а|и|затем|также)\s+)*(?:перемест|передвин|перенес|сдвин|подним|опуст)\p{L}*(?!\p{L}))/iu.exec(input.text);
  if (!scoped && move && numericFeature(input.text.slice(0, move.index))?.kind === 'radius') return;
  // The general object editor can address drilling, finishes, and selected
  // shelves in the same transaction. Pass the full request and saved model.
  if(scoped && (topology.unhandled?.length || topology.shoeAddress&&!topology.shoe))return;
  // A request for a different interior or a particular indexed item should go
  // through scoped CAD editing instead of silently changing every facade.
  if (!scoped && (topology.pullAddress||topology.shoeAddress||
    /(?:добавь|убери|замени)\s+(?:ещ[её]\s+)?(?:\d+\s+)?(?:ящик|двер|створк|секци)|(?:только|лишь)\s+(?:лев|прав|верхн|нижн)\p{L}*\s+(?:двер|створк|ящик)/iu.test(
      input.text,
    )
  ))
    return;
  const before = input.previousScene??compileScene(input.current);
  let outer=extents(before), frozen:{spec:WebSpec;scene:Scene}|undefined;
  if(!scoped){
    try{
      const spec=compileFastCasework(base).spec;
      frozen={spec,scene:compileScene(spec)};
      outer=caseworkParameterExtent(before,frozen.scene);
    }catch(error){
      if(error instanceof CaseworkRevisionConflict||isProviderError(error)&&error.code==='MODEL_INVALID')
        return {kind:'clarify',execution:'local-parameters',
          text:'Не удалось связать сохранённый корпус с его исходной разметкой. Уточните изменяемую деталь или выберите её в редакторе.'};
      throw error;
    }
  }
  const parameter = numericFeature(input.text);
  const opening = authoredPocketBounds(input.text);
  const measuredOpening=Object.values(opening).some(value=>value!==undefined);
  if(measuredOpening&&base.layout.blocks[0].pockets?.filter(pocket=>pocket.shape==='inset').length!==1)
    return {kind:'clarify',execution:'local-parameters',text:'Укажите, к какому проёму кармана относится этот размер.'};
  if (parameter) {
    const b = base.layout.blocks[0];
    if (
      (parameter.kind === 'radius' && b.frontCorners?.kind !== 'front-to-side') ||
      (parameter.kind === 'gap' && b.mounting?.support !== 'wall') ||
      (parameter.kind === 'pocket' && b.pockets?.filter((p) => p.shape === 'inset').length !== 1)
    )
      return;
  }
  let what = scope(input.text);
  if (parameter)
    what = {
      pulls: false,
      mounting: parameter.kind === 'gap',
      corners: parameter.kind === 'radius',
      pocket: parameter.kind === 'pocket',
      hooks: false,
    };
  const full = !sizeOnly && !Object.values(what).some(Boolean);
  if (full) what = { pulls: true, mounting: true, corners: true, pocket: true, hooks: true };
  const clauses = input.text.split(/[.!?;\n]+/u);
  const hookClauses = clauses.filter(clause => /крюч|\bhooks?\b/iu.test(clause));
  const preserveClause = new RegExp('(?:^|[\\s,])' + preserve + '(?!\\p{L})', 'iu');
  const keepLights = !scoped && clauses.flatMap(clause=>clause.split(/,\s*(?=(?:добав|помен|замен|перенес|убер|сним))|\s+и\s+(?=(?:добав|помен|замен|перенес|убер|сним))/iu))
    .some(clause => preserveClause.test(clause) && /подсветк|светильник|\bled\b/iu.test(clause));
  const hookPose=hookClauses.map(hookPoseConstraint);
  const holdHookPositions=hookPose.includes('depth');
  const keepHooks = !scoped && !sizeOnly && (holdHookPositions || hookClauses.length > 0 &&
    hookClauses.every((clause,i) => preserveClause.test(clause) || hookPose[i]) ||
    !what.hooks && (what.pocket || what.mounting));
  if (keepHooks) what.hooks = false;
  // An explicit fabrication instruction can be applied to frozen evidence.
  // Ask vision once when the request needs the original reference or a new view.
  const compare = /референс|фото|снимк|изображен|по\s+вид|как\s+нарисовано/iu.test(input.text);
  const literal = readConstructionInstructions(input.text);
  const newMountDatum = parameter?.kind === 'gap' || literal.mounting?.floorElevationMm !== undefined || !!readCaseworkMountDatum(input.text);
  const feedback = readCaseworkFeedback(input.text);
  const original = input.images[base.layout.visualImage-1];
  const newImages = input.images.some(image=>image.source!=='project');
  const savedBlock = base.layout.blocks[0];
  const drawers = savedBlock.faces.filter(face=>face.kind==='drawer');
  const functionalGrip = feedback.functionalGrip && drawers.length>0 &&
    (drawers.every(face=>face.pull?.kind==='recessed') || /выемк|фрезер|врезн|интегрирован|торцев\p{L}*\s+захват/iu.test(input.text));
  const existingCorners=input.current.modules.find(module=>module.frontCorners)?.frontCorners;
  const adjustment=feedback.adjustment;
  let requestedRadius=literal.frontCorners?.radiusMm;
  if(existingCorners && adjustment && feedback.direction){
    const radii=cornerSides(existingCorners).map(side=>radiusOn(existingCorners,side));
    if(new Set(radii).size>1)return {kind:'clarify',execution:'local-parameters',
      text:'У сторон корпуса разные радиусы ('+radii.join(' и ')+' мм). Укажите целевой радиус для каждой стороны или один общий размер.'};
    const initial=existingCorners.radiusMm, grow=feedback.direction==='larger', sign=grow?1:-1;
    requestedRadius=roundMm(adjustment.kind==='times' ? (grow?initial*adjustment.amount:initial/adjustment.amount) :
      adjustment.kind==='fraction' ? initial*(1+sign*adjustment.amount) : initial+sign*adjustment.amount);
    if(requestedRadius<.01 || requestedRadius>3000)return {kind:'clarify',execution:'local-parameters',
      text:'При таком изменении получится радиус '+requestedRadius+' мм. Укажите рабочий радиус перехода корпуса в миллиметрах.'};
  }
  const compareCorners = !parameter && !newImages && feedback.matchCorners && !!existingCorners &&
    savedBlock.frontCorners?.kind==='front-to-side' && requestedRadius===undefined &&
    !/(?:только|лишь)\s+(?:на\s+)?(?:фасад|двер|створк)|(?:угл|кромк)\p{L}*\s+(?:полк|столешниц|сидень|створк)/iu.test(input.text);
  let savedLayout=base.layout;
  if(compareCorners && original?.source==='project' && original.data){
    try{
      savedLayout=await refineCaseworkCornerProfile(savedLayout,Buffer.from(original.data,'base64'));
    }catch{
      // An old attachment may no longer decode. A saved, verified calibration is still usable.
      if(!savedBlock.frontCorners?.photoProfile)return {kind:'clarify',execution:'local-parameters',
        text:'Не удалось открыть исходное фото для измерения боковин. Приложите общий вид или укажите нужный радиус в миллиметрах.'};
    }
  }
  const measuredCorners=compareCorners ? savedLayout.blocks[0].frontCorners?.photoProfile : undefined;
  if(compareCorners && !measuredCorners && !original && feedback.direction)
    return {kind:'clarify',execution:'local-parameters',
      text:'Сейчас радиус перехода '+existingCorners.radiusMm+' мм. На сохранённой разметке нет масштаба ширины щеки. Укажите новый радиус или приложите вид, на котором видны обе её границы.'};
  // A fabrication instruction plus a measurable reference can be solved even when
  // the employee describes what failed instead of naming a CAD command or part id.
  const locallyCovered = !newImages && !full && !what.hooks && !what.pocket && !what.mounting &&
    (functionalGrip || !!measuredCorners || (requestedRadius!==undefined && !!existingCorners)) && (!what.pulls || functionalGrip || literal.pulls.length>0) &&
    (!what.corners || measuredCorners || requestedRadius!==undefined);
  const removePulls =
    /(?:убери(?:те)?|удали(?:те)?|сними(?:те)?|без|не\s+(?:нужны|должно\s+быть))\s+(?:(?:все|отдельн|внешн|наружн|накладн|выступающ)\p{L}*\s+){0,3}руч(?:ек|к\p{L}*)/iu.test(
      input.text,
    );
  if(scoped&&topology.pullAddress&&(literal.pulls.length||functionalGrip||removePulls))return {kind:'clarify',execution:'local-parameters',
    text:'Выберите нужную ручку или фасад в редакторе, чтобы применить заданный профиль только к этой детали.'};
  const sameBuiltOpening = !newImages && !what.hooks && literal.pocket && !measuredOpening &&
    !/перенес|перемест|сдвин|передвин|ещ[её]\s+на/iu.test(input.text) &&
    base.brief.trimEnd().endsWith('\n'+input.text.trim()) && savedBlock.pockets?.length===1 &&
    savedBlock.pockets[0].verifiedOpening && pocketOpening(before,savedBlock.id) && frozen && samePublishedShape(before,frozen.scene);
  const examine =
    !scoped && !parameter && !locallyCovered && !sameBuiltOpening &&
    input.images.length > 0 &&
    (compare ||
      full ||
      (what.pocket && !base.layout.blocks[0].pockets?.length) ||
      input.images.some((im) => im.source !== 'project'));
  if (
    !scoped && !examine &&
    !parameter &&
    !sizeOnly &&
    !locallyCovered &&
    !removePulls &&
    !literal.pulls.length &&
    !literal.mounting &&
    !literal.pocket && !measuredOpening &&
    !literal.frontCorners
  )
    return;
  let layout = savedLayout,
    observed = false;
  let restoredSeatBay: { photographedWidth:number; hooks:number } | undefined;
  let targets:CaseworkEditTargets | undefined;
  let confirmDoorPair:FixedDoorPair|undefined;
  if(scoped){
    let raster:TopologyRaster|undefined;
    if(!newImages&&original?.data){
      try{raster=await caseworkTopologyRaster(Buffer.from(original.data,'base64'));}catch{/* Use a scoped visual read if the saved view is unavailable. */}
    }
    const sourceEvidence={brief:base.brief,notes:base.notes??[]};
    let stage=applyScopedCaseworkTopology(layout,topology,what.pulls,input.text,raster,undefined,approval?.caseworkDoorPair,sourceEvidence);
    const alreadyApplied=!newImages && base.brief.trimEnd().endsWith('\n'+input.text.trim());
    const disputed=!alreadyApplied && compare && /не\s+(?:соответств|совпада|похож)|расходится|отлича|неверн|перепут/iu.test(input.text);
    const noTargets=(targets:CaseworkEditTargets)=>Object.values(targets).every(list=>list.length===0);
    const revisit=disputed && 'targets' in stage && noTargets(stage.targets);
    if(!approval&&('unresolved' in stage||newImages||revisit)&&!('unresolved' in stage&&stage.addressed)&&input.images.length){
      const readout=await read().catch(error=>{
        if(revisit && isProviderError(error) && ['MODEL_INVALID','PROVIDER_TIMEOUT','PROVIDER_INTERRUPTED'].includes(error.code))return undefined;
        throw error;
      });
      const evidence=readout&&alignScopedObservation(layout,readout,!newImages);
      if(evidence){stage=applyScopedCaseworkTopology(layout,topology,what.pulls,input.text,raster,evidence,undefined,sourceEvidence);observed=true;}
    }
    if('unresolved' in stage)return {kind:'clarify',execution:observed?'fast-casework':'local-parameters',text:stage.unresolved};
    if(noTargets(stage.targets)){
      const body=input.current.modules.find(module=>module.id===savedBlock.id);
      const {rows,countConflict}=body?describeExistingCasework(before,body,savedBlock.bbox,topology,what.pulls&&feedback.mentionsHandles,input.text):{rows:[],countConflict:true};
      // A later object edit can remove parts that the saved visual layout still lists.
      // Let the object editor work against the actual revision in that case.
      if(countConflict)return;
      const followup=disputed||!rows.length;
      return {kind:followup?'clarify':'answer',execution:observed?'fast-casework':'local-parameters',text:[
        ...(rows.length?['В текущей 3D-модели',...rows.map(row=>'• '+row)]:[]),
        ...(followup?['Какую форму, отметку или положение детали нужно исправить?']:[]),
      ].join('\n')};
    }
    layout=stage.layout;targets=stage.targets;confirmDoorPair=stage.confirmDoorPair;
  }else if (examine) {
    let observation: FastPerception | undefined;
    try {
      observation = await read();
    } catch (error) {
      if (
        !isProviderError(error) ||
          (error.code !== 'MODEL_INVALID' && error.code !== 'PROVIDER_TIMEOUT') ||
          input.images.some(image => image.source !== 'project') ||
        full ||
        !(literal.pulls.length || literal.mounting || literal.pocket || literal.frontCorners)
      )
        throw error;
    }
    if (observation?.blocks.length === 1) {
      const samePhoto=!newImages&&original?.source==='project'&&observation.visualImage===layout.visualImage;
      const brief=base.brief+'\n'+input.text;
      layout = projectDetails(layout, observation, what, brief, base.notes ?? [], keepLights, samePhoto);
      if(samePhoto&&original.data&&literal.pocket&&keepHooks&&keepLights&&/сидень/iu.test(input.text)&&!savedBlock.faces.some(face=>face.kind==='open')&&
        !base.layout.accessories.some(part=>['seat','light','hooks'].includes(part.kind))&&
        !(before.solids??[]).some(part=>part.role==='seat'||part.role==='lighting'||/крючок|\bhook\b/iu.test(part.name))){
        const pixels=Buffer.from(original.data,'base64'), recovered=await recoverMissingSeatedEdit(layout,pixels,brief);
        if(recovered){
          const checked=await refineFacadeLayout(recovered,pixels,[],base.notes??[],brief), registered=checked.blocks[0];
          const opening=registered.pockets?.find(candidate=>candidate.verifiedOpening);
          const fixtures=checked.accessories.filter(part=>part.parentId===registered.id&&['seat','light','hooks'].includes(part.kind));
          const count=fixtures.filter(part=>part.kind==='hooks').reduce((sum,part)=>sum+(part.count??0),0);
          if(opening&&registered.photoFrontAspect&&count>0){
            recovered.blocks[0].pockets=[opening];
            recovered.accessories=[...layout.accessories.filter(part=>!['seat','light','hooks'].includes(part.kind)),...fixtures];
            restoredSeatBay={photographedWidth:Math.round(outer[1]*registered.photoFrontAspect),hooks:count};
            layout=recovered;
          }
        }
      }
      observed = true;
    } else if (full)
      return {
        kind: 'clarify',
        text: 'На этом виде не удалось однозначно сопоставить корпус с текущей моделью. Укажите изменяемую секцию.',
      };
  }
  const untouched = layout;
  layout = applyConstructionInstructions(layout, input.text);
  const saved = untouched.blocks[0],
    edited = layout.blocks[0];
  if (!what.corners) {
    edited.frontCorners = saved.frontCorners;
    if(existingCorners && !existingCorners.sideRadiiMm && edited.frontCorners && !edited.frontCorners.photoProfile && edited.frontCorners.radiusMm===undefined)
      edited.frontCorners = {...edited.frontCorners,radiusMm:existingCorners.radiusMm};
  }
  if (!what.mounting) edited.mounting = saved.mounting;
  else if (!newMountDatum && edited.mounting?.support === 'wall' && savedBlock.mounting &&
      (restoredSeatBay || keepHooks && base.layout.accessories.some(item => item.kind === 'hooks'))) {
    // Keep the previous elevation datum while changing the mounting method.
    const { gap, floorBand, floorElevationMm } = savedBlock.mounting;
    Object.assign(edited.mounting, { gap, floorBand, floorElevationMm });
  }
  if (!what.pocket && !scoped) {
    edited.pockets = saved.pockets;
    layout.accessories = untouched.accessories;
  }
  if (!what.pulls && !scoped || scoped && topology.pullAddress) edited.faces = saved.faces;
  if(functionalGrip && !(scoped&&topology.pullAddress))applyReachableDrawerPulls(edited);
  if(requestedRadius!==undefined && existingCorners && edited.frontCorners?.kind==='front-to-side'){
    Object.assign(edited.frontCorners,{radiusMm:requestedRadius,evidence:'brief',quote:input.text.slice(0,180)});
  }
  if(measuredCorners && feedback.direction && edited.frontCorners){
    // A new comparison explicitly supersedes a previously chosen numerical radius.
    delete edited.frontCorners.radiusMm;
    delete edited.frontCorners.quote;
    edited.frontCorners.evidence='visual';
  }
  if (removePulls && !(scoped&&topology.pullAddress)) {
    const drawerOnly = /ящик/iu.test(input.text) && !/створк|двер/iu.test(input.text);
    const doorOnly = /створк|двер/iu.test(input.text) && !/ящик/iu.test(input.text);
    for (const f of edited.faces) {
      if ((drawerOnly && f.kind !== 'drawer') || (doorOnly && f.kind !== 'door' && f.kind !== 'mirror')) continue;
      if (f.pull && ['edge', 'knob', 'bar'].includes(f.pull.kind)) delete f.pull;
    }
  }
  const preservePocket = what.pocket && !newImages && !requestsDistinctPocketOpenings(input.text) &&
    !/перенес|перемест|передвин|сдвин/iu.test(input.text) &&
    !measuredOpening ? base.layout : undefined;
  if (!scoped && original?.source === 'project' && original.data && (what.pulls || what.hooks || what.pocket))
    layout = await refineConstructionDetails(layout, Buffer.from(original.data, 'base64'), {
      pulls: what.pulls,
      hooks: observed && what.hooks,
      lighting: what.pocket,
      preservePocket,
      preservePocketIdentity:true,
      preserveBuiltPocket: !!(preservePocket && frozen && pocketOpening(before, savedBlock.id) && samePublishedShape(frozen.scene, before)),
      brief: base.brief + '\n' + input.text,
      notes: base.notes,
    });
  if (preservePocket && literal.pocket && original?.source==='project' && original.data && !pocketOpening(before,savedBlock.id))
    await recoverUncutPocketHeight(layout,base,Buffer.from(original.data,'base64'));
  if(literal.pocket && keepLights && !newImages)carryPocketLight(layout,before,savedBlock.id,input.text);
  if (parameter) {
    const target=layout.blocks[0];
    if (parameter.kind === 'radius' && target.frontCorners)
      Object.assign(target.frontCorners, { radiusMm: parameter.mm, evidence: 'brief', quote: input.text });
    if (parameter.kind === 'gap' && target.mounting)
      Object.assign(target.mounting, { floorElevationMm: parameter.mm, evidence: 'brief', quote: input.text });
    if (parameter.kind === 'pocket') {
      const pocket = target.pockets?.find((p) => p.shape === 'inset');
      if (pocket) Object.assign(pocket, { setbackMm: parameter.mm, evidence: 'brief', quote: input.text });
    }
  }
  // A local recess or finger-pull measurement cannot redefine the envelope.
  const snippets = input.text.split(/[;!?\n]|\.(?!\d)|,(?!\d)/u);
  const namedOuter =
    input.text.match(
      /(?:ширин|высот|глубин)\p{L}*\s+(?:(?:самого|всего)\s+)?(?:изделия|корпуса|шкафа|комода|тумбы)\s*(?:[:=—–]|до)?\s*\d+(?:[.,]\d+)?\s*(?:мм|см|м(?!\p{L}))?/giu,
    ) ?? [];
  const outerText = snippets
    .filter(
      (line) =>
        !/ручк|захват|фрез|карман|ниш|сидень|полк|ящик|откос|цокол|ножк|просвет|кромк|створк|фасад|текстур/iu.test(
          line,
        ),
    )
    .join('\n');
  const changed = {
    ...explicitEnvelope(outerText),
    ...requestedProductDimensions(outerText, base.layout.blocks[0].name ?? input.current.name).envelope,
    ...explicitEnvelope(namedOuter.join('\n')),
    ...sizeOnly,
  };
  const block = layout.blocks[0],
    turned = Math.abs(block.dimensions?.yaw ?? 0) % 180 === 90;
  const expected: Vec3 = [roundMm(changed.width ?? outer[turned ? 2 : 0]),roundMm(changed.height ?? outer[1]),
    roundMm(changed.depth ?? outer[turned ? 0 : 2])];
  const savedModule=input.current.modules.find(m=>m.id===savedBlock.id)??(input.current.modules.length===1?input.current.modules[0]:undefined);
  const lockBody=targets&&savedModule&&Object.values(changed).every(mm=>mm===undefined);
  const bodyDimensions:Vec3|undefined=!targets&&savedModule&&
    (nominalDepth(input.text)||nominalDepth(base.requestText??base.brief)&&!/(?:габарит|глубин)\p{L}*\s+издели/iu.test(input.text))
    ? [changed.width??savedModule.width,changed.height??savedModule.height,changed.depth??savedModule.depth]:undefined;
  const requestText = lockBody ? `Ширина корпуса ${roundMm(savedModule.width)} мм, высота корпуса ${roundMm(savedModule.height)} мм, глубина корпуса ${roundMm(savedModule.depth)} мм.` :
    bodyDimensions ? 'Габариты корпуса '+bodyDimensions.map(roundMm).join(' × ')+' мм.' : 'Габариты изделия ' + expected.join(' × ') + ' мм.';
  const floor=parameter?.kind==='gap'?'\nНиз корпуса от пола '+parameter.mm+' мм.':'';
  const brief = base.brief.trim() + '\n' + input.text.trim()+floor;
  let source: CaseworkInput = { ...base, brief, requestText, layout };
  input.onActivity?.({ stage: 'validation', title: 'Проверяю сечения, открывание и габариты редакции' });
  const addressConflict=(error:unknown): WebTurnResult|undefined=>{
    if(!scoped||!isProviderError(error)||error.code!=='MODEL_INVALID')return;
    if(targets?.fronts.some(front=>front.continuousPair))return {kind:'clarify',execution:'local-parameters',text:error.message};
    if(!topology.pullAddress&&!topology.shoeAddress)return;
    const detail=topology.pullAddress?'створку или ящик':'полку или открытый отсек';
    return {kind:'clarify',execution:'local-parameters',text:error.message+' Выберите нужную деталь в редакторе — '+detail+'.'};
  };
  let result: ReturnType<typeof compileFastCasework>;
  const fitSeat={verifySeatClearance:changed.depth!==undefined||parameter?.kind==='pocket'||!!literal.pocket||full};
  const explainSeatConflict=(error:Error):WebTurnResult=>({kind:'clarify',
    execution:observed?'fast-casework':'local-parameters',text:error.message});
  try {
    result = compileFastCasework(source,fitSeat);
    if (literal.pocket && !result.spec.panels.some(part => part.name === 'Передняя стенка кармана'))
      throw modelError('MODEL_INVALID', 'Для кармана не подтверждены границы опорного отсека. Приложите крупный план проёма с верхним и нижним откосами.');
  } catch (error) {
    if(isSeatClearanceConflict(error))return explainSeatConflict(error);
    const clarification=addressConflict(error);
    if(clarification)return clarification;
    // A photographed pocket outline is an estimate. If it cannot be placed
    // inside this bay, use the previously verified boundaries of the same bay.
    // Measured dimensions, fronts, stock, mounting, and the other features
    // still come from the current revision and the current instructions.
    if (!observed || !literal.pocket || input.images.some(image => image.source !== 'project') ||
        !isProviderError(error) || error.code !== 'MODEL_INVALID' ||
        !/ниш|карман|откос|облицовк|плоскост\p{L}*\s+стен/iu.test(error.message) ||
        /перенес|перемест|передвин|вторую\s+нишу|ещ[её]\s+одн/iu.test(input.text)) throw error;
    const originalBlock = base.layout.blocks[0];
    if (!originalBlock.faces.some(face=>face.kind==='open') ||
        !base.layout.accessories.some(item=>item.kind==='seat'||item.kind==='light')) throw error;
    const reconciled=structuredClone(layout);
    reconciled.blocks[0].pockets=structuredClone(originalBlock.pockets);
    const previous=new Map(base.layout.accessories.map(item=>[item.id,item]));
    for(const item of reconciled.accessories){
      const known=previous.get(item.id);
      if(!known||!['seat','shelf','panel','light'].includes(item.kind))continue;
      item.bbox=known.bbox;
      item.pocketId=known.pocketId;
      item.projection=known.projection;
    }
    const fixed=applyConstructionInstructions(reconciled,input.text);
    const currentBlock=layout.blocks[0];
    fixed.blocks[0].faces=currentBlock.faces;
    fixed.blocks[0].frontCorners=currentBlock.frontCorners;
    fixed.blocks[0].mounting=currentBlock.mounting;
    if(keepLights)carryPocketLight(fixed,before,savedBlock.id,input.text);
    source={...source,layout:fixed};
    try{result=compileFastCasework(source,fitSeat);}
    catch(error){if(isSeatClearanceConflict(error))return explainSeatConflict(error);throw error;}
    if (!result.spec.panels.some(part => part.name === 'Передняя стенка кармана')) throw error;
  }
  let after:Scene, actual:Vec3, parameterScope:ParameterRevisionScope|undefined;
  if(targets){
    try{
      result={...result,spec:mergeCaseworkEdit({beforeSpec:input.current,candidateSpec:result.spec,beforeLayout:base.layout,afterLayout:layout,targets,beforeScene:before})};
      after=compileScene(result.spec);actual=extents(after);
      verifyMotionDelta(before,after,targets);
    }catch(error){
      const clarification=addressConflict(error);
      if(clarification)return clarification;
      throw error;
    }
  }else{
    parameterScope={...what,bodyId:savedBlock.id,dimensions:changed,bodyDimensions,
      radiusMm:parameter?.kind==='radius'?parameter.mm:requestedRadius,
      gapMm:parameter?.kind==='gap'?parameter.mm:literal.mounting?.support==='wall'?literal.mounting.floorElevationMm:undefined,
      setbackMm:parameter?.kind==='pocket'?parameter.mm:literal.pocket?.setbackMm,
      ...(measuredOpening&&{opening})};
    try{
      const merged=mergeCaseworkParameterRevision({saved:input.current,base:frozen!.spec,baseline:frozen!.scene,
        candidate:result.spec,before,scope:parameterScope});
      result={...result,spec:merged.spec};after=merged.after;actual=caseworkParameterExtent(after,merged.reference);
    }catch(error){
      if(error instanceof CaseworkRevisionConflict)return {kind:'clarify',execution:'local-parameters',text:error.message};
      throw error;
    }
  }
  const hookChange=keepHooks&&!restoredSeatBay&&(hookPose.some(Boolean)||!newMountDatum&&!Object.keys(changed).length) ?
    checkHookPlane(before,after,savedBlock.id) : undefined;
  if(hookChange?.kind==='uncertain'||hookChange?.kind==='depth'&&(!what.pocket||!!input.dimensionReview))
    return {kind:'clarify',execution:observed?'fast-casework':'local-parameters',
      text:'Изменение затрагивает сохранённые крепления крючков. Уточните, на какой детали они должны остаться.'};
  if(hookChange?.kind==='depth'&&holdHookPositions)
    return {kind:'answer',execution:observed?'fast-casework':'local-parameters',
      text:'Для новой облицовки потребуется перенос креплений крючков. Текущая редакция сохранена.'};
  const lights=(scene:Scene)=>(scene.solids??[]).filter(part=>part.role==='lighting').map(({id,materialId,name})=>({id,materialId,name}))
    .sort((a,b)=>a.id.localeCompare(b.id));
  if(keepLights&&!restoredSeatBay&&!samePublishedShape(lights(before),lights(after)))
    return {kind:'clarify',execution:observed?'fast-casework':'local-parameters',
      text:'Для этой правки не подтвердилось сохранение существующих светильников. Укажите, какой светильник должен остаться в кармане.'};
  if(feedback.direction && existingCorners && what.corners){
    const next=result.spec.modules.find(module=>module.frontCorners)?.frontCorners;
    const sign=feedback.direction==='larger'?1:-1;
    if(!next || cornerSides(existingCorners).some(side=>sign*(radiusOn(next,side)-radiusOn(existingCorners,side))<.005)){
      const sizes=cornerSides(existingCorners).map(side=>radiusOn(existingCorners,side));
      return {kind:'clarify',execution:observed?'fast-casework':'local-parameters',
        text:'Текущий радиус '+[...new Set(sizes)].join(' / ')+' мм. По границам видимой щеки дальнейшее изменение в эту сторону не подтверждается. Какой радиус задать в миллиметрах?'};
    }
  }
  const revisedBody=bodyDimensions?result.spec.modules.find(module=>module.id===savedModule?.id):undefined;
  if (bodyDimensions&&(!revisedBody||!sameSize([revisedBody.width,revisedBody.height,revisedBody.depth],bodyDimensions)))
    return {kind:'clarify',execution:'local-parameters',text:'Правка расходится с согласованными размерами корпуса. Уточните нужный габарит.'};
  if (
    (lockBody ? result.spec.modules.some(module=>module.id===savedModule.id&&!sameSize([module.width,module.height,module.depth],
      [savedModule.width,savedModule.height,savedModule.depth])) : !bodyDimensions&&!sameSize(actual, turned ? [expected[2], expected[1], expected[0]] : expected)) ||
    !targets && mechanisms(before) !== mechanisms(after)
  )
    throw modelError(
      'MODEL_INVALID',
      'При проверке конструктивной правки изменились наружный габарит или число подвижных фасадов.',
    );
  if (samePublishedShape(before, after))
    return {
      kind: 'answer',
      execution: observed ? 'fast-casework' : 'local-parameters',
      text: full&&!literal.pocket&&!literal.mounting&&!literal.pulls.length&&!literal.frontCorners
        ? 'При сравнении с исходным видом не удалось уверенно выделить другую конструкцию. Обозначьте участок, который нужно изменить.'
        : 'Проверил текущую редакцию. Запрошенная операция уже отражена в геометрии.',
    };
  if(confirmDoorPair&&targets){
    const upper=targets.fronts.find(change=>change.to==='door'&&change.position?.y==='top');
    const side=upper?.position?.x==='right'?' справа':upper?.position?.x==='left'?' слева':'';
    const frame=base.layout.blocks[0].bbox, middle=(confirmDoorPair[0].bbox[0]+confirmDoorPair[1].bbox[2])/2;
    const fraction=(middle-frame[0])/(frame[2]-frame[0]);
    const location=fraction<.41?' слева':fraction>.59?' справа':'';
    const changes=[upper&&'В верхнем отсеке'+side+' появится дверца.',
      targets.shoe.length>0&&'Совмещу обувную полку с видимой кромкой.',
      targets.fixtures.length>0&&'Заменю указанные крепления врезными светильниками.'].filter(Boolean);
    return {kind:'clarify',execution:'local-parameters',pendingEdit:{request:input.text,missing:[],caseworkDoorPair:confirmDoorPair},
      text:['Два высоких полотна'+location+' сейчас закреплены. Сделать из них две распашные дверцы и поставить парные ручки по фото?',...changes].join(' ')};
  }
  const text=targets?summarizeCaseworkEdit(before,after,targets,input.text):
    summarizeCaseworkParameters(before,after,outer,actual,parameterScope!,input.text);
  if(!text)return {kind:'clarify',execution:'local-parameters',
    text:'В сохранённой сборке не удалось подтвердить запрошенное изменение. Уточните деталь или размер.'};
  const restored = restoredSeatBay && [
    'Восстановил сиденье, встроенную подсветку и крючки по исходному фото.',
    restoredSeatBay.photographedWidth && Math.abs(actual[0]-restoredSeatBay.photographedWidth)>actual[0]*.01 &&
      `Сохранил согласованную ширину ${roundMm(actual[0])} мм. По фото при заданной высоте она оценивается примерно в ${restoredSeatBay.photographedWidth} мм.`,
  ].filter(Boolean).join('\n');
  if(restoredSeatBay&&(!after.solids?.some(part=>part.role==='seat')||lights(after).length!==1||
    after.solids.filter(part=>/крючок|\bhook\b/iu.test(part.name)).length!==restoredSeatBay.hooks))
    return {kind:'clarify',execution:'fast-casework',text:'На правой секции не удалось подтвердить единое крепление крючков и подсветки. Покажите опорную стенку ниши крупнее.'};
  const receipts:string[]=[];
  if(keepLights&&literal.pocket&&!pocketOpening(before,savedBlock.id)){
    const header=after.panels.find(part=>part.moduleId===savedBlock.id&&part.name==='Верхний откос кармана');
    const old=(before.solids??[]).find(part=>part.moduleId===savedBlock.id&&part.role==='lighting');
    const fitted=old&&(after.solids??[]).find(part=>part.id===old.id);
    if(header&&fitted&&Math.abs(fitted.max[1]-header.min[1])<.01&&old&&Math.abs(fitted.max[1]-old.max[1])>.01&&
      [0,2].every(axis=>fitted.min[axis]>=header.min[axis]-.01&&fitted.max[axis]<=header.max[axis]+.01))
      receipts.push('Сохранённый светильник установлен под верхним откосом кармана.');
  }
  if(savedModule&&targets?.fronts.some(front=>front.continuousPair)){
    const depthAxis=turned?0:2;
    const depth=roundMm(actual[depthAxis]), prior=roundMm(outer[depthAxis]);
    const authoredDepth=!nominalDepth(base.brief)?requestedProductDimensions(base.brief,input.current.name).envelope.depth??
      explicitEnvelope(base.brief).depth:undefined;
    if(depth!==prior&&authoredDepth!==undefined&&Math.abs(depth-authoredDepth)>.05)
      return {kind:'clarify',execution:'local-parameters',
        text:`С накладными ручками по фото общая глубина получится ${depth} мм. Вы задали ${authoredDepth} мм. Какую глубину готового шкафа согласовать?`};
    if(depth!==prior)receipts.push(`С ручками общая глубина — ${depth} мм.`);
    const outstanding={...topology,
      fronts:topology.fronts.filter(request=>!targets!.fronts.some(edit=>(edit.requestedFrom??edit.from)===request.from&&edit.to===request.to)),
      fixtures:targets.fixtures.length?[]:topology.fixtures,shoe:topology.shoe&&!targets.shoe.length};
    const matched=describeExistingCasework(after,savedModule,savedBlock.bbox,outstanding,false,input.text);
    if(!matched.countConflict&&matched.rows.length)receipts.push(matched.rows.join(' '));
  }
  const proposal: Extract<WebTurnResult,{kind:'propose'}> = {
    kind: 'propose',
    execution: observed ? 'fast-casework' : 'local-parameters',
    caseworkSource: source,
    preservedEnvelope: sameSize(outer, actual),
    spec: result.spec,
    text: [text,...receipts,...(restored?[restored]:[])].join('\n'),
  };
  if(hookChange?.kind==='depth') {
    if(literal.pocket&&hookChange.continuedLining)
      return {...proposal,text:proposal.text+'\n'+hookPlaneReport(hookChange)};
    return askHookPlane(before,after,savedBlock.id,input.text,hookChange,proposal);
  }
  return proposal;
}
