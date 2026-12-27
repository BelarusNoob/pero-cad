// Согласование допускает один оттенок и перечисление того, что надо сохранить.
// Весь остаток команды проверяется, включая слова после кода и после «сохрани».
const frame = /(?:^|\s)(?:вместе\s+)?(?:с\s+(?:(?:его|ее)\s+)?|со\s+сво(?:ей|им)\s+)(?:рамкой|обрамлением)(?!\p{L})/u;
const shade = /(?<!\p{L})(?:(?:небесно|темно|светло|ярко|бледно|серо|сине|зелено|голубо|красно|желто|черно|молочно)[- ])?(?:синий|синим|(?:бел|черн|сер|голуб|красн|зелен|желт|бирюзов|бежев|песочн|мятн|розов|оливков|бордов|графитов|коричнев|фиолетов|оранжев|изумрудн|петрольн|лилов|молочн|лазурн|терракотов|кораллов)(?:ый|ой|ым))(?!\p{L})/u;
const keep = /^(?:сохрани|оставь|не (?:меняй|изменяй|трогай|перекрашивай|крась)) /u;
const kept = / (?:как есть|без изменений|без изменения|не меняй|не изменяй|не трогай|не перекрашивай|не перекрась|сохрани|оставь)$/u;
const item = /^(?:(?:исходную|исходный|прежнюю|прежний) )?(?:(?:фактуру|текстуру|рисунок)(?: (?:материала|дерева|древесины|волокон|фасада|рамки|обрамления))?|направление волокон|шероховатость|материал|ручк[иу]|цвет ручек|(?:исходные )?цвета (?:всех )?ручек|украшений|декор|украшения|ромб|геометрию|размеры|конструкцию|(?:все )?остальное|(?:все )?(?:остальные|другие) детали)$/u;

function preservation(text: string) {
  const clean = text.replace(keep, '').replace(kept, '').replace(kept, '');
  return clean !== text && clean.split(/\s*,\s*| и /u).every(word => item.test(word));
}

// В прежних формулировках запрет касался также украшений и самой рамки.
export function protectedFinish(phrase: string) {
  const text = phrase.trim().replace(/\s+/gu, ' ');
  if (/^(?:кроме|за исключением|без) (?:(?:изменения|перекраски|покраски|цвета) )*(?:ручки|ручек|рамки|рамок|обрамления|накладок|декора|орнамента|украшений|ромба)$/u.test(text)) return true;
  return preservation(text.replace(/(?:цвет )?(?:рамку|рамки|обрамление|ручки|декора)(?!\p{L})/gu, 'декор'));
}

export function namedTint(text: string) {
  return shade.test(text) || /(?:^|\s)(?:перекрась|покрась|окрась)(?!\p{L})/u.test(text);
}

export function withFrame(text: string) {
  return frame.test(text.toLowerCase().replace(/ё/gu, 'е'));
}

const pedestal = /(?<!\p{L})ящик[ау]?\s+(?:тумбы|в\s+тумбе)(?!\p{L})/u;
const desk = /(?<!\p{L})(?:подстольн(?:ый|ого|ому|ым|ом)|под\s+столешницей)(?!\p{L})/u;

export function drawerScope(instruction: string) {
  const text = instruction.toLowerCase();
  if (!/ящик|фасад/u.test(text)) return;
  const stack = pedestal.test(text), row = desk.test(text);
  if (!stack && !row) return;
  if ((stack && row) || /двер|створк/u.test(text)) return 'invalid';
  return stack ? 'pedestal' : 'desk';
}

export function tintPhrase(instruction: string) {
  const colors = instruction.match(/#[a-f0-9]{6}(?![\p{L}\d])/giu);
  if (colors && colors.length !== 1) return;
  const color = colors?.[0];
  const text = instruction.toLowerCase().replace(/ё/gu, 'е').replace(/[\u2010\u2011]/gu, '-').replace(/\s+/gu, ' ').trim();
  const framed = frame.test(text);
  if (!color && !shade.test(text)) return;
  let command = text.replace(/(?:,\s*|\s+)(?:рамку оставь как есть|кроме рамки)(?=[,.!]|$|\s+(?:в|на)\s+)/u, ' ');
  const scope = drawerScope(text);
  if (scope === 'invalid' || (scope && color && shade.test(text))) return;
  if (framed || !color || scope) {
    // Отделяем только перечисление защищённых свойств, без произвольного хвоста.
    // Удалять исключение можно лишь при отсутствии просьбы покрасить саму рамку.
    const source = scope && !framed ? command : text;
    const clauses = source.split(/[.!;]\s*/u).flatMap(sentence => preservation(sentence) ? [sentence]
      : sentence.split(/(?:,\s*| и )(?=сохрани |оставь |не |(?:фактуру|текстуру|рисунок|ручк[иу]|остальное|все остальное) (?:сохрани|оставь|не ))/u));
    const paint = clauses.filter(part => part && !preservation(part));
    if (paint.length !== 1 || (framed && !frame.test(paint[0]))) return;
    command = paint[0].replace(frame, ' ');
  }
  if (!color && !shade.test(command)) return;
  const selection = command;
  if (color) command = command.replace(color.toLowerCase(), '');
  command = command.replace(shade, '').replace(/^(?:во второй|в (?:новой|следующей)) (?:версии|редакции)[ ,]+/u, '')
    .replace(pedestal, part => part.split(' ')[0]).replace(desk, '')
    .replace(/(дверц[ауы]|створк[ауи]) тумбы(?= |$)/u, '$1')
    .replace(/^сделай (?:еще (?:один )?|новый )?вариант с +(?=фасадом)/u, 'сделай ')
    .replace(/деревянн(?:ый|ого|ую) (?=фасад|двер|ящик|створк)/u, '');
  return { framed, selection, command, color };
}
