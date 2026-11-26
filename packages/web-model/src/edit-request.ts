const normalization = (text:string) => text.normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё','е');

export type EditRequest = { number: number; text: string; kinds: EditKind[] };
export type EditKind = 'move' | 'size' | 'shelf' | 'material' | 'edge' | 'corner' | 'drill' | 'mill' |
  'remove' | 'add' | 'open' | 'handle' | 'name';

const readings: [EditKind, RegExp][] = [
  ['shelf', /(?<!\p{L})(?:полк\p{L}*|полок)(?!\p{L})/u],
  ['material', /(?<!\p{L})(?:перекрас\p{L}*|покрас\p{L}*|перецвет\p{L}*|(?:цвет|оттенок|материал|текстур|декор|фактур|прожилк)\p{L}*)(?!\p{L})/u],
  ['edge', /(?<!\p{L})кромк\p{L}*(?!\p{L})/u],
  ['corner', /(?<!\p{L})(?:скруг\p{L}*|округл\p{L}*|закруг\p{L}*|фаск\p{L}*)(?!\p{L})/u],
  ['drill', /(?<!\p{L})(?:сверл\p{L}*|присадк\p{L}*|отверсти\p{L}*)(?!\p{L})/u],
  ['mill', /(?<!\p{L})(?:фрезер\p{L}*|выборк\p{L}*|паз\p{L}*)(?!\p{L})/u],
  ['handle', /(?<!\p{L})(?:ручк\p{L}*|ручек|рукоят\p{L}*|захват\p{L}*)(?!\p{L})/u],
  ['move', /(?<!\p{L})(?:смест\p{L}*|сдвин\p{L}*|передвин\p{L}*|перемест\p{L}*|передвин\p{L}*|перенес\p{L}*|перестав\p{L}*|подвин\p{L}*|подним\p{L}*|опуст\p{L}*|выровн\p{L}*|поверн\p{L}*|разверн\p{L}*)(?!\p{L})/u],
  ['size', /(?<!\p{L})(?:габарит\p{L}*|размер\p{L}*|ширин\p{L}*|высот\p{L}*|глубин\p{L}*|толщин\p{L}*|удлин\p{L}*|укорот\p{L}*)(?!\p{L})/u],
  ['open', /(?<!\p{L})(?:выдвин\p{L}*|задвин\p{L}*|открой\p{L}*|закрой\p{L}*|открыть|закрыть)(?!\p{L})/u],
  ['name', /(?<!\p{L})(?:переимен\p{L}*|назови\p{L}*)(?!\p{L})/u],
];
const add = /(?<!\p{L})(?:добав(?:ь|ьте|ить)|созда(?:й|йте|ть)|установ(?:и|ите|ить))(?!\p{L})/u;
const remove = /(?<!\p{L})(?:удал(?:и|ите|ить)|убер(?:и|ите)|сним(?:и|ите|ать))(?!\p{L})/u;
const commandStart = /^(?:(?:и|также|затем|еще|теперь|далее|пожалуйста|только)[,\s]+)*\s*(?:добав|удал|убер|установ|перекрас|покрас|перенес|перестав|перемест|передвин|смест|сдвин|подвин|подним|опуст|выровн|открой|закрой|выдвин|задвин|увелич|уменьш|сократ|смени|замени|поменяй|поставь|измени|поправь|исправь|поверн|скруг|округ|закруг|сними|просверл|сделай|созда|переимен)\p{L}*(?!\p{L})/u;

export function editActionText(text:string) {
  // A continuation such as “не трогай цвет” is a constraint, not another request.
  const preservation = /(?<!\p{L})(?:сохрани\p{L}*|оставь\p{L}*\s+прежн\p{L}*|не\s+(?:меняй|трогай|изменяй|двигай|затрагивай))(?!\p{L})/u;
  return text.split(/[!?;\n]|\.(?!\d)/u).filter(part=>{
    const normalized=normalization(part).trim();
    return commandStart.test(normalized)||!preservation.test(normalized);
  }).join(' ').split(/,\s+(?=[\p{L}«])|\s+и\s+(?=не\s+(?:меняй|трогай|изменяй|двигай|затрагивай))/iu)
    .filter(part=>!preservation.test(normalization(part))||commandStart.test(normalization(part).trim())).join(' ');
}

export function requestedEditKinds(text:string):EditKind[] {
  const value = normalization(editActionText(text));
  const kinds = readings.filter(([, pattern]) => pattern.test(value)).map(([kind]) => kind);
  // “Сними кромку”, “добавь отверстие”, and similar commands already name the operation's subject.
  if (!kinds.length || kinds.every(kind => kind === 'shelf' || kind === 'size' || kind === 'handle')) {
    if (add.test(value)) kinds.push('add');
    if (remove.test(value)) kinds.push('remove');
  }
  return kinds;
}

export function editRequests(value:string): EditRequest[] {
  const text=value.trim();
  if (!text) return [];
  const marks=[...text.matchAll(/(?:^|\s)(\d{1,3})[.)][\t ]+(?=[\p{L}«"\-])/gu)];
  const first=marks[0], numbered=marks.length>0 && first.index!==undefined &&
    (first.index===0 || /[:\n]\s*$/u.test(text.slice(0,first.index+1))) &&
    marks.every((mark,i)=>Number(mark[1])>0 && (i===0 || Number(mark[1])>Number(marks[i-1][1])));
  if(numbered) return marks.map((mark,i)=>{
    const item=text.slice(mark.index!+mark[0].length,marks[i+1]?.index).trim();
    return {number:Number(mark[1]),text:item,kinds:requestedEditKinds(item)};
  });
  const boundaries=/[;\n]+|[.!?]+(?=\s+\p{L})|,\s+(?:а\s+затем|затем|а\s+также)\s+|\s+и\s+(?=(?:добав|убер|удал|перекрас|покрас|перенес|смест|сдвин|выровн|поверн|измен|поменяй|замени|сделай|скруг|просверл)\p{L}*(?!\p{L}))/giu;
  const clauses=text.split(boundaries).map(item=>item.replace(/^[-•]\s+/u,'').trim()).filter(Boolean);
  const items:string[]=[];
  for(const clause of clauses){
    if(!items.length||commandStart.test(normalization(clause)))items.push(clause);
    else items[items.length-1]+='. '+clause;
  }
  return items.map((item,index)=>({number:index+1,text:item,kinds:requestedEditKinds(item)}));
}

export function formatEditReport(rows: { number: number; details: string }[]): string {
  const count=rows.length, ending=new Intl.PluralRules('ru').select(count);
  const noun=ending==='one'?'изменение':ending==='few'?'изменения':'изменений';
  return ['Выполнено '+count+' '+noun+'.',...rows.map(row=>row.number+'. '+row.details)].join('\n');
}
