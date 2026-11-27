import type { KitchenRun } from './kitchen-layout.js';
import type { SourceNote } from './reference-context.js';

type RequirementNote = { role: SourceNote['role']; requirements: readonly string[] };
type MeasurementNote = RequirementNote & { measured?: readonly SourceNote['measured'][number][] };

const words: Record<string, number> = {
  ноль: 0, один: 1, два: 2, две: 2, двумя: 2, три: 3, тремя: 3, четыре: 4, четырьмя: 4,
  пять: 5, пятью: 5, шесть: 6, семь: 7, восемь: 8, девять: 9, десять: 10, одиннадцать: 11,
  двенадцать: 12, тринадцать: 13, четырнадцать: 14, пятнадцать: 15, шестнадцать: 16,
  семнадцать: 17, восемнадцать: 18, девятнадцать: 19, двадцать: 20,
};
const number = `(?:[0-9]{1,3}|${Object.keys(words).join('|')})`;
const adjective = '(?:выдвижн|обычн|стандартн|нижн|внутренн|мебельн|кухонн)[а-я]*';
const drawer = 'ящик(?:ами|ах|ам|ов|а|и)?';
const start = '(?<![\\p{L}\\p{N}])';
const end = '(?![\\p{L}\\p{N}])';
const countFirst = `${start}(?<count>${number})(?:\\s+шт\\.?)?\\s+(?:${adjective}\\s+){0,3}${drawer}${end}`;
const drawerFirst = `${start}ящик(?:а|ов|и)?${end}(?:\\s+[a-z][a-z0-9-]{1,18}${end})?[\\s:—–=-]+(?<count>${number})${end}`;
const specification = /^(?:тз|по тз|карточка\s+(?:тз|комплектации)|спецификация)\s*[:—–-]/u;

function normalized(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/ё/g, 'е');
}
function isSpecificationText(note: RequirementNote, value: string) {
  return note.role === 'specification' || note.role === 'mixed' && specification.test(normalized(value).trim());
}
function sources(text: string, notes: readonly RequirementNote[]) {
  return [text, ...notes.flatMap(note => note.requirements.filter(value => isSpecificationText(note, value)))];
}
function clauses(text: string) {
  return normalized(text).replace(/шт\.(?=\s|$)/gu, 'шт').split(/[\n;!?]+|(?<!\d)\.(?!\d)/u);
}

function scope(text: string) {
  const options: [RegExp, string][] = [
    [/(?<![а-я])остров[аеуы]?(?![а-я])/u, 'island'], [/нижн[а-я]*\s+(?:ярус|ряд|шкаф)/u, 'lower'],
    [/верхн[а-я]*\s+(?:ярус|ряд|шкаф)/u, 'upper'], [/слева|лев[а-я]*\s+(?:ряд|секци|половин)/u, 'left'],
    [/справа|прав[а-я]*\s+(?:ряд|секци|половин)/u, 'right'],
  ];
  return options.filter(([pattern]) => pattern.test(text)).map(([, name]) => name);
}

type Count = { value: number; total: boolean; scopes: string[] };

function candidateCounts(value: string): Count[] {
  const results: Count[] = [];
  for (const line of clauses(value)) {
    const matches = [countFirst, drawerFirst].flatMap(pattern => [...line.matchAll(new RegExp(pattern, 'gu'))]);
    for (const match of matches) {
      const at = match.index ?? 0;
      const before = line.slice(0, at).trimEnd();
      const after = line.slice(at + match[0].length).trimStart();
      const remainder = after.replace(/^шт(?:\s+|$)/u, '');
      const localBefore = before.split(/[,;]|(?:^|\s)(?:и|а|плюс)\s+/u).at(-1) ?? '';
      const total = /(?:^|\s)(?:всего|итого|суммарно|в сумме|общее количество)\s*[:=—–-]?\s*$/u.test(localBefore) ||
        /(?:^|\s)общее\s+количество\s+ящик/u.test(line);
      const qualifier = /(?:^|\s)(?:по|от|до|свыше|более|менее|больше|меньше|минимум|максимум|около|примерно|приблизительно|порядка|или|либо|не|двадцать|тридцать|сорок|пятьдесят|шестьдесят|семьдесят|восемьдесят|девяносто)\s*$/u;
      if (qualifier.test(localBefore) || /\d\s*[-–—/,\.]\s*$|[~≈]\s*$/u.test(before) ||
          /^[-–—/,\.]\s*\d|^(?:или|либо)\s|^\+|^(?:(?:мм|см|м|mm|cm|кг|kg|руб)(?!\p{L})|₽|%)/u.test(after)) continue;
      if (/(?:^|\s)(?:можно|например|возможно)(?:\s|$)|(?:^|\s)вариант(?:\s+с)?\s*$/u.test(localBefore)) continue;
      if (/(?:мусор|ведр|сортиров|кофемашин|колонн|лоток|сушк)/u.test(localBefore) ||
          /^(?:для|под|в)\s+(?:(?:встроенн|выдвижн|мусорн|высок)[а-я]*\s+){0,2}(?:мусор|ведр|сортиров|кофемашин|колонн|лотк|сушк)/u.test(remainder)) continue;
      if (!total && (/^\s*(?:в\s+кажд|на\s+(?:кажд|модул|шкаф|секци)|из\s+расчета)/u.test(remainder) ||
          /(?:в\s+кажд[а-я]*\s+|на\s+кажд[а-я]*\s+)[^,;]*$/u.test(localBefore))) continue;
      const token = match.groups!.count;
      results.push({ value: words[token] ?? Number(token), total, scopes: scope(localBefore + ' ' + after.split(/[,:]/u)[0]) });
    }
  }
  return results;
}

function single(values: number[]): number | undefined {
  const distinct = new Set(values);
  return distinct.size === 1 ? values[0] : undefined;
}

export function requiredDrawerCount(userText: string, notes: readonly RequirementNote[]): number | undefined {
  const counts = sources(userText, notes).flatMap(candidateCounts);
  const totals = counts.filter(c => c.total);
  if (totals.length) return single([...totals, ...counts.filter(c => !c.scopes.length)].map(c => c.value));
  const scopes = new Set(counts.flatMap(c => c.scopes));
  return scopes.size > 1 ? undefined : single(counts.map(c => c.value));
}

/** A row may consume the complete signed count even when the same total is repeated in another line of the card. */
export function soleDrawerRow(userText:string,notes:readonly RequirementNote[]): 'lower'|'island'|'upper'|undefined {
  const count=requiredDrawerCount(userText,notes);
  if(count===undefined)return;
  const scoped=sources(userText,notes).flatMap(candidateCounts).filter(item=>item.scopes.length);
  const rows=[...new Set(scoped.flatMap(item=>item.scopes.filter(scope=>['lower','upper','island'].includes(scope))))];
  const [row]=rows;
  if(rows.length===1&&scoped.some(item=>item.value===count&&item.scopes.includes(row)))
    return row as 'lower'|'island'|'upper';
}

export function signedShowcaseLighting(userText:string,notes:readonly RequirementNote[]):number|undefined {
  const values=[];
  const header=/верхн\p{L}*\s+(?:фасад|витрин|стекл)\p{L}*|(?:подсветк|освещени)\p{L}*\s+витрин|showcase lighting/iu;
  const next=/^\s*(?:рамочн\p{L}*\s+фасад|нижн\p{L}*\s+(?:фасад|ярус)|глух\p{L}*\s+фасад|столешниц|наполнен|корпус)\p{L}*/iu;
  for(const content of [userText,...notes.filter(note=>note.role==='specification').map(note=>note.requirements.join('\n'))]){
    let showcase=false;
    for(const row of content.split(/[\n;]+/u)){
      if(header.test(row))showcase=true;
      else if(next.test(row))showcase=false;
      if(!showcase||!/\bLED\b|подсветк|светодиод|освещени/iu.test(row))continue;
      for(const match of row.matchAll(/(?<!\d)([2-6]\d{3})\s*°?\s*[kк](?!\p{L})/giu))values.push(Number(match[1]));
    }
  }
  return single(values.filter(value=>value>=2200&&value<=6500));
}

export function signedKitchenContents(brief:string,notes:readonly RequirementNote[]) {
  const written=sources(brief,notes);
  const count=(item:string)=>single(written.flatMap(text=>clauses(text).flatMap(line=>
    [...line.matchAll(new RegExp(`${start}(?<quantity>${number})\\s+${item}${end}`,'gu'))].flatMap(match=>{
      const value=words[match.groups!.quantity]??Number(match.groups!.quantity);
      return Number.isSafeInteger(value)&&value>=1&&value<=8?[value]:[];
    }))));
  const kitchenText=written.join('\n').replace(/шт\.(?=[\s—–-])/giu,'шт');
  return {
    cutlery:count('лот(?:ок|ка|ков)\\s+(?:для|под)\\s+(?:столов[а-я]*\\s+)?прибор[а-я]*'),
    dryers:count('суш(?:к[а-я]*|ител[а-я]*)\\s+(?:с\\s+)?нижн[а-я]*\\s+креплен[а-я]*'),
    bins:count('(?:мусорн[а-я]*\\s+вед[её]?р[а-я]*|вед[её]?р[а-я]*\\s+(?:для|под)\\s+мусор[а-я]*)'),
    drawerBrand:/ящик\p{L}*[^.\n!?]{0,72}\bBOYARD\b|\bBOYARD\b[^.\n!?]{0,52}ящик/iu.test(kitchenText)?'BOYARD':undefined,
  };
}

/** Shelves specified for an opaque lower bay have to survive reservation of a different mechanism. */
export function hasSpecifiedLowerShelves(brief:string,notes:readonly RequirementNote[]) {
  return sources(brief,notes).flatMap(clauses).some(line=>{
    if(!/(?<!\p{L})(?:полк\p{L}*|полок|shel(?:f|ves))(?!\p{L})/u.test(line))return false;
    const placement=scope(line);
    return placement.includes('lower')||!placement.some(value=>value==='upper'||value==='island')&&
      !/(?:полк\p{L}*\s+(?:для|под)\s+(?:кофемашин|микроволн)|(?:полк\p{L}*|полок)\s+(?:в|для)\s+витрин)/u.test(line);
  });
}

export function ordinaryDrawers(run: Pick<KitchenRun, 'modules'>): number {
  let total = 0;
  for (const module of run.modules) {
    const sections = (module.zones ?? [module]).filter(section => section.kind === 'drawers' || section.kind === 'doors');
    for (const section of sections) total += section.drawers ?? (section.kind === 'drawers' ? 3 : 0);
    if (!module.zones || module.drawers === undefined) continue;
    const dedicated = sections.filter(section => section.kind === 'drawers' || section.drawers !== undefined);
    const candidates = dedicated.length ? dedicated : sections;
    // The compiler only transfers a parent count to a single unassigned drawer section.
    if (candidates.length === 1 && candidates[0].drawers === undefined)
      total += module.drawers - (candidates[0].kind === 'drawers' ? 3 : 0);
  }
  return total;
}

const column = '(?:(?:высок[а-я]*\\s+)?(?:выдвижн|выкатн)[а-я]*(?:\\s+высок[а-я]*)?\\s+(?:колонн|пенал)[а-я]*|(?:колонн|пенал)[а-я]*[\\s‑-]+карго|высок[а-я]*\\s+карго)';
const physicalLength = `([0-9]{1,5}(?:[.,][0-9]+)?)\\s*(мм|см|м|mm|cm|m)${end}`;
const width = new RegExp(`${start}(?:ширин[а-я]*\\s+${column}|${column}(?:\\s*[:—–-]\\s*|\\s+)ширин[а-я]*)\\s*[:=—–-]?\\s*${physicalLength}`, 'gu');
const nominal = new RegExp(`${start}${column}\\s*[:=—–-]?\\s*${physicalLength}(?=\\s*(?:[;,.]|$))`, 'gu');

export function specifiedPulloutColumnWidths(userText:string,notes:readonly MeasurementNote[]):number[] {
  const written = sources(userText, notes).flatMap(text => clauses(text).flatMap(line =>
    [width,nominal].flatMap(pattern => Array.from(line.matchAll(pattern)).flatMap(match => {
      const before=line.slice(0,match.index).trimEnd().split(',').at(-1)??'';
      const factor=/^[сc]/u.test(match[2])?10:match[2].length===1?1000:1;
      return /(?:^|\s)(?:без|вместо|исключить|убрать|не\s+добавлять)\s*$/u.test(before)?[]:
        [Math.round(Number(match[1].replace(',', '.'))*factor*1000)/1000];
    }))));
  const measured = notes.flatMap(note => (note.measured ?? []).flatMap(({ label, mm }) => {
    const value = normalized(label);
    return isSpecificationText(note, label) && /ширин/u.test(value) && !/высот|глубин|толщин|длин/u.test(value) &&
      new RegExp(column, 'u').test(value) ? [mm] : [];
  }));
  return [...new Set([...written,...measured].filter(value=>Number.isFinite(value)&&value>0))];
}

export function requiredPulloutColumnWidth(userText: string, notes: readonly MeasurementNote[]): number | undefined {
  return single(specifiedPulloutColumnWidths(userText,notes));
}
