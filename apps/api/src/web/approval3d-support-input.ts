import { z } from 'zod';
import { WebError } from './types.js';

const side = z.enum(['left', 'right', 'both']);
export const deskSupportField = z.object({
  kind: z.enum(['panel', 'legs', 'metal', 'splayed', 'pedestals', 'wall']),
  side: side.optional(),
}).strict();

export type DeskSupport = z.infer<typeof deskSupportField>;
export type DeskSupportKind = DeskSupport['kind'];
export type DeskSupportReport = {
  status: 'unresolved' | 'proposed' | 'confirmed';
  kind?: DeskSupportKind;
  side: z.infer<typeof side>;
  pedestal: 'left' | 'right' | 'both' | 'none';
  question?: string;
};

const labels = {
  panel: 'опора из плиты', legs: 'ножки', metal: 'металлическая рама',
  splayed: 'наклонные стойки', pedestals: 'две тумбы', wall: 'крепление к стене',
};
const positions = { left: 'слева', right: 'справа', both: 'с обеих сторон' };
export function supportDescription(value: DeskSupport) {
  if (value.kind === 'pedestals') return 'Столешница на двух тумбах';
  const label = value.kind === 'wall' ? 'Крепление столешницы к стене' : 'Под столешницей ' + labels[value.kind];
  return label + (value.side ? ' ' + positions[value.side] : '');
}

const unclear = () => new WebError(422, 'На что и с какой стороны опирается столешница? Укажите один вариант в тексте и форме с места сидящего.');

function combine(a: DeskSupport | undefined, b: DeskSupport): DeskSupport {
  if (a && (a.kind !== b.kind || (a.side && b.side && a.side !== b.side))) throw unclear();
  if (b.kind === 'pedestals' && b.side && b.side !== 'both') throw unclear();
  return { ...a, ...b };
}

const verbs = /^(?:подтверждаю|установи|поставь|сделай|добавь|выбираю|нужн[аы]|задай|оставь|замени опору на) /u;
const positionsInText = /(?:^| )(слева|справа|с левой стороны|с правой стороны|с обеих сторон|по обеим сторонам)(?= |$)/gu;
const choices: [DeskSupportKind, RegExp][] = [
  ['panel', /^(?:опор(?:[ау]|ой) (?:из плиты|из лдсп)|плитн(?:ая|ую) опор[ау]|боковин[ау]|плит[ау]|боков(?:ая|ую) панель)$/u],
  ['legs', /^(?:(?:(?:по )?(?:две|2)|четыре|4) )?(?:прямые )?ножки$/u],
  ['metal', /^(?:металлическ(?:ая|ую) (?:рам[ау]|опор[ау])|металлокаркас|рам[ау] из металла)$/u],
  ['splayed', /^(?:наклонн(?:ые|ая|ую)|расходящиеся) (?:металлические )?(?:ножки|опор[ыау]|стойки)$/u],
  ['pedestals', /^(?:стол(?:ешница)? (?:на (?:двух|2) тумбах|с (?:двумя|2) тумбами)|две тумбы под столешницей)$/u],
  ['wall', /^(?:(?:закрепи|крепи|прикрепи|повесь) стол(?:ешницу)? (?:к стене|на стен[еу])|подвесн(?:ой стол|ая столешница|ую столешницу)|крепление столешницы к стене|столешница (?:крепится к стене|закреплена на стене))$/u],
];

function parseChoice(phrase: string): DeskSupport | undefined {
  let text = phrase.toLowerCase().replaceAll('ё', 'е').trim().replace(/\s+/gu, ' ');
  let side: DeskSupport['side'];
  const bare = text.replace(positionsInText, (_, location: string) => {
    const next = location.includes('лев') ? 'left' : location.includes('прав') ? 'right' : 'both';
    if (side && side !== next) return _;
    side = next;
    return '';
  }).trim();
  const explicit = verbs.test(bare);
  text = bare.replace(verbs, '').replace(/^(?:опора столешницы|опора стола)\s*[-—:]\s*/u, '');
  if (/^(?:(?:по )?(?:одна|одну|одной|1|три|3) (?:металлическ\p{L}* )?(?:ножк|стойк)[аиуе](?: по центру)?|одна опора по центру|стол на (?:одной|1) ножке)$/u.test(text)) throw unclear();
  if (side && text === 'крепление к стене') return { kind: 'wall', side };
  if (!side && !explicit && /^(?:плит[ау]|боковин[ау]|ножки)$/u.test(text)) return;
  const kind = choices.find(([, match]) => match.test(text))?.[0];
  if (!kind) return;
  if (kind === 'pedestals' || /^(?:четыре|4) /u.test(text)) {
    if (side && side !== 'both') throw unclear();
    side = 'both';
  }
  return { kind, ...(side && { side }) };
}

const numerals = new Map([
  ['ноль', 0], ['одна', 1], ['одну', 1], ['одной', 1], ['один', 1],
  ['две', 2], ['два', 2], ['двух', 2], ['три', 3], ['трех', 3], ['четыре', 4], ['четырех', 4],
  ['пять', 5], ['шесть', 6], ['семь', 7], ['восемь', 8], ['девять', 9], ['десять', 10],
]);

// Идём от существительного назад только через определения. Число перед
// единицей измерения или другим предметом не задаёт количество опор.
function checkSupportCount(instruction: string, kind: DeskSupportKind, side?: DeskSupport['side']) {
  const perSide = kind === 'splayed' ? 4 : kind === 'legs' || kind === 'metal' ? 2 : 0;
  const text = instruction.toLowerCase().replaceAll('ё', 'е');
  for (const phrase of text.split(/[.,;!?\n]/u)) {
    const words = phrase.trim().split(/\s+/u);
    for (let i = 0; i < words.length; i++) {
      if (!/^(?:ножк[аиуе]|ножках|ножек|стойк[аиуе]|стойках|стоек)$/u.test(words[i])) continue;
      if (/^(?:у )?тумб/u.test(words.slice(i + 1, i + 3).join(' '))) continue;
      for (let j = i - 1; j >= 0 && j >= i - 4; j--) {
        const word = words[j];
        const quantity = /^\d+$/u.test(word) ? Number(word) : numerals.get(word);
        if (quantity === undefined) {
          if (/^\p{L}+(?:надцать|дцать|десят)$/u.test(word)) throw unclear();
          if (!/^[\p{L}-]+(?:ую|юю|ая|яя|ые|ие|ых|их|ой|ей)$/u.test(word)) break;
          continue;
        }
        const each = words[j - 1] === 'по';
        const before = words.slice(0, each ? j - 1 : j).join(' ');
        if (/(?:^| )(?:тумб\p{L}*(?: на)?|высот[ау]|ширин[ау]|глубин[ау]|толщин[ау]|корпус(?:а)?)$/u.test(before)) break;
        const expected = each || side !== 'both' ? perSide : perSide * 2;
        const pendingSide = !side && !each && quantity === perSide * 2;
        if (!perSide || quantity !== expected && !pendingSide)
          throw new WebError(422, 'Число ножек или стоек расходится с выбранным способом опирания. Уточните количество на каждой стороне.');
        break;
      }
    }
  }
}

export function assertLegCount(instruction: string, side?: DeskSupport['side']) {
  checkSupportCount(instruction, 'legs', side);
}

// Изменение стороны допустимо только при явно согласованной перестановке.
// Заполненную ранее форму отличаем от нового выбора по сохранённой редакции.
function moveChoice(instruction: string, form: DeskSupport | undefined, desk: DeskSupportReport) {
  const match = /^(перенеси тумбу (направо|налево))(?:(?:,\s*|\s+и\s+)(.+?))?(\s+и смени цвет только столешницы на #[0-9a-f]{6})?[.!]?$/iu.exec(instruction.trim());
  if (!match || desk.status !== 'confirmed') return;
  if (!desk.kind || desk.kind === 'pedestals' || desk.pedestal === 'none' || desk.pedestal === 'both') throw unclear();
  if (desk.kind === 'wall')
    throw new WebError(422, 'Перед переносом тумбы уточните узел крепления столешницы к стене.');
  const target = match[2].toLowerCase() === 'направо' ? 'right' : 'left';
  const side = target === 'right' ? 'left' : 'right';
  const choice = match[3] && parseChoice(match[3].replace(/налево/giu, 'слева').replace(/направо/giu, 'справа'));
  if (!choice || choice.kind !== desk.kind || choice.side !== side || desk.pedestal !== side) {
    const example = 'Перенеси тумбу ' + (desk.pedestal === 'left' ? 'направо' : 'налево')
      + ', ' + labels[desk.kind] + ' ' + positions[desk.pedestal];
    throw new WebError(422, 'При переносе тумбы укажите и новую сторону опоры. Например, «' + example + '».');
  }
  if (form && (form.kind !== desk.kind || (form.side && form.side !== desk.side && form.side !== side))) throw unclear();
  return { instruction: match[1] + (match[4] ?? ''), deskSupport: choice };
}

// После выделения ответа разрешаем только однозначные сведения об изделии.
// Оговорка в любом месте сообщения или чужая реплика отменяет разбор целиком.
function knownContext(text: string) {
  return /^(?:(?:сделай|создай|построй) )?(?:(?:прямой|письменный|рабочий) )?стол(?: без тумбы| с (?:(?:левой|правой) )?тумбой(?: слева| справа)?)?[.!]?$/iu.test(text)
    || /^(?:(?:измени|задай|сделай) )?(?:ширин[ау]|высот[ау]|глубин[ау]|толщин[ау] корпуса|корпус) (?:на |до )?\d+(?:[.,]\d+)?(?: ?(?:мм|см|mm|cm))?[.!]?$/iu.test(text);
}

// Сверяем запрет с конкретным предметом и стороной в той же фразе.
// Границы слов отделяют «раму» от «параметров», а опору стола от ножек тумбы.
const topics: Record<DeskSupportKind, RegExp> = {
  panel: /(?<!\p{L})(?:боковин\p{L}*|боков\p{L}* панел\p{L}*|плит[ауыое]?)(?!\p{L})/u,
  legs: /(?<!\p{L})(?:ножк\p{L}*|ножек)(?!\p{L})/u,
  splayed: /(?<!\p{L})(?:стойк\p{L}*|стоек|ножк\p{L}*|ножек)(?!\p{L})/u,
  metal: /(?<!\p{L})(?:рам[ауыое]|металлокаркас\p{L}*)(?!\p{L})/u,
  pedestals: /(?<!\p{L})тумб\p{L}*/u,
  wall: /(?<!\p{L})(?:подвес\p{L}*|стен[аеуы]|настенн\p{L}*)(?!\p{L})/u,
};

function checkDenial(instruction: string, form: DeskSupport, side: DeskSupport['side']) {
  for (const fragment of instruction.toLowerCase().split(/[,;.!?\n]|\s+и\s+/u)) {
    const phrase = fragment.trim().replace(/\s+/gu, ' ');
    if (!/(?<!\p{L})(?:не|нет|без|убери|убрать|удали|отмени|отказываюсь|исключи)(?!\p{L})/u.test(phrase)) continue;
    if (/^не (?:меняй|изменяй|трогай) (?:цвет|оттенок|материал|размер|толщину) /u.test(phrase)) continue;
    if (!topics[form.kind].test(phrase) && !/(?<!\p{L})опор\p{L}*/u.test(phrase)) continue;
    if (form.kind !== 'pedestals' &&
      /тумб\p{L}* (?:без ножек|без опор)|(?:ножк\p{L}*|ножек|опор\p{L}*|боковин\p{L}*) (?:у )?тумб\p{L}*/u.test(phrase)) continue;
    const left = /(?<!\p{L})(?:слева|налево|лев\p{L}*)(?!\p{L})/u.test(phrase);
    const right = /(?<!\p{L})(?:справа|направо|прав\p{L}*)(?!\p{L})/u.test(phrase);
    if (side === 'left' && right && !left || side === 'right' && left && !right) continue;
    throw unclear();
  }
}

export function deskSupportInstruction(
  instruction: string, form?: DeskSupport, desk?: DeskSupportReport,
): { instruction: string; deskSupport?: DeskSupport } {
  if (form?.kind === 'pedestals' && form.side && form.side !== 'both') throw unclear();
  const anotherProduct = /(?:^|\s)(?:тумба|комод|шкаф|полка|кресло)(?!\p{L})/iu.test(instruction)
    && !/(?:^|\s)стол(?:ешниц\p{L}*|[ау])?(?!\p{L})/iu.test(instruction);
  if (anotherProduct && !desk && !form) return { instruction };
  if (form) {
    checkDenial(instruction, form, form.side ?? desk?.side);
    checkSupportCount(instruction, form.kind, form.side ?? desk?.side);
    const empty = /^(?:оставь (справа|слева) свободное пространство|(справа|слева) ничего не ставь)[.!]?$/iu.exec(instruction.trim());
    if (empty) {
      const side = (empty[1] ?? empty[2]).toLowerCase() === 'справа' ? 'right' : 'left';
      const requested = form.side ?? desk?.side;
      if (!requested || requested === side || requested === 'both') throw unclear();
    }
  }
  if (/^\s*у тумбы\s+[^,;.!?\n]*$/iu.test(instruction) && !/столешниц/iu.test(instruction)) return { instruction };
  const moved = desk && moveChoice(instruction, form, desk);
  if (moved) return moved;
  const ambiguous = () => {
    if (form) throw unclear();
    return { instruction };
  };
  const text = instruction.toLowerCase();
  const mentionsSupport = /(?<!\p{L})опор\p{L}*/u.test(text)
    || topics.legs.test(text) || topics.metal.test(text) || topics.splayed.test(text)
    || /(?:две тумбы|двух тумбах|крепление к стене)/u.test(text)
    || (form && topics[form.kind].test(text));
  if (mentionsSupport && text.includes('?')) return ambiguous();
  if (mentionsSupport && /(?:^|\s)(?:или|либо)(?!\p{L})/u.test(text)) throw unclear();

  const remaining: string[] = [];
  let deskSupport: DeskSupport | undefined;
  for (const sentence of instruction.split(/(?<=[.!?])(?!\d)|\n/u)) {
    if (/^\s*(?:сделай\s+)?стол на (?:четыр[её]х|4) ножках[.!]?\s*$/iu.test(sentence)) {
      deskSupport = combine(deskSupport ?? form, { kind: 'legs', side: 'both' });
      remaining.push('Стол');
      continue;
    }
    const parts = sentence.replace(/[.!]\s*$/u, '')
      .replace(/(?:справа и слева|слева и справа)(?= по |$)/giu, 'с обеих сторон')
      .split(/[,;](?!\d)|\s+и\s+/iu);
    for (const part of parts) {
      const choice = parseChoice(part);
      if (choice) deskSupport = combine(deskSupport ?? form, choice);
      else if (part.trim()) remaining.push(part.trim());
    }
  }
  if (!deskSupport) return { instruction };
  if (deskSupport.kind === 'legs') assertLegCount(instruction, deskSupport.side ?? desk?.side);
  if (desk && remaining.length === 1 && /^тумба (?:слева|справа)$/iu.test(remaining[0])) {
    if (desk.pedestal !== (/слева$/iu.test(remaining[0]) ? 'left' : 'right')) throw unclear();
    return { instruction: '', deskSupport };
  }
  if (!remaining.every(knownContext)) return ambiguous();
  return { instruction: remaining.join(', '), deskSupport };
}
