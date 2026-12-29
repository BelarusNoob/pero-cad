import { isMakerCode, type MakerBrand, type MakerKind, type MakerQuery } from '../../../../scripts/approval3d/knowledge-maker.js';
import { knowledgeIntent, type DesignInput } from './approval3d-knowledge-intent.js';

type Intent = NonNullable<ReturnType<typeof knowledgeIntent>>;
export type MakerRequest = {
  query: MakerQuery;
  travel?: number;
  angle?: number;
  groupOnly?: boolean;
  invalid?: boolean;
  unverified?: boolean;
  guide?: boolean;
  explicitBrand?: boolean;
  excludeHandle?: boolean;
};

const brands: [MakerBrand, RegExp][] = [
  ['BOYARD', /(?<!\p{L})(?:boyard|боярд)(?!\p{L})/iu],
  ['HETTICH', /(?<!\p{L})(?:hettich|хет+их|хет+ич)(?!\p{L})/iu],
];
const otherMaker = /blum|блюм|блум|grass|грасс|hafele|häfele|хефеле|firmax|фирмакс|tandem|тандем|movento|мовенто|aventos|авентос/iu;
const families: [RegExp, MakerKind][] = [
  [/wingline/iu, 'fold'], [/topline|slideline/iu, 'slide'], [/actro|quadro/iu, 'concealed'],
  [/sensys|veosys/iu, 'hinge'],
];
const accessories: [RegExp, MakerKind][] = [
  [/полкодержател/iu, 'shelfHolder'], [/посудосуш|сушк\p{L}* для посуд/iu, 'dishRack'],
  [/корзин/iu, 'basket'], [/крюч(?:ок|к)/iu, 'hook'], [/демпфер/iu, 'damper'],
  [/стабилизатор/iu, 'stabilizer'], [/стяжк|конфирмат/iu, 'connector'],
];

function mentions(text: string) {
  return brands.filter(([, name]) => name.test(text)).map(([brand]) => brand);
}

function unwrap(token: string) {
  // Убираем только парное обрамление. Суффикс или непарная скобка остаются
  // частью обозначения и не дадут совпадения с более коротким артикулом.
  const pairs: Record<string, string> = { '(': ')', '[': ']', '«': '»', '“': '”', '„': '“', '"': '"', "'": "'" };
  const raw = token.replace(/\.$/u, '').replace(/^[№#]/u, '');
  let start = 0, end = raw.length;
  while (end - start > 1 && pairs[raw[start]] === raw[end - 1]) {
    start++;
    end--;
  }
  return raw.slice(start, end).replace(/^[№#]/u, '');
}

function article(text: string) {
  // Сопоставляем весь токен. Нельзя обрезать неизвестный суффикс до действующего артикула.
  const explicit = /(?<!\p{L})(?:арт(?:икул(?:ом|а|у|е)?)?\.?|код(?:ом|а|у|е)?|sku)(?!\p{L})\s*[:№#-]?\s*([^\s,;!?]*)/iu.exec(text);
  const tokens = text.match(/[^\s,;!?]+/gu) ?? [];
  const possible = tokens.map(unwrap).filter(token => /(?:\d{5}|^[a-z].*\d)/iu.test(token) &&
    !/^(?:x\d+|\d+(?:[хx×]\d+)+|\d+(?:мм|mm))$/iu.test(token));
  if (explicit) possible.push(unwrap(explicit[1]));
  for (const match of text.matchAll(/(?:^|\s)[№#]\s*([^\s,;!?]*)/gu)) possible.push(unwrap(match[1]));
  const unique = [...new Set(possible.map(token => token.toUpperCase()))];
  return { code: unique[0], invalid: unique.length > 1 || unique.some(code => !isMakerCode(code)) };
}

function nominalLength(text: string) {
  // Число перед словом «направляющие» не обязано быть их длиной.
  const clean = text.replace(/(?<!\p{L})(?:boyard|боярд|hettich|хет+их|хет+ич)(?!\p{L})/giu, ' ')
    .replace(/(?:глубин|ширин|высот|ход|зазор|толщин)\p{L}*(?:\s+\p{L}+){0,2}\s*[:=]?\s*\d+(?:[.,]\d+)?\s*(?:мм|mm)?/giu, ' ');
  const prefix = /(?:номинал\p{L}*(?:\s+длин\p{L}*)?|(?:^|\s)nl|длин\p{L}*(?:\s+направляющ\p{L}*)?|направляющ\p{L}*(?:\s+для\s+ящик\p{L}*)?(?:\s+скрыт\p{L}*(?:\s+монтаж\p{L}*)?)?)\s*(?:на\s+)?[:=–-]?\s*(\d+(?:[.,]\d+)?)(?![\d./])/iu;
  const before = /(?<![\d./])(\d+(?:[.,]\d+)?)\s*(?:мм|mm)\s+(?:скрыт\p{L}*\s+)?направляющ/iu;
  const values = [...clean.matchAll(new RegExp(prefix.source, 'giu')), ...clean.matchAll(new RegExp(before.source, 'giu'))]
    .map(match => Number(match[1].replace(',', '.')));
  const nominal = values[0];
  const invalid = /\d+\s*(?:мм)?\s*(?:и|или|\/)\s*\d+\s*(?:мм|$)/iu.test(clean) ||
    (nominal !== undefined && (!Number.isInteger(nominal) || nominal < 1 || nominal > 12000 ||
      values.some(value => value !== nominal)));
  return { nominal, invalid };
}

// В сводке производителя нет шага крепления, усилия, класса нагрузки
// и признаков отделки либо доводчика. Подстановка другой модели недопустима.
function unsupported(text: string, kind?: MakerKind | 'drop') {
  if (/\d\s*(?:кг|kg|н|n|ньютон\p{L}*)(?!\p{L})|доводчик|нагрузк|усили[ея]|полн\p{L}* выдвиж|частичн\p{L}* выдвиж/u.test(text)) return true;
  if (kind === 'handle' && /скоб|кнопк|рейлинг|межосев|шаг|ручк\p{L}*\s+(?:длин\p{L}*\s+)?\d+\s*(?:мм|mm)/u.test(text)) return true;
  if (kind === 'hinge' && /накладн|вкладн|без планки|планк\p{L}*\s+\d|чашк\p{L}*\s+\d/u.test(text)) return true;
  if (kind === 'runner' && /шариков|роликов/u.test(text)) return true;
  return /(?:лев|прав)\p{L}*\s+(?:замок|навес)|синхронизац|внутренн\p{L}*\s+ящик/u.test(text);
}

function unknownName(text: string, code?: string) {
  const clean = code ? text.replace(code.toLowerCase(), '') : text;
  if (/[«“„"'][а-я]{3,}/iu.test(clean)) return true;
  const names = clean.match(/[a-z]+/gu) ?? [];
  if (names.some(name => !/^(?:boyard|hettich|wingline|topline|slideline|actro|quadro|sensys|veosys|l|xl|m|v|d|sku|nl|push|to|open|tip|on|mm|kg|n|x)$/u.test(name))) return true;
  // Неизвестное имя непосредственно после названия механизма требует уточнения.
  const adjacent = /(?:петл|петел|направляющ|ручк|подъемник|газлифт|замок|навес)\p{L}*\s+(?:от\s+)?([а-я]{3,})/gu;
  return [...clean.matchAll(adjacent)].some(([, word]) =>
    !/^(?:боярд|хет+и[хч]|скрыт|шариков|роликов|для$|под$|при$|без$|или$|вместо|кроме|откры|длин|номинал|арт|код|угол|ход|производ|верхн|нижн|фасад|двер|ящик|стол|шкаф|тумб|комод|планк|доводчик|накладн|вкладн|шаг|добав|нуж|постав|устан)/u.test(word));
}

// Модель серии из названия семейства не восстанавливается. Можно дать только
// техническую группу без кода, с явной отметкой о необходимости уточнения.
function requestsFor(text: string, intent: Intent): MakerRequest[] {
  const named = mentions(text);
  const series = families.find(([re]) => re.test(text))?.[1];
  const brand = named[0] ?? (series ? 'HETTICH' : undefined);
  const { code, invalid: badCode } = article(text);
  const kinds = new Set<MakerKind | 'drop'>(intent.wanted);
  if (series) {
    if (series === 'concealed') kinds.delete('runner');
    kinds.add(series);
  }
  for (const [pattern, kind] of accessories) {
    if (pattern.test(text) && !/(?:без|убери|не ставь)\s+/iu.test(text)) kinds.add(kind);
  }
  const excludedBrand = brands.some(([, name]) => {
    const at = text.search(name);
    return at >= 0 && (/(?:не|вместо|кроме|исключая|без)\s+(?:от\s+)?$/u.test(text.slice(0, at)) ||
      /^\s+не\s+(?:подходит|нуж|надо|став)/u.test(text.slice(at).replace(name, '')));
  });
  const badBrand = excludedBrand || named.length > 1 || otherMaker.test(text) || unknownName(text, code) ||
    (!!series && brand !== 'HETTICH') || (!brand && /(?:марки|производител[ья]|бренд\p{L}*)\s+\p{L}+/iu.test(text));
  const forbidden = code && /(?:^|\s)(?:без|не(?:\s+став\p{L}*)?|убер\p{L}*|исключ\p{L}*|вместо)\s/u.test(text.replace(/без руч(?:ек|ки)/gu, ''));
  const invalid = badBrand || badCode || forbidden;
  const angle = /(\d+(?:[.,]\d+)?)\s*(?:°|градус)/iu.exec(text);
  const { nominal, invalid: badLength } = nominalLength(text);
  const targets = kinds.size ? [...kinds] : code || badCode ? [undefined] : [];
  return targets.map(kind => {
    const guide = kind === 'runner' || kind === 'concealed' || (!kind && !!code);
    const query: MakerQuery = { version: 1 };
    if (brand) query.brand = brand;
    if (code) query.code = code;
    // Слово «направляющие» само по себе не исключает скрытый монтаж.
    if (kind && kind !== 'drop' && !(code && kind === 'runner')) query.kind = kind;
    if (guide && nominal !== undefined) query.nominal = nominal;
    if (guide && /пар[аыуеой]*\s+(?:скрыт\p{L}*\s+)?направляющ/iu.test(text)) query.role = 'pair';
    else if (guide && /ящик/iu.test(text) && !/направляющ/iu.test(text)) query.role = 'drawer';
    return {
      query, invalid: !!invalid || kind === 'drop' || (kind === 'gas' && kinds.has('drop')) || (guide && badLength),
      unverified: unsupported(text, kind), guide: kind === 'runner' && !!code,
      explicitBrand: !!named[0],
      excludeHandle: !intent.wanted.includes('handle') && /ручк|ручек/u.test(text),
      travel: guide ? intent.travel : undefined,
      angle: kind === 'hinge' && angle ? Number(angle[1].replace(',', '.')) : undefined,
      groupOnly: !!series && !code,
    };
  });
}

export function makerRequests(input: DesignInput, intent: Intent): MakerRequest[] {
  const text = input.instruction.toLowerCase().replaceAll('ё', 'е');
  const parts = text.split(/[,;](?!\d)|\s+и\s+/u);
  if (parts.length > 8) return requestsFor(text, intent).map(request => ({ ...request, invalid: true }));
  // Новая группа начинается с другого механизма. Характеристики после запятой
  // (код, марка, номинал, ход) остаются у своего механизма.
  const groups: string[] = [];
  const parse = (instruction: string) => knowledgeIntent({ ...input, instruction, withImages: false });
  for (const part of parts) {
    const previous = groups.at(-1);
    const local = parse(part);
    if (!previous || !local) { groups.push(part); continue; }
    const before = parse(previous)?.wanted ?? [];
    const distinct = local.wanted.some(kind => intent.wanted.includes(kind) && !before.includes(kind));
    if (distinct && (before.length || article(previous).code)) groups.push(part);
    else groups[groups.length - 1] += ', ' + part;
  }
  if (groups.length === 1) return requestsFor(text, intent);
  return groups.flatMap(group => {
    const local = parse(group);
    return local ? requestsFor(group, local) : [];
  });
}
