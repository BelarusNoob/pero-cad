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
const lower = /(?:\b(?:bottom|underside)\b|(?<!\p{L})низ(?:а|ом)?(?!\p{L})|нижн\p{L}*\s+(?:кромк|поверхност|гран|кра)|зазор\p{L}*\s+(?:под|от\s+пола)|подъем\p{L}*\s+(?:корпус|издели))/iu;
const upper = /(?:\btop\b|(?<!\p{L})верх(?:а|ом)?(?!\p{L})|верхн\p{L}*\s+(?:кромк|поверхност|гран|кра))/iu;
const middle = /(?:центр|середин|средн\p{L}*\s+ось|геометрическ\p{L}*\s+ось)\p{L}*\s+(?:корпус|издели|тумб|консол|шкаф)|\b(?:cabinet|unit)\s+cent(?:er|re)\b/iu;
const fastener = /(?:ось|центр|уровень|отметк\p{L}*|высот\p{L}*)\s+(?:монтажн\p{L}*\s+)?(?:шин|рейк|крепеж|креплен|отверсти|кронштейн|навес)|\b(?:rail|fixing|bracket)\s+(?:axis|height|center|centre)\b/iu;
const number = String.raw`(\d+(?:[.,]\d+)?)\s*(мм|см|м|mm|cm|m)(?!\p{L})`;
const labelled = new RegExp(String.raw`(?:на\s+(?:высоте|отметке)|(?:высота\s+подвеса|отметка|зазор)\s*(?:низа|верха|центра|от\s+пола)?\s*[:=—–-]?|(?:над\s+полом|от\s+пола)(?:\s+на)?|\bat\s+(?:a\s+height\s+of\s+)?)\s*${number}`, 'iu');
const fromFloor = new RegExp(String.raw`${number}\s*(?:от|над|above)\s+(?:пол\p{L}*|(?:the\s+)?floor)`, 'iu');

/** Read the installation datum separately from the physical height of the product. */
export function readCaseworkMountDatum(text: string): CaseworkMountDatum | undefined {
  const source = text.normalize('NFKC').replaceAll('ё', 'е');
  const floorTo= /от\s+(?:чистового\s+)?пола\s+до\s+(низа|верха|центра)(?:\s+(?:корпуса|изделия|тумбы|шкафа|консоли))?\s*[:=—–-]?\s*(\d+(?:[.,]\d+)?)\s*(мм|см|м|mm|cm|m)(?!\p{L})/iu;
  if (!needsInstallationDatum(source) && !floorTo.test(source)) return;
  const datums = new Map<string, CaseworkMountDatum>();
  for (const clause of source.split(/[;!?\n]|[.,](?!\d)/u)) {
    if (/примерно|приблизительн|около|ориентировочн|\babout\b/iu.test(clause)) continue;
    const axis = fastener.test(clause) ? 'hardware' : middle.test(clause) ? 'center' : upper.test(clause) ? 'top' : 'bottom';
    if (!needsInstallationDatum(clause) && !fastener.test(clause) && !middle.test(clause) && !upper.test(clause) && !lower.test(clause)) continue;
    const floorMatch=floorTo.exec(clause);
    const match = floorMatch?[floorMatch[0],floorMatch[2],floorMatch[3]]:labelled.exec(clause) ?? fromFloor.exec(clause);
    if (!match) continue;
    const value = Number(match[1].replace(',', '.')), unit = match[2].toLowerCase();
    const heightMm = value * (unit === 'см' || unit === 'cm' ? 10 : unit === 'м' || unit === 'm' ? 1000 : 1);
    if (heightMm <= 0 || heightMm > 24_000) continue;
    datums.set(axis + ':' + heightMm, { heightMm, axis });
  }
  return datums.size === 1 ? [...datums.values()][0] : undefined;
}
