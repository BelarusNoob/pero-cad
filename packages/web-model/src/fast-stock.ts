import { materialOptions } from './spec.js';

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
