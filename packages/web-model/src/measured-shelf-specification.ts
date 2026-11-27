export type MeasuredShelfSpecification = { sizesMm?: [number, number, number][]; count?: number };

const shelf = /(?<!\p{L})пол(?:к\p{L}*|ок)(?!\p{L})/giu;
const external = String.raw`(?:отдельн|самостоятельн|настенн|навесн|подвесн|наружн)\p{L}*`;
const place = String.raw`(?:на\s+(?:стене|реечн\p{L}*\s+панел\p{L}*)|над\s+(?:корпус|тумб|шкаф|комод)\p{L}*|под\s+настенн\p{L}*\s+зеркал\p{L}*)`;
const designation = new RegExp(String.raw`(?<!\p{L})(?:${external}\s+){1,2}$`, 'iu');
const onWall = new RegExp(String.raw`^\s+(?:${external}|${place}|отдельно)(?!\p{L})`, 'iu');
const wallAhead = new RegExp(String.raw`(?<!\p{L})${place}\s+[:—–-]?\s*$`, 'iu');
const slattedWall = /реечн\p{L}*\s+панел\p{L}*\s+и\s+$/iu;
const inside = /^\s*(?:внутри|в\s+(?:самом\s+)?(?:корпус|отсек|шкаф)\p{L}*|за\s+фасад\p{L}*)/iu;
const value = String.raw`(\d+(?:[.,]\d+)?)`;
const size = new RegExp(String.raw`^\s*(?:размер\p{L}*\s*)?[:—–-]?\s*${value}\s*[×xх]\s*${value}\s*[×xх]\s*${value}\s*(мм|см|mm|cm)(?!\p{L})`, 'iu');
const quantities = ['одн[ауеоы]', 'дв[ае]', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять', 'десять'];
const amount = new RegExp(String.raw`(?<![\p{L}\d−-])(${quantities.join('|')}|\d+)\s+$`, 'iu');
const pieces = /^\s*[,—:–-]?\s*(?:количеств\p{L}*\s*[:—–-]?\s*)?(\d+)\s*шт(?:ук(?:а|и)?)?(?!\p{L})/iu;

function quantity(text: string | undefined) {
  if (text === undefined) return;
  if (/^\d+$/u.test(text)) {
    const numeric = Number(text);
    return Number.isSafeInteger(numeric) ? numeric : undefined;
  }
  const index = quantities.findIndex(word => new RegExp(`^(?:${word})$`, 'iu').test(text));
  if (index >= 0) return index + 1;
}

/** Read only independently named shelves. A noun or an inventory of internal shelves supplies no count. */
export function readMeasuredShelfSpecification(lines: readonly string[]): MeasuredShelfSpecification | undefined {
  const claims = new Map<string, { count?: number; sizeMm?: [number, number, number]; total?: boolean }>();
  for (const line of lines) for (const clause of line.normalize('NFKC').split(/[;\n]|\.(?!\d)/u)) {
    for (const item of clause.matchAll(shelf)) {
      const before = clause.slice(0, item.index), after = clause.slice(item.index + item[0].length);
      const label = designation.exec(before), location = onWall.exec(after);
      const prefix = label ? before.slice(0, label.index) : before;
      const leadingCount = amount.exec(prefix);
      const context = leadingCount ? prefix.slice(0, leadingCount.index) : prefix;
      if ((!label && !location && !slattedWall.test(context) && !wallAhead.test(context)) || inside.test(after) ||
          /(?:без|не\s+(?:нужн\p{L}*|добавля\p{L}*|предусмотр\p{L}*))\s*$/iu.test(context)) continue;
      const suffix = location ? after.slice(location[0].length) : after;
      const dimensions = size.exec(suffix);
      const tail = dimensions ? suffix.slice(dimensions[0].length) : suffix;
      if (/^\s*[,—:–-]?\s*не\s+(?:нужн|добавля|предусмотр|требу)\p{L}*/iu.test(tail)) continue;
      const trailingCount = pieces.exec(tail);
      const approximate = /(?:приблизительн\p{L}*|примерно|около|ориентировочн\p{L}*|не\s+(?:менее|более)|от|до|\d+\s*(?:[–—-]|или|либо))\s*$/iu.test(context);
      const a = approximate ? undefined : quantity(leadingCount?.[1]), b = quantity(trailingCount?.[1]);
      const total = /(?:^|\s)(?:всего|итого|общее\s+количество)\s*[:—–-]?\s*$/iu.test(context);
      const addition = /(?:^|\s)(?:добав\p{L}*|дополнит\p{L}*|ещ[её])(?!\p{L})/iu.test(before);
      const count = !total && addition || a !== undefined && b !== undefined && a !== b ? undefined : a ?? b;
      const factor = /^(?:см|cm)$/iu.test(dimensions?.[4] ?? '') ? 10 : 1;
      const mm = dimensions?.slice(1, 4).map(v => Number(v.replace(',', '.')) * factor);
      const sizeMm = mm?.every(v => Number.isFinite(v) && v > 0) ? mm as [number, number, number] : undefined;
      if (sizeMm || count !== undefined) {
        const claim = { sizeMm, count, ...(count !== undefined && total && { total }) };
        claims.set(`${clause.trim().toLowerCase()}\n${before.trim().length}`, claim);
      }
    }
  }
  if (!claims.size) return;
  const entries = [...claims.values()], totals = new Set(entries.filter(entry => entry.total).map(entry => entry.count));
  const sizes = new Map<string, [number, number, number]>();
  for (const { sizeMm } of entries) if (sizeMm) sizes.set(JSON.stringify(sizeMm), sizeMm);
  // A count alongside several different sizes can refer to just one line of the schedule.
  const count = totals.size === 1 ? [...totals][0] : totals.size === 0 && entries.length === 1 ? entries[0].count : undefined;
  if (!sizes.size && count === undefined) return;
  return { ...(sizes.size && { sizesMm: [...sizes.values()] }), ...(count !== undefined && { count }) };
}
