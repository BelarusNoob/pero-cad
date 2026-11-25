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
