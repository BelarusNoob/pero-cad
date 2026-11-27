export type CaseworkMountDatum = { heightMm: number; axis: 'bottom' | 'top' | 'center' | 'hardware' };

const installation = /подвес|навес|(?:креп|закреп|монтаж)\p{L}*[^.;!?\n]{0,35}(?:к|на)\s+стен|wall[- ]mount|кронштейн|монтажн\p{L}*\s+шин/iu;
const casterMount = /на\s+кол[её]с|роликов\p{L}*\s+опор|\bon\s+cast[eo]rs?\b/iu;
export function explicitCasterSupport(text:string) {
  if (/(?:без|не\s+на)\s+(?:кол[её]с|ролик)/iu.test(text)) return false;
  if (casterMount.test(text)) return true;
  const statement=/(?:тумб|корпус|шкаф|тележк|комод|консол|издели)\p{L}*([^.;!?\n]{0,35})\s+на\s+(?:поворотн\p{L}*\s+)?роликах(?!\p{L})/iu.exec(text);
  return !!statement&&!/ящик|створк|двер|направляющ/iu.test(statement[1]);
}

const needsInstallationDatum = (text:string) => installation.test(text) || explicitCasterSupport(text) || /\bcast[eo]rs?\b/iu.test(text);
const build = String.raw`(?:сдела(?:й|йте)|постро(?:й|йте)|собер(?:и|ите)|спроектиру(?:й|йте)|смоделиру(?:й|йте)|изготов(?:ь|ьте)|нужно)`;
const closedBody = new RegExp(String.raw`(?:^|[.;!?\n]\s*)\s*(?:пожалуйста\s*,?\s*)?(?:${build}\s+(?:мне\s+)?(?:только\s+)?(?:корпус|каркас)\s+(?:и|с|вместе\s+с)\s+(?:выдвижн\p{L}*\s+)?(?:ящик|двер|фасад|полк|наполнен)\p{L}*|(?:${build}\s+)?только\s+(?:сам\s+)?(?:корпус|каркас)(?!\p{L}))`, 'iu');
const supportOrder = /(?:(?:на|с|со|вместе\s+с)\s+(?:(?:\d+|\p{L}+)\s+){0,3}(?:ножк|цокол|опор)|(?:ножк|опор|цокол)\p{L}*\s+(?:высотой|\d+\s*(?:мм|см))|высот\p{L}*\s+(?:ножек|опор|цокол)|(?:добав|постав|сдела|установ)\p{L}*\s+(?:отдельн\p{L}*\s+)?(?:ножк|опор|цокол)|стои\p{L}*\s+на\s+пол|\bfloor-standing\b)/iu;

export function requestsCabinetBodyOnly(text: string) {
  const source = text.normalize('NFKC');
  if (!closedBody.test(source)) return false;
  const excluded = /(?:без|не\s+(?:на|добавляй|строить|делай|моделируй))\s+(?:нож|опор|цокол|подвес|навес|креп|кол[её]с|ролик)\p{L}*/giu;
  return !source.replace(excluded, ' ').split(/[.;!?\n]|,\s+(?:а|но)\s+/u).some(clause =>
    !/^\s*(?:не\s+(?:добавля|дела|подвешива|монти|нуж)|без\s+|убери)/iu.test(clause) &&
    (installation.test(clause) || explicitCasterSupport(clause) || supportOrder.test(clause)));
}

export function cabinetBodyLabel(label: string) {
  const mounting = /^(?:(?:на\s+)?(?:ножк|опор|цокол|кол[её]с|ролик)|подвес|навес)\p{L}*(?:\s|$)/iu;
  return label.split(/\s*,\s*/u).filter((part,i)=>i===0||!mounting.test(part)).join(', ')
    .replace(/^(?:подвесн|навесн|напольн)\p{L}*\s+/iu, '').trim() || 'Корпус';
}

const lower = /(?:\b(?:bottom|underside)\b|(?<!\p{L})низ(?:а|ом)?(?!\p{L})|нижн\p{L}*\s+(?:кромк|поверхност|гран|кра)|зазор\p{L}*\s+(?:под|от\s+пола)|подъем\p{L}*\s+(?:корпус|издели))/iu;
const upper = /(?:\btop\b|(?<!\p{L})верх(?:а|ом)?(?!\p{L})|верхн\p{L}*\s+(?:кромк|поверхност|гран|кра))/iu;
const middle = /(?:центр|середин|средн\p{L}*\s+ось|геометрическ\p{L}*\s+ось)\p{L}*\s+(?:корпус|издели|тумб|консол|шкаф)|\b(?:cabinet|unit)\s+cent(?:er|re)\b/iu;
const fastener = /(?:ось|центр|уровень|отметк\p{L}*|высот\p{L}*)\s+(?:монтажн\p{L}*\s+)?(?:шин|рейк|крепеж|креплен|отверсти|кронштейн|навес)|\b(?:rail|fixing|bracket)\s+(?:axis|height|center|centre)\b/iu;
const number = String.raw`(\d+(?:[.,]\d+)?)\s*(мм|см|м|mm|cm|m)(?!\p{L})`;
const labelled = new RegExp(String.raw`(?:на\s+(?:высоте|отметке)|(?:высота\s+подвеса|отметка|зазор)\s*(?:низа|верха|центра|от\s+пола)?\s*[:=—–-]?|(?:над\s+полом|от\s+пола)(?:\s+на)?|\bat\s+(?:a\s+height\s+of\s+)?)\s*${number}`, 'iu');
const fromFloor = new RegExp(String.raw`${number}\s*(?:от|над|above)\s+(?:пол\p{L}*|(?:the\s+)?floor)`, 'iu');
const namedCabinet = String.raw`(?:корпуса|каркаса|шкафа|тумбы|комода|консоли|пенала|изделия)`;
const lowerFace = String.raw`(?:низ(?:а)?|нижн\p{L}*\s+(?:кромк\p{L}*|гран\p{L}*|поверхност\p{L}*|плоскост\p{L}*|край))\s+(?:(?:самого|закрытого)\s+)?${namedCabinet}(?!\p{L})`;
const signedNumber = String.raw`([−-]?\d+(?:[.,]\d+)?)\s*(мм|см|м|mm|cm|m)(?!\p{L})`;
const floor = String.raw`(?:чистового\s+)?пол(?:а|ом)(?!\p{L})`;
const bottomFromFloor = [
  new RegExp(String.raw`(?:от\s+${floor}\s+до\s+${lowerFace}|${lowerFace}\s+от\s+${floor})\s*[:=—–]?\s*${signedNumber}`, 'iu'),
  new RegExp(String.raw`${lowerFace}\s+на\s+(?:высоте|отметке)\s+${signedNumber}`, 'iu'),
  new RegExp(String.raw`${lowerFace}\s+${signedNumber}\s+(?:от|над)\s+${floor}`, 'iu'),
];

const inMillimetres = (amount: string, suffix:string) => {
  const value = Number(amount.replace(',', '.').replace('−','-')), unit = suffix.toLowerCase();
  return value * (unit === 'см' || unit === 'cm' ? 10 : unit === 'м' || unit === 'm' ? 1000 : 1);
};

export function namedCaseworkBottomDatums(text: string) {
  return [...new Set(text.normalize('NFKC').split(/[;!?\n]|[.,](?!\d)/u).flatMap(clause => {
    if (/примерно|приблизительн|около|ориентировочн|\babout\b/iu.test(clause)) return [];
    const found = bottomFromFloor.map(pattern=>pattern.exec(clause)).find(Boolean);
    return found ? [inMillimetres(found[1], found[2])] : [];
  }))];
}

/** Read the installation datum separately from the physical height of the product. */
export function readCaseworkMountDatum(text: string): CaseworkMountDatum | undefined {
  const source = text.normalize('NFKC').replaceAll('ё', 'е');
  const explicitBottoms = namedCaseworkBottomDatums(source);
  const floorTo= /от\s+(?:чистового\s+)?пола\s+до\s+(низа|верха|центра)(?:\s+(?:корпуса|изделия|тумбы|шкафа|консоли))?\s*[:=—–-]?\s*(\d+(?:[.,]\d+)?)\s*(мм|см|м|mm|cm|m)(?!\p{L})/iu;
  if (!needsInstallationDatum(source) && !floorTo.test(source))
    return explicitBottoms.length===1&&explicitBottoms[0]>=0&&explicitBottoms[0]<=24000 ? {axis:'bottom',heightMm:explicitBottoms[0]} : undefined;
  const datums = new Map<string, CaseworkMountDatum>();
  for (const clause of source.split(/[;!?\n]|[.,](?!\d)/u)) {
    if (/примерно|приблизительн|около|ориентировочн|\babout\b/iu.test(clause)) continue;
    const axis = fastener.test(clause) ? 'hardware' : middle.test(clause) ? 'center' : upper.test(clause) ? 'top' : 'bottom';
    if (!needsInstallationDatum(clause) && !fastener.test(clause) && !middle.test(clause) && !upper.test(clause) && !lower.test(clause)) continue;
    const floorMatch=floorTo.exec(clause);
    const match = floorMatch?[floorMatch[0],floorMatch[2],floorMatch[3]]:labelled.exec(clause) ?? fromFloor.exec(clause);
    if (!match) continue;
    const heightMm = inMillimetres(match[1],match[2]);
    if (heightMm <= 0 || heightMm > 24_000) continue;
    datums.set(axis + ':' + heightMm, { heightMm, axis });
  }
  return datums.size === 1 ? [...datums.values()][0] : undefined;
}
