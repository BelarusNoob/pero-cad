import type { z } from 'zod';
import {
  kitchenModuleSchema, kitchenRunDefaults, type KitchenOverview, type KitchenRun,
} from './kitchen-layout.js';
import { material } from './spec.js';

type KitchenModule = KitchenRun['modules'][number];
type Cabinet = z.input<typeof kitchenModuleSchema>;
type Equipment = NonNullable<Cabinet['equipment']>;
type EquipmentKind = Equipment['kind'];
type Zone = NonNullable<Cabinet['zones']>[number];
type Dimensions = Pick<Equipment, 'width' | 'height' | 'depth'>;

export type KitchenSlot = Omit<Cabinet, 'kind' | 'zones'> & {
  kind?: Cabinet['kind'];
  form?: 'standard' | 'detailed' | 'stacked';
  purpose: string;
  overlayPull?: boolean;
};
export type KitchenSlotPlan = Pick<KitchenOverview['plans'][number], 'kind' | 'height' | 'depth'> &
  Pick<KitchenRun, 'plinth' | 'worktop' | 'finishes' | 'assumptions'>;

const equipmentWords: Record<EquipmentKind, string> = {
  'compact-device': 'компактн\\p{L}* (?:встроенн\\p{L}* )?прибор\\p{L}*|compact appliance',
  sink: 'мойк\\p{L}*|раковин\\p{L}*|sink',
  cooktop: 'варочн\\p{L}*(?: (?:панел|поверхност)\\p{L}*)?|cook[ -]?top|hob',
  oven: 'духовк\\p{L}*|духов\\p{L}* шкаф\\p{L}*|духов\\p{L}* печ\\p{L}*|oven',
  microwave: 'микроволнов\\p{L}*|свч|microwave',
  dishwasher: 'посудомойк\\p{L}*|посудомоеч\\p{L}*(?: машин\\p{L}*)?|пмм|dishwasher',
  refrigerator: 'холодильник\\p{L}*|рефрижератор\\p{L}*|refrigerator|fridge',
  'coffee-machine': 'кофе[ -]?(?:машин|варк)\\p{L}*|coffee[ -]?(?:machine|maker)',
};
const equipmentKinds = Object.keys(equipmentWords) as EquipmentKind[];
const words = (value: string, flags = 'u') => new RegExp(`(?<![\\p{L}\\p{N}_])(?:${value})(?![\\p{L}\\p{N}_])`, flags);
const naturalText = (value: string) => value.normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё', 'е').trim();
const lines = (value: string) => naturalText(value).split(/[;\r\n]+/u).map(line => line.replace(/^\s*(?:[-•*]\s*|\d+[.)]\s*)?/u, ''));
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const dimensionWords = { width: 'ширин\\p{L}*|width', height: 'высот\\p{L}*|height', depth: 'глубин\\p{L}*|depth' };
const dimensionNames = ['width', 'height', 'depth'] as const;
const explicitOpening = words('вырез\\p{L}*|отверсти\\p{L}*|паз\\p{L}*|фрезеров\\p{L}*|cut[ -]?out|drill\\p{L}*');
const liftWords = words('подъемн\\p{L}* (?:фасад|створк|дверц)\\p{L}*|lift[ -]?up');
const movingShelf = words('(?:выдвижн|выкатн)\\p{L}* (?:полк|секци|блок|лоток)\\p{L}*|pull[ -]?out (?:shelf|tray)');
const stationaryShelf = words('(?:стационарн|неподвижн)\\p{L}* полк\\p{L}*');
const tallWords = words('пенал\\p{L}*|колонн\\p{L}*|tall (?:cabinet|unit)');
const lowerPosition = words('нижн\\p{L}* (?:част|зон|ярус|уров)\\p{L}*|внизу');
const upperPosition = words('верхн\\p{L}* (?:част|зон|ярус|уров|ниш)\\p{L}*|наверху');
const excludedBefore = words('без|вместо');
const excludedAfter = /^\s+(?:не (?:нужн|треб|устанавл)|отсутств)/u;

function equipmentMentions(text: string, kind: EquipmentKind) {
  return [...text.matchAll(words(equipmentWords[kind], 'gu'))].map(m => {
    const before = text.slice(0, m.index).split(/[.!?;\n,]/u).at(-1) ?? '';
    const after = text.slice(m.index + m[0].length);
    const neighbor = /(?:рядом с[о]?|слева от|справа от|возле|около|напротив|отдельно от)\s+(?:\p{L}+\s+){0,2}$/u.exec(before);
    return { neighboring: Boolean(neighbor), excluded: excludedBefore.test(before.trimEnd().split(/\s+/u).slice(-3).join(' ')) || excludedAfter.test(after) };
  });
}

export function mentionedKitchenEquipment(text: string) {
  const normalized = naturalText(text);
  return equipmentKinds.filter(kind => equipmentMentions(normalized, kind).some(m => !m.neighboring && !m.excluded));
}

function slotSources(slot: KitchenSlot, brief: string) {
  const sources = lines(brief);
  const assignment = new RegExp(`^(?:«)?(?:${escape(naturalText(slot.name))}|${escape(naturalText(slot.id))})(?:»)?\\s*(?::|[–—]| - )\\s*(.+)$`, 'u');
  return { sources, local: sources.flatMap(line => assignment.exec(line)?.[1] ?? []) };
}

function deviceHeading(kind: EquipmentKind) {
  return new RegExp(`^(?:(?:габарит\\p{L}*|размер\\p{L}*)\\s+)?(?:${equipmentWords[kind]})(?![\\p{L}\\p{N}_])`, 'u');
}

function knownEquipmentDimensions(sources: string[], kind: EquipmentKind): Dimensions | undefined {
  const namedDevice = deviceHeading(kind);
  const measurements: Dimensions = {};
  function record(key: typeof dimensionNames[number], raw: string, units: string) {
    const number = Number(raw.replace(',', '.')) * (['см', 'cm'].includes(units) ? 10 : 1);
    if (!Number.isFinite(number) || number <= 0) return false;
    if (measurements[key] !== undefined && measurements[key] !== number) return false;
    measurements[key] = number;
    return true;
  }
  for (const part of sources) {
    const heading = namedDevice.exec(part);
    if (!heading || mentionedKitchenEquipment(part).length !== 1) continue;
    const body = part.slice(heading[0].length).split(words('вырез\\p{L}*|ниш\\p{L}*|шкаф\\p{L}*|корпус\\p{L}*|cut[ -]?out|cabinet'))[0];
    for (const key of dimensionNames) {
      const field = new RegExp(`${words(dimensionWords[key]).source}\\s*(?:[:=–—-]\\s*)?(\\d+(?:[.,]\\d+)?)\\s*(мм|mm|см|cm)(?!\\p{L})`, 'gu');
      for (const match of body.matchAll(field)) if (!record(key, match[1], match[2])) return;
    }
    const triple = words('(?:ш|w|ширина)\\s*[xх×]\\s*(?:(в|h|высота)\\s*[xх×]\\s*(?:г|d|глубина)|(?:г|d|глубина)\\s*[xх×]\\s*(?:в|h|высота))').exec(body);
    const values = triple && /^(?:[)\]:=–—-]\s*)*\s*(\d+(?:[.,]\d+)?)\s*[xх×]\s*(\d+(?:[.,]\d+)?)\s*[xх×]\s*(\d+(?:[.,]\d+)?)\s*(мм|mm|см|cm)(?!\p{L})/u.exec(body.slice(triple.index + triple[0].length));
    if (triple && values) {
      const second = triple[1] ? 'height' : 'depth';
      if (!record('width', values[1], values[4]) || !record(second, values[2], values[4]) ||
          !record(second === 'height' ? 'depth' : 'height', values[3], values[4])) return;
    }
  }
  return measurements;
}

function standardKind(text: string): Cabinet['kind'] | undefined {
  if (words('выдвижн\\p{L}* (?:высок\\p{L}* )?колонн\\p{L}*|tall pull[ -]?out').test(text)) return 'pullout';
  const candidates: [Cabinet['kind'], RegExp][] = [
    ['drawers', words('ящик\\p{L}*|drawers?')],
    ['open', words('открыт\\p{L}* (?:полк|секци|стеллаж)\\p{L}*|open shelving')],
    ['doors', words('глух\\p{L}* (?:пенал|шкаф|фасад)\\p{L}*|распашн\\p{L}*|створк\\p{L}*|дверц\\p{L}*')],
  ];
  const kinds = candidates.filter(([, pattern]) => pattern.test(text));
  return kinds.length === 1 ? kinds[0][0] : undefined;
}

const countWords: Record<string, number> = { один: 1, одна: 1, одну: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5, шесть: 6 };
function standardCounts(text: string) {
  const result: Pick<Cabinet, 'drawers' | 'doors' | 'shelves'> = {};
  const objects = { drawers: 'ящик\\p{L}*', doors: '(?:дверц|створк|фасад)\\p{L}*', shelves: 'полк\\p{L}*' };
  const number = `(?:\\d+|${Object.keys(countWords).join('|')})`;
  for (const key of ['drawers', 'doors', 'shelves'] as const) {
    const object = `(?: (?:выдвижн|внутренн|распашн|глух|стационарн)\\p{L}*)? +${objects[key]}`;
    if (words(`${number} *(?:[–—-]|или) *${number}${object}`).test(text)) return;
    const amounts = [...text.matchAll(words(`(${number})${object}`, 'gu'))].map(match => countWords[match[1]] ?? Number(match[1]));
    if (new Set(amounts).size > 1) return;
    if (amounts.length) result[key] = amounts[0];
  }
  return result;
}

function overlayHandle(cabinet: Cabinet): Cabinet['handle'] {
  const defaultDoors = cabinet.kind === 'pullout' ? 1 : cabinet.width >= 700 ? 2 : 1;
  const length = Math.min(128, Math.floor(cabinet.width / (cabinet.doors ?? defaultDoors) - 24));
  if (length < 45) return;
  return { length, centers: Math.max(24, length - 32), projection: 24, barDiameter: 10, postDiameter: 10, materialId: 'metal-stainless' };
}

const applianceOpeningHeight = { oven: 650, microwave: 490, 'compact-device': 490, dishwasher: 850, refrigerator: 1900, 'coffee-machine': 520 };

export function resolveKitchenSlot(slot: KitchenSlot, plan: KitchenSlotPlan, sourceBrief: string): {
  module: KitchenModule; assumptions: string[];
} | undefined {
  const { kind: slotKind, form, overlayPull, purpose, ...base } = slot;
  if (form === 'detailed') return;
  const { sources, local } = slotSources(slot, sourceBrief);
  const localText = [naturalText(base.name), naturalText(purpose), ...local].join('\n');
  const mentioned = mentionedKitchenEquipment(localText);
  const declared = base.equipment?.kind ?? (slotKind === 'sink' ? 'sink' : undefined);
  if (mentioned.length > 1 || (declared && mentioned.length && declared !== mentioned[0])) return;
  const equipmentKind = declared ?? mentioned[0];
  const headedSources = equipmentKind ? sources.filter(part => deviceHeading(equipmentKind).test(part) &&
    mentionedKitchenEquipment(part).every(kind => kind === equipmentKind)) : [];
  const text = [localText, ...headedSources].join('\n');
  if (equipmentKind && equipmentMentions(text, equipmentKind).some(m => !m.neighboring && m.excluded)) return;
  const totalHeight = base.height ?? plan.height ?? kitchenRunDefaults[plan.kind].height;
  const tall = totalHeight >= 1400 && (plan.kind === 'tall' || tallWords.test(text));
  const liftPlacement = equipmentKind && new RegExp(`${liftWords.source}[^.;\\n]{0,44}${words('над|выше').source}[^.;\\n]{0,56}${words(equipmentWords[equipmentKind]).source}`, 'u');
  const aboveDevice = liftPlacement && [...sources, ...(plan.assumptions ?? []).map(naturalText)].some(line => liftPlacement.test(line));
  const lift = base.front === 'lift' || (!base.front && (liftWords.test(text) || aboveDevice));
  const assumptions: string[] = [];

  function finish(cabinet: Cabinet, addOverlay = false) {
    const handle = cabinet.handle ?? (addOverlay && overlayPull && cabinet.front !== 'glass' ? overlayHandle(cabinet) : undefined);
    const result = kitchenModuleSchema.safeParse({ ...cabinet, handle });
    if (!result.success || (addOverlay && overlayPull && !handle && cabinet.front !== 'glass')) return;
    if (handle && !cabinet.handle) assumptions.push('Размеры накладных ручек приняты для эскиза. Сверить межосевое расстояние перед присадкой.');
    return { module: result.data, assumptions: assumptions.map(note => note.slice(0, 300)) };
  }

  if (!equipmentKind) {
    const kind = slotKind ?? (lift ? 'doors' : standardKind(text));
    if (!kind || kind === 'appliance' || kind === 'sink') return;
    const counts = standardCounts(text);
    if (!counts || Object.entries(counts).some(([key, n]) => {
      const before = base[key as keyof typeof counts];
      return before !== undefined && before !== n;
    })) return;
    const ordinary = { ...base, ...counts };
    if (tall && lift && kind === 'doors') {
      if (ordinary.drawers || ordinary.handle || ordinary.hanging || overlayPull || ordinary.doors === 1) return;
      const upper = 440;
      assumptions.push(`${base.name}: верхний подъёмный фасад выделен отдельной секцией высотой ${upper} мм.`);
      return finish({ id: base.id, name: base.name, width: base.width, height: totalHeight, depth: base.depth,
        finishes: base.finishes, kind, hardware: base.hardware, zones: [
          { id: 'storage', name: 'Нижнее хранение', kind, height: totalHeight - upper, doors: ordinary.doors ? ordinary.doors - 1 : undefined,
            shelves: ordinary.shelves, lightingK: ordinary.lightingK },
          { id: 'lift', name: 'Верхняя секция', kind, height: upper, front: 'lift', doors: 1, shelves: 0 },
        ] });
    }
    if (form === 'stacked' || (lift && (kind === 'open' || kind === 'pullout'))) return;
    return finish({ ...ordinary, kind, front: lift ? 'lift' : ordinary.front }, kind !== 'open');
  }

  const equipmentSources = [...new Set([...headedSources, ...local, naturalText(purpose)])];
  const measured = knownEquipmentDimensions(equipmentSources, equipmentKind);
  if (!measured) return;
  const device = { ...base.equipment, ...measured, kind: equipmentKind };
  const topMounted = equipmentKind === 'sink' || equipmentKind === 'cooktop';
  const requiresCut = explicitOpening.test(text);
  if (topMounted) {
    if (form === 'stacked' || device.slideOut || base.drawers || lift || base.front === 'glass' || plan.worktop === null ||
        (plan.worktop === undefined && plan.kind !== 'lower' && plan.kind !== 'island') || (requiresCut && !device.cutout)) return;
    return finish({ ...base, kind: equipmentKind === 'sink' ? 'sink' : 'doors', equipment: device }, true);
  }

  // The slot's cutout is a worktop operation. A scoped request for a custom opening needs the full constructor.
  if (requiresCut || slotKind === 'sink' || slotKind === 'pullout' || slotKind === 'drawers' || base.drawers ||
      base.front === 'glass' || base.handle || base.hanging || base.drawerBox || overlayPull ||
      words('(?:втор\\p{L}*|два|друг\\p{L}*) (?:прибор|аппарат)\\p{L}*').test(text)) return;
  const { cutout: _worktopCut, ...nicheDevice } = device;
  const wantsMovingShelf = equipmentKind === 'coffee-machine' && movingShelf.test(text);
  if (nicheDevice.slideOut === false && wantsMovingShelf) return;
  const slideOut = nicheDevice.slideOut ?? wantsMovingShelf;
  const niche = { ...nicheDevice, slideOut };
  const shelves = slideOut && base.shelves === 1 && !stationaryShelf.test(text) ? undefined : base.shelves;
  if (!tall) {
    if (form === 'stacked' || lift || base.front || slotKind === 'doors' || base.doors || shelves) return;
    return finish({ ...base, kind: 'appliance', shelves: undefined, front: undefined, equipment: niche });
  }

  const plinth = plan.plinth ?? kitchenRunDefaults[plan.kind].plinth;
  const thickness = material(base.finishes?.boardMaterial ?? plan.finishes?.boardMaterial ?? 'board-light-laminate-18').thickness;
  const applianceAtFloor = equipmentKind === 'dishwasher' || equipmentKind === 'refrigerator';
  const lower = lowerPosition.test(text);
  const upperNiche = slideOut && lower && /ниш\p{L}*[^.;\n]{0,60}верхн\p{L}*|верхн\p{L}*[^.;\n]{0,60}ниш\p{L}*/u.test(text);
  const applianceHigh = !lower && upperPosition.test(text);
  if (applianceAtFloor && applianceHigh) return;
  const shelfAllowance = slideOut ? thickness + 5 : 0;
  const height = niche.height === undefined ? applianceOpeningHeight[equipmentKind] : Math.ceil(niche.height + 2 * thickness + shelfAllowance + 20);
  const minimumClosed = Math.max(100, 2 * thickness + 24);
  const bayHeight = Math.max(minimumClosed, height) + (applianceAtFloor ? plinth : 0);
  const minimumLower = applianceAtFloor ? 0 : Math.max(plinth + minimumClosed, applianceHigh ? (totalHeight - bayHeight) / 2 : 0);
  const upperMin = lift || upperNiche ? 220 : minimumClosed;
  const lowerLimit = totalHeight - bayHeight - upperMin;
  if (lowerLimit < minimumLower) return;
  const workingHeight = applianceHigh ? totalHeight * 0.53 : Math.min(850, totalHeight * 0.3);
  const lowerHeight = applianceAtFloor ? 0 : Math.max(minimumLower, Math.min(lowerLimit, Math.round(workingHeight / 10) * 10));
  let remaining = totalHeight - lowerHeight - bayHeight;
  const zones: Zone[] = [];
  const storage = (id: string, name: string, height: number): Zone => ({ id, name, kind: 'doors', height,
    front: base.front === 'lift' ? undefined : base.front, shelves: shelves ?? 0 });
  if (lowerHeight) zones.push(storage('base', 'Нижнее хранение', lowerHeight));
  zones.push({ id: 'niche', name: slideOut ? 'Ниша с выкатной полкой' : 'Ниша техники', kind: 'appliance', height: bayHeight,
    equipment: niche, lightingK: base.lightingK, hardware: base.hardware });
  if (lift || upperNiche) {
    const upper = remaining < 440 + minimumClosed ? remaining : 440;
    zones.push(lift
      ? { id: 'lift', name: 'Ниша за подъёмным фасадом', kind: 'doors', height: upper, front: 'lift', doors: 1, shelves: 0 }
      : { id: 'upper-niche', name: 'Верхняя ниша', kind: 'open', height: upper, shelves: 0 });
    remaining -= upper;
  }
  if (remaining) zones.push({ ...storage('top', 'Верхнее хранение', remaining), shelves: lowerHeight ? 0 : shelves ?? 0 });
  const storageZones = zones.filter(zone => zone.kind === 'doors' && zone.front !== 'lift');
  if ((shelves || (base.front && base.front !== 'lift')) && !storageZones.length) return;
  if (base.doors !== undefined) {
    const leaves = base.doors - (lift ? 1 : 0);
    if (!storageZones.length && leaves !== 0) return;
    if (storageZones.length) {
      const perZone = leaves / storageZones.length;
      if (!Number.isInteger(perZone) || perZone < 1) return;
      storageZones.forEach(zone => { zone.doors = perZone; });
    }
  }
  assumptions.push(`${base.name}: секции высотой ${zones.map(zone => zone.height).join(' / ')} мм снизу вверх приняты для эскиза.`);
  return finish({ id: base.id, name: base.name, kind: 'appliance', width: base.width, height: totalHeight,
    depth: base.depth, finishes: base.finishes, zones });
}
