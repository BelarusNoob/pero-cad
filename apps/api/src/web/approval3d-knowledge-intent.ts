import type { Envelope } from '../../../../packages/web-model/src/dimensions.js';
import type { ApprovalSpec } from '../../../../scripts/approval3d/geometry-schema.mjs';
import type { KnowledgeQuery } from '../../../../scripts/approval3d/knowledge.js';
import type { Mechanism } from '../../../../scripts/approval3d/knowledge-brief.js';
import type { ApprovalRequirements } from './approval3d-requirements.js';

type Family = NonNullable<KnowledgeQuery['family']>;
export type DesignInput = {
  instruction: string;
  sizes: Envelope;
  previous?: ApprovalSpec;
  previousKind?: 'desk' | 'case';
  withImages: boolean;
  requirements?: ApprovalRequirements;
};

const categories: [Family, RegExp][] = [
  ['desk', /(?<!\p{L})стол(?!еш|яр|ов)/u], ['dresser', /комод/u], ['wardrobe', /шкаф|гардероб|шифоньер/u],
  ['pedestal', /тумб/u], ['bed', /(?<!\p{L})кроват/u], ['shelf', /(?<!\p{L})пол(?:к|очк)/u],
  ['case', /корпус|пенал|стеллаж|буфет|сервант|кухонн|кухн|антресол|навесн\p{L}* секци/u],
];
function category(text: string): Family | undefined {
  return categories.map(([kind, re]) => ({ kind, at: text.search(re) }))
    .filter(x => x.at >= 0).sort((a, b) => a.at - b.at)[0]?.kind;
}

const mechanisms: [Mechanism, RegExp][] = [
  ['concealed', /скрыт\p{L}*\s+(?:монтаж|направляющ|выдвиж)|направляющ\p{L}*\s+скрыт|тандем|tandem|movento|мовенто/u],
  ['runner', /направляющ|телескопическ\p{L}*\s+рельс/u],
  ['slide', /купе|раздвижн|сдвижн|сдвиг\p{L}*\s+(?:двер|фасад|створк)/u],
  ['fold', /складн\p{L}*\s+(?:двер|фасад|створк)|(?:двер|фасад|створк)\p{L}*\s+складн|складыва|гармошк|двер\p{L}*[- ]книжк/u],
  ['hinge', /распашн|петл|петел|боков\p{L}* открыва|открыва\p{L}*\s+(?:вбок|сбоку|влево|вправо|в сторону)/u],
  ['push', /нажати|нажимн|push|пуш|tip[- ]?on|тип[- ]?он/u],
  ['handle', /(?<!\p{L})руч(?:к|ек)/u], ['gas', /газ[- ]?лифт|газов\p{L}*\s+(?:упор|пружин|подъем)/u],
  ['support', /(?<!\p{L})(?:опор|ножк|ножек)/u], ['lock', /замок|замк/u], ['hanger', /вешал|навеск|подвеск/u],
];

function requested(text: string, pattern: RegExp) {
  for (const match of text.matchAll(new RegExp(pattern.source, 'gu'))) {
    const before = text.slice(0, match.index).split(/[,;.!?]|\s(?:но|а|с|на|для|добавь|добавить|поставь|поставить|установи|сделай)\s/u).pop()!;
    // После названия детали отрицание продолжается только при перечислении.
    // «Без ручек открывание нажатием» и «без ручек и нажатия» различаются.
    const context = before.split(/(?<!\p{L})(?:ручк\p{L}*|ручек|петл\p{L}*|петель|направляющ\p{L}*)\s+(?!(?:и|или|либо)\s)/u).pop()!;
    const after = text.slice(match.index).replace(/^\p{L}+/u, '');
    if (/(?:^|\s)(?:без|вместо|никаких|убери|убрать|сними|исключи|удали|не)(?:\s+[\p{L}\d-]+){0,3}\s+$/u.test(context)) continue;
    if (/^\s+(?:не\s+(?:нуж|надо|став|использ|предусм)|убра|убер|исключ|отсутст|нет)/u.test(after)) continue;
    return true;
  }
  return false;
}

// «Сверху» и «снизу» указывают расположение. Только направление движения
// или тип механизма подсказывают, как открывается фасад.
function verticalOpenings(text: string): Mechanism[] {
  const up = requested(text, /поднима(?:ется|ются|ющ)|(?:откид|открыва|открыть|двер|фасад|створк)\p{L}*(?:\s+\p{L}+){0,3}\s+(?:вверх|наверх|кверху)/u);
  const down = requested(text, /опуска(?:ется|ются|ющ)|(?:откид|открыва|открыть|двер|фасад|створк)\p{L}*(?:\s+\p{L}+){0,3}\s+(?:вниз|книзу)/u);
  const lift = requested(text, /подъемн|авентос|aventos/u);
  const tilt = requested(text, /откид(?:н|ыва)/u);
  const independent = /подъемн\p{L}* (?:фасад|двер|створк)/u.test(text);
  const lowerSection = /откидн\p{L}*(?: (?:фасад|двер|створк)\p{L}*)? снизу|снизу откидн/u.test(text);
  const result: Mechanism[] = [];
  if (up || (lift && (!down || independent))) result.push('lift');
  if (down || (tilt && ((!up && !lift) || lowerSection))) result.push('drop');
  return result;
}

function quantity(text: string, stem: string) {
  const match = new RegExp('(?:^|\\s)(\\d{1,3}|один|одна|два|две|двумя|три|тремя|четыре|четырьмя|пять|шесть|семь|восемь)\\s+(?:выдвижн\\p{L}*\\s+)?' + stem, 'u').exec(text);
  if (!match) return;
  const words: Record<string, number> = { один: 1, одна: 1, два: 2, две: 2, двумя: 2, три: 3, тремя: 3, четыре: 4, четырьмя: 4, пять: 5, шесть: 6, семь: 7, восемь: 8 };
  const n = words[match[1]] ?? Number(match[1]);
  if (n <= 128) return n;
}

function measurement(text: string, prefix: string, max = 100) {
  const m = new RegExp('(?:' + prefix + ')(?:\\s+(?:ящик\\p{L}*|короб\\p{L}*|толщин\\p{L}*|по|сбоку|длиной))?\\s*[:=–-]?\\s*(\\d+(?:[.,]\\d+)?)\\s*(?:мм|(?=[,;.!?]|$))', 'u').exec(text);
  const mm = Number(m?.[1].replace(',', '.'));
  if (mm >= 0 && mm <= max) return mm;
}

export function knowledgeIntent({ instruction, previous, previousKind, sizes, requirements, withImages }: DesignInput) {
  const text = instruction.toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, ' ').trim();
  if (/перекра|покра|только цвет|измени цвет|поменяй цвет|смени цвет|замени цвет/u.test(text) &&
      !/добав|убер|перенес|размер|ширин|глубин|высот|замени\s+(?:двер|фасад|ручк)/u.test(text) &&
      (previous || !/сделай|смоделируй|построй|создай|нарисуй|спроектируй/u.test(text))) return;
  const prior = category(previous?.name.toLowerCase() ?? '');
  const named = category(text);
  const family = previousKind === 'desk' ? 'desk' : prior ?? named ?? previousKind;
  const envelope: Envelope = {};
  for (const [i, key] of (['width', 'height', 'depth'] as const).entries()) {
    const n = sizes[key] ?? previous?.size[i];
    if (n && n > 0 && n <= 12000) envelope[key] = n;
  }
  const drawers = requirements?.drawers ?? requirements?.drawerRows?.reduce((a, b) => a + b, 0) ?? quantity(text, 'ящик');
  const doors = requirements?.doors ?? requirements?.doorRows?.reduce((a, b) => a + b, 0) ?? quantity(text, '(?:двер|створ)');
  const kinds = mechanisms.filter(([, pattern]) => requested(text, pattern)).map(([kind]) => kind);
  kinds.push(...verticalOpenings(text));
  const wanted = kinds.filter(kind => {
    if (kind === 'handle' && requirements?.handles === 0) return false;
    if (kind === 'runner' && (kinds.includes('concealed') || drawers === 0 || (kinds.includes('slide') && !/ящик/u.test(text)))) return false;
    if (kind === 'concealed' && drawers === 0) return false;
    if (kind === 'hinge' && (kinds.includes('drop') || kinds.includes('lift')) &&
        !/распашн|боков\p{L}* открыва|вбок|сбоку|влево|вправо|в сторону|[,;]\s*[^,;]*петл/u.test(text)) return false;
    return true;
  });
  const drawer = drawers !== 0 && (!!drawers || requested(text, /ящик|короб(?:а|ов)?(?!\p{L})/u) ||
    wanted.includes('runner') || wanted.includes('concealed'));
  const box: Pick<KnowledgeQuery, 'wall' | 'bottom' | 'gap'> = {};
  if (drawer) {
    const wall = measurement(text, 'боковин\\p{L}*|стенк\\p{L}*');
    const bottom = measurement(text, '(?<!\\p{L})(?:дно|дн[аоу]|днищ\\p{L}*)');
    const gap = measurement(text, 'боков\\p{L}* зазор\\p{L}*|зазор\\p{L}* (?:сбоку|по бокам)|интервал\\p{L}* сбоку');
    if (wall) box.wall = wall;
    if (bottom) box.bottom = bottom;
    if (gap !== undefined) box.gap = gap;
  }
  const travel = measurement(text, '(?<!\\p{L})ход(?:а|ом)?|выдвижение на', 12000);
  const overview = withImages && !previous && !family && !drawer && !wanted.length;
  return { family, envelope, drawers, doors, drawer, box, travel, wanted, overview };
}
