import { applyObservedDrawerSketch, drawerTopSketchNote, readConstructionInstructions } from './construction-evidence.js';
import { applyDimensionCorrections, readDimensionCorrections, type DimensionChange } from './dimension-review-edits.js';
import type { DimensionReviewDraft } from './dimension-review-types.js';

type Mount = NonNullable<ReturnType<typeof readConstructionInstructions>['mounting']>;
const supportNames = { wall:'Подвесной корпус', floor:'Корпус на полу', plinth:'Корпус на цоколе', legs:'Корпус на ножках' };
const chosenGripBasis = 'Способ открывания выбран в карточке.';
const supportPhrase = /^(?:(?:шкаф|корпус|тумба|комод|изделие)\s*[-—:]?\s*)?(?:подвес(?:н\p{L}*)?|навесн\p{L}*|напольн\p{L}*|(?:стоит\s+)?на\s+(?:полу|ножках|(?:заглубл[её]нном\s+)?цоколе))(?:\s+(?:шкаф|корпус|тумба|комод))?(?:\s+(?:над\s+полом|зазор\s+от\s+пола)\s+\d+(?:[.,]\d+)?\s*(?:мм|см|м))?$/iu;
const grips = {
  push:/^(?:(?:все\s+)?ящик\p{L}*\s*[-—:]?\s*)?(?:открыва\p{L}*\s+)?(?:от\s+)?нажати\p{L}*$|^(?:push[- ]to[- ]open|tip[- ]on)$/iu,
  'face-groove':/^(?:(?:у|на|для)\s+ящик\p{L}*\s+)?(?:замкнут\p{L}*\s+)?лицев\p{L}*\s+паз(?:\s+(?:у|на|для)\s+ящик\p{L}*)?$/iu,
  'edge-open':/^(?:(?:на|для)\s+ящик\p{L}*\s+)?(?:верхн\p{L}*\s+(?:захват|выборк)\p{L}*|(?:захват|выборк\p{L}*)\s+по\s+верхн\p{L}*\s+кромк\p{L}*)$/iu,
} as const;

/** Resolve choices offered for one cabinet on its open card, without reinterpreting the source photo. */
export function choosePhotoConstruction(draft: DimensionReviewDraft, text: string) {
  const prior = draft.snapshot;
  if (prior.kind !== 'casework' || !prior.perception?.cabinet || prior.layout.blocks.length !== 1 ||
      /[?？]|(?:^|\s)(?:или|возможно|если|не)(?:\s|$)/iu.test(text)) return;
  const layout=applyObservedDrawerSketch(prior.layout,prior.perception,prior.brief,prior.notes);
  const block = layout.blocks[0];
  const offeredGrips = new Set([drawerTopSketchNote,chosenGripBasis]);
  const offered = block.faces.some(face => face.kind === 'drawer' && offeredGrips.has(face.pull?.basis??''));
  const numeric: DimensionChange[] = [];
  let mounting: Mount | undefined, grip: 'push' | 'face-groove' | 'edge-open' | undefined;
  const clauses = text.trim().replace(/[.!]+$/u,'').split(/[;\n]|[.,](?!\d)|\s+и\s+(?=(?:ширин|высот|глубин|ящик|корпус|шкаф))/iu).map(part => part.trim()).filter(Boolean);
  for (const clause of clauses) {
    const clean = clause.replace(/^(?:да|выбираю|сделай(?:те)?|пусть будет|оставь(?:те)?|нужен|нужны)\s+/iu,'').trim();
    if (/^(?:да|подтверждаю|остальное без изменений)$/iu.test(clean)) continue;
    const candidate = offered && (Object.keys(grips) as (keyof typeof grips)[]).find(kind => grips[kind].test(clean));
    if (candidate && !grip) { grip = candidate; continue; }
    // An unrecognized second operation must remain available to the normal chat interpreter.
    if (!mounting && supportPhrase.test(clean)) {
      const parsed = readConstructionInstructions(clean).mounting;
      mounting = parsed ?? {support:/подвес|навес/iu.test(clean)?'wall':/ножках/iu.test(clean)?'legs':/цоколе/iu.test(clean)?'plinth':'floor'};
      continue;
    }
    if (mounting && /^(?:над\s+полом|зазор\s+от\s+пола)\s+\d+(?:[.,]\d+)?\s*(?:мм|см|м)$/iu.test(clean)) {
      const parsed = readConstructionInstructions('Подвесной корпус. '+clean).mounting;
      if (parsed?.floorElevationMm === undefined) return;
      mounting.floorElevationMm = parsed.floorElevationMm;
      continue;
    }
    const edits = readDimensionCorrections(clause,draft.groups);
    if (!edits || edits.some(edit => numeric.some(old => old.id === edit.id))) return;
    numeric.push(...edits);
  }
  if (!mounting && !grip) return;
  const snapshot = structuredClone({...prior,layout}), revised = snapshot.layout.blocks[0], messages: string[] = [];
  if (mounting) {
    revised.mounting = { ...revised.mounting, ...mounting, evidence:'brief', basis:'Способ опоры выбран в карточке.' };
    messages.push(supportNames[mounting.support]+(mounting.floorElevationMm === undefined?'':', отметка низа от пола '+mounting.floorElevationMm+' мм')+'.');
  }
  if (grip) {
    for (const face of revised.faces) if (face.kind === 'drawer' && offeredGrips.has(face.pull?.basis??''))
      face.pull = grip === 'push' ? {kind:'push',evidence:'brief',basis:chosenGripBasis} : {kind:'recessed',form:'recess',evidence:'brief',basis:chosenGripBasis,milling:grip,
        ...(grip === 'edge-open' && {openEdge:'top' as const})};
    messages.push(grip==='push'?'У предложенных ящиков выбрано открывание нажатием.':
      grip==='face-groove'?'У предложенных ящиков выбран лицевой паз.':'У предложенных ящиков выбран захват по верхней кромке.');
  }
  snapshot.brief += '\n'+messages.join(' ');
  if(snapshot.perception?.constructionUncertainty)snapshot.perception.constructionUncertainty = snapshot.perception.constructionUncertainty.filter(note =>
    !(mounting && /способ опоры|тип опоры|уточните монтаж/iu.test(note)) && !(grip && note === drawerTopSketchNote));
  const groups = numeric.length ? applyDimensionCorrections(draft.groups,numeric) : draft.groups;
  return {draft:{groups,snapshot},message:messages.join(' ')+' Подтвердите обновлённое предложение.'};
}
