import { applyConstructionInstructions, readConstructionInstructions } from './construction-evidence.js';
import { readCaseworkFeedback } from './casework-feedback.js';
import { refineCaseworkCornerProfile } from './fast-appearance-corners.js';
import { explicitEnvelope } from './dimensions.js';
import { isProviderError } from './model-limit.js';
import { requestedProductDimensions } from './reference-measurements.js';
import { asksForInformation } from './reference-context.js';
import { compileFastCasework, type CaseworkInput } from './fast-casework.js';
import { refineConstructionDetails } from './fast-appearance.js';
import { hasSpecifiedHookCount } from './fast-appearance-hooks.js';
import type { SourceNote } from './reference-context.js';
import type { FastPerception } from './fast-perception.js';
import type { WebTurnInput, WebTurnResult } from './planner.js';
import { compileScene } from './scene.js';
import { modelError, type Module, type Scene, type Vec3 } from './spec.js';
import { isDeepStrictEqual } from 'node:util';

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
  if (
    !text.trim() ||
    asksForInformation(text) ||
    (/[?？]\s*$/u.test(text) && !/(?:исправ|сдела|передела|поменя|увелич|уменьш|добав|замени|поправ|измени)/iu.test(text)) ||
    /^(?:покажи список|открой|закрой)(?!\p{L})/iu.test(text.trim()) ||
    (/^(?:каки[ем]|кака[яю]|како[ей]|как|где|сколько)(?!\p{L})/iu.test(text.trim()) &&
      !/(?:исправь|переделай|сделай|измени|замени|построй|добавь|убери)/iu.test(text)) ||
    /(?:нов(?:ый|ую|ое)|друг(?:ой|ую|ое))\s+(?:шкаф|комод|тумб|издели)|перекрас|замени\s+материал/iu.test(text)
  )
    return false;
  if (numericFeature(text)) return true;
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
  return requestsCaseworkConstruction(text) || !!singleOuterEdit(text);
}

function numericFeature(text: string) {
  const normalized = text.toLowerCase().replaceAll('ё', 'е').trim();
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
  return { kind: match[1].startsWith('радиус') ? 'radius' : /просвет|отметк/u.test(match[1]) ? 'gap' : 'pocket', mm };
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
) {
  const output = structuredClone(base),
    target = output.blocks[0],
    newBlock = observation.blocks[0];
  const transform = (b: Box) => mapBox(b, newBlock.bbox, target.bbox);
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
      opening: transform(p.opening),
      wallFront: p.wallFront && transform(p.wallFront),
      back: p.back && transform(p.back),
    }));
  if (what.pocket || what.hooks) {
    const observed = observation.accessories
      .filter((a) => a.parentId === newBlock.id)
      .map((a) => ({ ...a, bbox: transform(a.bbox) }));
    // Preserve accessory identities and their agreed stock. Only fill in the
    // newly observed depth relationships on the parts of the pocket.
    for (const a of output.accessories.filter((a) => a.parentId === target.id)) {
      if (!what.pocket && a.kind !== 'hooks') continue;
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
        a.count = same.count;
      }
      if (same.depthMm !== undefined) {
        a.depthMm = same.depthMm;
        a.depthQuote = same.depthQuote;
      }
    }
    for (const a of observed.filter(
      (a) => a.kind === 'hooks' || (what.pocket && (a.kind === 'seat' || a.kind === 'light')),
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

const extents = (scene: Scene) => scene.bounds.max.map((n, i) => n - scene.bounds.min[i]) as Vec3;
const mechanisms = (scene: Scene) =>
  scene.motions
    ?.map((m) => m.kind)
    .sort()
    .join('|') ?? '';
const sameSize = (a: Vec3, b: Vec3) => a.every((v, i) => Math.abs(v - b[i]) <= 0.11);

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
  const base = input.caseworkSource;
  if (!input.current || !base || base.layout.blocks.length !== 1) return;
  const sizeOnly = singleOuterEdit(input.text);
  if (!sizeOnly && !requestsCaseworkConstruction(input.text)) return;
  // A request for a different interior or a particular indexed item should go
  // through scoped CAD editing instead of silently changing every facade.
  if (
    /(?:добавь|убери|замени)\s+(?:ещ[её]\s+)?(?:\d+\s+)?(?:ящик|двер|створк|секци)|(?:только|лишь)\s+(?:лев|прав|верхн|нижн)\p{L}*\s+(?:двер|створк|ящик)/iu.test(
      input.text,
    )
  )
    return;
  const before = compileScene(input.current),
    outer = extents(before);
  const parameter = numericFeature(input.text);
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
  // An explicit fabrication instruction can be applied to frozen evidence.
  // Ask vision once when the request needs the original reference or a new view.
  const compare = /референс|фото|снимк|изображен|по\s+вид|как\s+нарисовано/iu.test(input.text);
  const literal = readConstructionInstructions(input.text);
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
  const examine =
    !parameter && !locallyCovered &&
    input.images.length > 0 &&
    (compare ||
      full ||
      (what.pocket && !base.layout.blocks[0].pockets?.length) ||
      input.images.some((im) => im.source !== 'project'));
  if (
    !examine &&
    !parameter &&
    !sizeOnly &&
    !locallyCovered &&
    !removePulls &&
    !literal.pulls.length &&
    !literal.mounting &&
    !literal.pocket &&
    !literal.frontCorners
  )
    return;
  let layout = savedLayout,
    observed = false;
  if (examine) {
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
      layout = projectDetails(layout, observation, what, base.brief + '\n' + input.text, base.notes ?? []);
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
  if (!what.pocket) {
    edited.pockets = saved.pockets;
    layout.accessories = untouched.accessories;
  }
  if (!what.pulls) edited.faces = saved.faces;
  if(functionalGrip)applyReachableDrawerPulls(edited);
  if(requestedRadius!==undefined && existingCorners && edited.frontCorners?.kind==='front-to-side'){
    Object.assign(edited.frontCorners,{radiusMm:requestedRadius,evidence:'brief',quote:input.text.slice(0,180)});
  }
  if(measuredCorners && feedback.direction && edited.frontCorners){
    // A new comparison explicitly supersedes a previously chosen numerical radius.
    delete edited.frontCorners.radiusMm;
    delete edited.frontCorners.quote;
    edited.frontCorners.evidence='visual';
  }
  if (removePulls) {
    const drawerOnly = /ящик/iu.test(input.text) && !/створк|двер/iu.test(input.text);
    const doorOnly = /створк|двер/iu.test(input.text) && !/ящик/iu.test(input.text);
    for (const f of edited.faces) {
      if ((drawerOnly && f.kind !== 'drawer') || (doorOnly && f.kind !== 'door' && f.kind !== 'mirror')) continue;
      if (f.pull && ['edge', 'knob', 'bar'].includes(f.pull.kind)) delete f.pull;
    }
  }
  if (original?.source === 'project' && original.data && (what.pulls || what.hooks || what.pocket))
    layout = await refineConstructionDetails(layout, Buffer.from(original.data, 'base64'), {
      pulls: what.pulls,
      hooks: observed && (what.pocket || what.hooks),
      brief: base.brief + '\n' + input.text,
      notes: base.notes,
    });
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
  const requestText = 'Габариты изделия ' + expected.join(' × ') + ' мм.';
  const brief = base.brief.trim() + '\n' + input.text.trim();
  let source: CaseworkInput = { ...base, brief, requestText, layout };
  input.onActivity?.({ stage: 'validation', title: 'Проверяю сечения, открывание и габариты редакции' });
  let recovery: string | undefined;
  let result: ReturnType<typeof compileFastCasework>;
  try {
    result = compileFastCasework(source);
    if (literal.pocket && !result.spec.panels.some(part => part.name === 'Передняя стенка кармана'))
      throw modelError('MODEL_INVALID', 'Ниша — не удалось совместить заданный карман с открытым отсеком.');
  } catch (error) {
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
    source={...source,layout:fixed};
    result=compileFastCasework(source);
    if (!result.spec.panels.some(part => part.name === 'Передняя стенка кармана')) throw error;
    recovery='Проём кармана согласован с границами сохранённого отсека и положением сиденья.';
  }
  const after = compileScene(result.spec),
    actual = extents(after);
  if(feedback.direction && existingCorners && what.corners){
    const next=result.spec.modules.find(module=>module.frontCorners)?.frontCorners;
    const sign=feedback.direction==='larger'?1:-1;
    if(!next || cornerSides(existingCorners).some(side=>sign*(radiusOn(next,side)-radiusOn(existingCorners,side))<.005)){
      const sizes=cornerSides(existingCorners).map(side=>radiusOn(existingCorners,side));
      return {kind:'clarify',execution:observed?'fast-casework':'local-parameters',
        text:'Текущий радиус '+[...new Set(sizes)].join(' / ')+' мм. По границам видимой щеки дальнейшее изменение в эту сторону не подтверждается. Какой радиус задать в миллиметрах?'};
    }
  }
  if (
    !sameSize(actual, turned ? [expected[2], expected[1], expected[0]] : expected) ||
    mechanisms(before) !== mechanisms(after)
  )
    throw modelError(
      'MODEL_INVALID',
      'При проверке конструктивной правки изменились наружный габарит или число подвижных фасадов.',
    );
  if (isDeepStrictEqual(before, after))
    return {
      kind: 'answer',
      execution: observed ? 'fast-casework' : 'local-parameters',
      text: full
        ? 'При сравнении с исходным видом не удалось уверенно выделить другую конструкцию. Обозначьте участок, который нужно изменить.'
        : 'Проверил текущую редакцию. Запрошенная операция уже отражена в геометрии.',
    };
  return {
    kind: 'propose',
    execution: observed ? 'fast-casework' : 'local-parameters',
    caseworkSource: source,
    preservedEnvelope: sameSize(outer, actual),
    spec: result.spec,
    text: [recovery ?? (examine && !observed ? 'Использовал сохранённую разметку исходного фото и конструкцию, указанную в поправке.' : undefined),
      result.text].filter(Boolean).join('\n'),
  };
}
