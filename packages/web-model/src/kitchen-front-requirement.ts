import type { KitchenOverview, KitchenRun } from './kitchen-layout.js';
import type { SourceNote } from './reference-context.js';

type TechnicalNote = { role: SourceNote['role']; requirements: readonly string[] };
type LowerRunPlan = Pick<KitchenOverview['plans'][number], 'kind'>;
type Cabinet = KitchenRun['modules'][number];
type Section = NonNullable<Cabinet['zones']>[number] | Cabinet;

export type KitchenFrontRequirement = { scope: 'lower'; style: 'frame' };

const frameAssumption = 'Рамочный вид нижних фасадов показан эскизной фрезеровкой. Профиль уточнить перед изготовлением.';
const card = /^(?:по тз|тз|техкарта|техническая карточка|карточка\s+(?:тз|комплектации)|спецификация)\s*[:—–-]/u;
const lowerCabinet = 'нижн\\p{L}*\\s+(?:ярус|ряд|уровень|уровн|тумб|шкаф|модул)\\p{L}*';
const facade = '(?:фасад\\p{L}*|створк\\p{L}*|дверц\\p{L}*|двер(?:ь|и|ей|ью|ям|ями|ях))';
const lowerTier = new RegExp(`(?<!\\p{L})(?:${lowerCabinet}|нижн\\p{L}*\\s+${facade})(?!\\p{L})`, 'u');
const otherTier = /(?<!\p{L})(?:верхн\p{L}*\s+(?:ярус|ряд|уров|шкаф|фасад)\p{L}*|остров\p{L}*|пенал\p{L}*|антресол\p{L}*)(?!\p{L})/u;
const predicate = `(?:\\s+(?:для\\s+)?${lowerCabinet})?(?:\\s+(?:должн\\p{L}*|быть|буд\\p{L}*|нужн\\p{L}*|сделать|выполн\\p{L}*|предусмотр\\p{L}*)){0,4}(?:\\s+|\\s*[:—–-]\\s*)`;
const adjectives = '(?:(?:матов|сатинов|бел|эмалир|крашен|окрашен|деревян|глух|филенчат|нижн)\\p{L}*\\s+){0,2}';
const framed = new RegExp(`(?<!\\p{L})(?:рамочн\\p{L}*\\s+${adjectives}${facade}|${facade}${predicate}рамочн\\p{L}*)(?!\\p{L})`, 'u');
const flat = '(?:гладк|плоск)\\p{L}*';
const smoothFront = new RegExp(`(?<!\\p{L})(?:${flat}\\s+${adjectives}${facade}|${facade}${predicate}${flat})(?!\\p{L})`, 'u');
const rejectsFrame = /(?<!\p{L})(?:без\s+(?:рам\p{L}*|фрезеровк\p{L}*)|не\s+(?:\p{L}+\s+){0,2}рамочн\p{L}*)(?!\p{L})/u;
const narrower = /(?<!\p{L})(?:кроме|только\s+для|лишь\s+для|(?:лев|прав)\p{L}*\s+нижн\p{L}*|нижн\p{L}*\s+(?:лев|прав)\p{L}*|нижн\p{L}*\s+ряд\p{L}*\s+(?:слева|справа|у\s+окна|под\s+окном))(?!\p{L})/u;
const tentative = /(?<!\p{L})(?:если|например|возможно|похоже|судя|можно\s+ли|вариант\s+с)(?!\p{L})|[?]/u;

function normalized(text: string) {
  return text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').trim();
}

function namedRequirements(text: string) {
  const clauses = normalized(text).split(/[\n;!]+|(?<!\d)\.(?!\d)|,(?=\s*(?:верхн|нижн)\p{L}*\s+(?:ярус|ряд)\p{L}*\s*[:—–-]|\s*(?:остров|пенал|антресол)\p{L}*\s*[:—–-])/u);
  let frame = false;
  let conflict = false;
  for (const part of clauses) {
    if (!lowerTier.test(part)) continue;
    const hasFrame = framed.test(part);
    if (hasFrame && narrower.test(part)) {
      conflict = true;
      continue;
    }
    if (otherTier.test(part) || tentative.test(part) || /^(?:на|по) (?:фото|снимк\p{L}*|картинк\p{L}*)/u.test(part.trim())) continue;
    if (smoothFront.test(part) || rejectsFrame.test(part)) conflict = true;
    else if (hasFrame) frame = true;
  }
  return { frame, conflict };
}

export function requiredKitchenFront(userText: string, notes: readonly TechnicalNote[] = []): KitchenFrontRequirement | undefined {
  const written = namedRequirements(userText);
  if (written.conflict) return;
  const technical = notes.flatMap(note => note.requirements.filter(requirement =>
    note.role === 'specification' || note.role === 'mixed' && card.test(normalized(requirement)))).map(namedRequirements);
  if (written.frame || (technical.some(entry => entry.frame) && !technical.some(entry => entry.conflict)))
    return { scope: 'lower', style: 'frame' };
}

export function signedLowerKitchenEnamel(userText:string,notes:readonly TechnicalNote[]):boolean {
  const documents=[userText,...notes.filter(note=>note.role==='specification').map(note=>note.requirements.join('\n'))];
  return documents.some(text=>{
    let lower=false;
    for(const row of normalized(text).split(/[\n;]+/u)){
      if(lowerTier.test(row)&&!otherTier.test(row))lower=true;
      else if(otherTier.test(row)||/^\s*(?:корпус|столешниц|подоконник|наполнени)/u.test(row))lower=false;
      if(lower&&/матов\p{L}*\s+эмал/iu.test(row)&&!/(?:не|без)\s+матов/iu.test(row))return true;
    }
    return false;
  });
}

function hasEditableFront(section: Section) {
  const name = normalized(section.name);
  return section.kind !== 'open' && section.kind !== 'appliance' && !section.glass &&
    section.front !== 'glass' && section.front !== 'lift' && !otherTier.test(name) && !smoothFront.test(name);
}

export function applyKitchenFrontRequirement<T extends KitchenRun>(run: T, plan: LowerRunPlan,
  requirement?: KitchenFrontRequirement): { run: T; assumption?: string } {
  if (requirement?.scope !== 'lower' || plan.kind !== 'lower') return { run };
  let framedCount = 0;
  const modules = run.modules.map(module => {
    if (otherTier.test(normalized(module.name))) return module;
    if (!module.zones) {
      if (!hasEditableFront(module)) return module;
      framedCount++;
      return module.front === requirement.style ? module : { ...module, front: requirement.style };
    }
    const zones = module.zones.map(zone => {
      // A separate zone can have its own explicit surface or inherit glazing/lift from the cabinet.
      if (!hasEditableFront(zone) || zone.front === 'slab' || (!zone.front && (module.front === 'lift' || module.front === 'glass'))) return zone;
      framedCount++;
      return zone.front === requirement.style ? zone : { ...zone, front: requirement.style };
    });
    return zones.some((zone, index) => zone !== module.zones![index]) ? { ...module, zones } : module;
  });
  if (!framedCount) return { run };
  const assumptions = run.assumptions ?? [];
  const addNote = assumptions.length < 20 && !assumptions.includes(frameAssumption);
  const changed = modules.some((module, index) => module !== run.modules[index]);
  return {
    run: addNote || changed ? { ...run, modules, assumptions: addNote ? [...assumptions, frameAssumption] : run.assumptions } : run,
    assumption: frameAssumption,
  };
}
