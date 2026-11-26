import { materialOptions } from './spec.js';

const folded = (text: string) => text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е');
const letters = (text: string) => text.toUpperCase().replace(/[АВЕКМНОРСТХ]/gu, letter =>
  ({ А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', Х: 'X' })[letter]!);
const articleWords = (text: string) => [...letters(text).matchAll(/(?<![\p{L}\d])([A-Z]{2,6}?)[- ]?([0-9OI]{1,5})(?![\p{L}\d])/gu)]
  .filter(([, prefix, serial]) => !['MM', 'CM'].includes(prefix) && /\d/u.test(serial))
  .map(([, prefix, serial]) => prefix + serial.replaceAll('O', '0').replaceAll('I', '1'));
const statedThicknesses = (text: string) => [...folded(text).matchAll(/(?:^|[^\p{L}\d])(\d+(?:[.,]\d+)?)\s*(?:мм|mm)(?!\p{L})/gu)]
  .map(([, mm]) => Number(mm.replace(',', '.')));

export function sheetMaterialClauses(text: string) {
  return text.split(/,\s*(?=(?:ЛДСП|МДФ|ХДФ|MDF|HDF)(?!\p{L}))|\s+и\s+(?=(?:ЛДСП|МДФ|ХДФ|MDF|HDF)(?!\p{L}))/iu);
}

/** An exact article or unique catalogue family and decor can identify a stock. A different legible article defeats the alias. */
export function declaredCatalogStock(description: string, allowed: readonly string[] = ['board', 'front', 'back']) {
  const options = materialOptions().filter(item => item.product && allowed.includes(item.kind));
  const matches = new Set<string>();
  for (const clause of sheetMaterialClauses(description)) {
    const name = folded(clause), codes = articleWords(clause), thicknesses = statedThicknesses(clause);
    for (const item of options) {
      const { manufacturer, article, decor } = item.product!;
      if (thicknesses.some(value => value !== item.thickness) || !thicknesses.length && item.thicknessEstimate === false) continue;
      const substrate = /(?<!\p{L})(мдф|mdf|лдсп|хдф|hdf)(?!\p{L})/iu.exec(name)?.[1];
      if (substrate && !folded(item.name).replaceAll('mdf', 'мдф').replaceAll('hdf', 'хдф').includes(
        substrate.replace('mdf', 'мдф').replace('hdf', 'хдф'))) continue;
      if (codes.length) {
        if (codes.every(code => code === article)) matches.add(item.id);
        continue;
      }
      const brand = folded(manufacturer).replace(/^idm\s+/u, '');
      const aliases = decor === 'Symphony' ? /(?<!\p{L})(?:symphony|симфония?)(?!\p{L})/u : undefined;
      if ((name.includes(brand) || brand === 'eterno' && /этерно/u.test(name)) &&
          (aliases?.test(name) ?? name.includes(folded(decor)))) matches.add(item.id);
    }
  }
  if (matches.size === 1) return [...matches][0];
}

/** Keep the original row's other materials and adjectives when an OCR fragment is known to be the printed article. */
export function normalizeDeclaredArticles(line: string) {
  const stock = materialOptions().find(item => item.id === declaredCatalogStock(line));
  const article = stock?.product?.article, decor = stock?.product?.decor;
  if (!article || !decor || line.includes(article)) return line;
  const name = decor === 'Symphony' ? 'Symphony|Симфония?' : decor;
  const reading = new RegExp('(' + name + ')(?:\\s+(?:[ЕE][ТT]\\s*[\\\\/|VvWw]?\\s*[ОO0][ТT1I]|[ЕE][ТT][Ww]\\s*[ОO0][1I]))?(?!\\p{L})', 'iu');
  return line.replace(reading, (_, recognised) => recognised + ' ' + article);
}

/** Visual proxies preserve the sheet family of an unresolved finish. Their nominal stock is marked as suggested. */
export function descriptiveSheetPreview(description: string, allowed: readonly string[]): string | undefined {
  const name = folded(description);
  const admissible = (thickness: number) => statedThicknesses(name).every(value => value === thickness);
  const beige = /беж|кремов|тепл\p{L}*\s+однотон|beige|cream/iu.test(name);
  if (allowed.includes('front') && /\bmdf\b|мдф/iu.test(name) && beige && admissible(18)) return 'front-beige-matte-preview-18';
  if (!allowed.includes('board') || !/лдсп|laminated\s+chipboard/iu.test(name) || !admissible(16)) return;
  if (/дерев|древесн|под\s+дуб|wood[\s-]+(?:decor|grain)/iu.test(name) &&
      !/темн|венге|орех|черн|dark|walnut|wenge/iu.test(name)) return 'board-wood-light-preview-16';
  if (beige) return 'board-beige-matte-preview-16';
}

// Physical stock in unbranded schedule rows, e.g. "Белая ЛДСП, 16 мм".
// Require the sheet family, finish and thickness to agree with a unique catalogue row.
export function printedSheetStock(description: string, allowed: readonly string[]): string | undefined {
  const source = description.normalize('NFKC').toLowerCase().replaceAll('ё', 'е');
  if (/\begger\b|(?<!\p{L})[a-zа-я]\d{3,}/iu.test(source)) return;
  const family = /(?<!\p{L})(лдсп|мдф|хдф|hdf|mdf)(?!\p{L})/u;
  const stockKind = (value: string) => family.exec(value)?.[1].replace('hdf', 'хдф').replace('mdf', 'мдф');
  const stock = stockKind(source);
  const measurements = [...source.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:мм|mm)(?!\p{L})/gu)];
  if (!stock || measurements.length !== 1) return;
  const thickness = Number(measurements[0][1].replace(',', '.'));
  const tones = [
    /(?<!\p{L})бел(?:ая|ый|ое|ые|ой|ого|ую)?(?!\p{L})/u,
    /(?<!\p{L})графит(?:овый|овая|ного)?(?!\p{L})/u,
    /(?<!\p{L})антрацит(?:овый|овая)?(?!\p{L})/u,
    /(?<!\p{L})натуральн(?:ый|ая|ое)(?!\p{L})/u,
    /(?<!\p{L})шалфей(?!\p{L})/u,
    /(?<!\p{L})слоновая\s+кость(?!\p{L})/u,
    /(?<!\p{L})дуб(?!\p{L})/u,
  ].filter(tone => tone.test(source));
  if (!tones.length) return;
  let residue = source.replace(family, ' ').replace(measurements[0][0], ' ');
  for (const tone of tones) residue = residue.replace(tone, ' ');
  if (residue.replace(/(?<!\p{L})(?:материал|цвет|декор|плита|толщин(?:а|ой)|накладная|накладной|вкладная)(?!\p{L})/gu, ' ')
    .replace(/[\s\p{P}]/gu, '')) return;
  const matches = materialOptions().filter(item => allowed.includes(item.kind) && item.thickness === thickness &&
    stockKind(item.name.toLowerCase()) === stock && tones.every(tone => tone.test(item.name.toLowerCase())));
  if (matches.length === 1) return matches[0].id;
}

export type PhotoMaterialSchedule = {
  veneeredFronts: boolean;
  veneeredOpen: boolean;
  enamelFronts: boolean;
  carcassBrands: string[];
  matchingDecor?: string;
  ral?: string;
};

const oakVeneer = /шпон\p{L}*\s+(?:натуральн\p{L}*\s+)?дуб\p{L}*|дубов\p{L}*\s+(?:натуральн\p{L}*\s+)?шпон\p{L}*|oak\s+veneer/iu;
const openMarker = /(?:открыт\p{L}*\s+(?:часть|секци\p{L}*|отсек\p{L}*)|ниш\p{L}*)\s*[:—–-]?\s*/iu;

export function photoMaterialSchedule(lines: readonly string[]): PhotoMaterialSchedule {
  const evidence = lines.join('\n').normalize('NFKC').replaceAll('ё', 'е');
  const open = [...evidence.split(/[;\n.]/u).flatMap(line => {
    const marker = openMarker.exec(line);
    return marker ? [line.slice(marker.index + marker[0].length).split(/(?<!\p{L})(?:корпус|фасады|ручки|фурнитура)(?!\p{L})/iu)[0]] : [];
  })];
  const main = evidence.split(/[;\n.]/u).map(line => line.split(openMarker)[0])
    .filter(line => /фасад|створ|двер[ьи]|drawer fronts?/iu.test(line));
  const rails = new Set<string>();
  for (const line of evidence.split(/[;\n.]/u)) {
    if (!/корпус|внутренн\p{L}*\s+лдсп/iu.test(line)) continue;
    const core = line.split(/(?<!\p{L})фасад\p{L}*|петли|фурнитура/iu)[0];
    if (/экстраверт|extraver[tc]/iu.test(core)) rails.add('Экстраверт');
    if (/кроноспан|kronospan/iu.test(core)) rails.add('Кроноспан');
  }
  const colors = [...new Set([...evidence.matchAll(/\bRAL\s*([1-9]\d{3})(?!\d)/giu)].map(match => match[1]))];
  const matchingDecor = /(?:цвет|тонировк\p{L}*)\s+(?:под|в\s+тон)\s+(?:ЛДСП\s+)?((?:Egger|Эггер)\s+(?:дуб\s+)?[\p{L}\d-]+)(?=\s|[,.!?;]|$)/iu.exec(evidence)?.[1];
  return { veneeredFronts: main.some(line => oakVeneer.test(line) && !/без\s+шпона|вместо\s+шпона/iu.test(line)),
    veneeredOpen: open.some(line => oakVeneer.test(line)),
    enamelFronts: main.some(line => /эмал\p{L}*|\bRAL\b|enamel/iu.test(line) && !/без\s+эмали|вместо\s+эмали/iu.test(line)),
    carcassBrands: [...rails], ...(matchingDecor && { matchingDecor }), ...(colors.length === 1 && { ral: colors[0] }) };
}
