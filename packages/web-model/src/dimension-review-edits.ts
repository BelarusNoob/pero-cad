import { visiblePhotoWidthBasis, type DimensionGroup, type DimensionValue } from './dimension-review-types.js';
import { namedReferenceDimensions, requestsReferenceScale } from './reference-measurements.js';

const normalize = (text:string) => text.normalize('NFKC').toLowerCase().replaceAll('ё','е');
const numbers = /(?<![\p{L}\d])(-?\d+(?:[.,]\d+)?)\s*(мм|см|mm|cm|м(?!\p{L}))?(?![\p{L}\d])/giu;
const roleWords = {
  width:/шир(?:ин|е|ок)/u, height:/выс(?:от|отн|ок)|выше|ниже/u, depth:/глуб(?:ин|же)|вылет/u,
  thickness:/толщ|толст|тоньше/u, pitch:/шаг|межосев/u, length:/(?<!\p{L})длинн?(?:а|у|ы|е|ой|нее)(?!\p{L})/u,
} as const;
const partWords = {
  door:/двер|полотн|проем/u, slat:/рейк|реек|рееч/u, insert:/встав|рельеф|бусин|шарик/u, light:/подсвет|профил[ья]\s+(?:свет|led)|лента|светов/u,
  frame:/обвязк|перемыч|рамк/u, shelf:/полк|полок/u, cabinet:/корпус|шкаф|издели|перегородк|панел|тумб/u,
  worktop:/столешниц/u, support:/опор|ножк/u,
} as const;
const dimensionTypes = (s:string) => Object.entries(roleWords).filter(([,pattern])=>pattern.test(s)).map(([name])=>name);
const componentTypes = (s:string) => Object.entries(partWords).filter(([,pattern])=>pattern.test(s)).map(([name])=>name);
const words = (s:string) => normalize(s).match(/[\p{L}]{4,}/gu) ?? [];

export type DimensionChange = {id:string;valueMm:number;source:'user'|'measured'|'estimated'|'assumed';basis:string};
function target(text:string, groups:DimensionGroup[]): DimensionValue|undefined {
  const phrase=normalize(text), axes=dimensionTypes(phrase), components=componentTypes(phrase);
  if (axes.length>1) return;
  const candidates = groups.flatMap((group,index)=>group.dimensions.map(row=>{
    const name=normalize(row.label), owner=normalize(group.label), id=normalize(row.id);
    const semantic = componentTypes(name+' '+owner);
    const matching=components.filter(key=>semantic.includes(key));
    const axis=dimensionTypes(name);
    if ((axes.length && !axis.includes(axes[0]) && !(axes[0]==='thickness' && id==='depth')) ||
        (components.length && !matching.length)) return {row,score:-1};
    let score=matching.length*10 + (axes.length?8:0);
    if(phrase.includes(name) && name.length>3)score+=8;
    if(phrase.includes(owner) && owner.length>3)score+=6;
    if (phrase.includes(id) && id.length>3) score+=12;
    if (!components.length && ['product','envelope','casework'].includes(group.id) && axes.length) score+=4;
    if (!components.length && index===0 && axes.length) score+=1;
    if (!axes.length && matching.length && (axis.includes('width') || (matching.includes('door') && axis.includes('height')))) score+=3;
    for(const word of words(name)) if(phrase.includes(word))score++;
    return {row,score};
  })).filter(c=>c.score>0).sort((a,b)=>b.score-a.score);
  return candidates[0] && candidates[0].score!==candidates[1]?.score ? candidates[0].row : undefined;
}

export function readDimensionCorrections(text:string, groups:DimensionGroup[]): DimensionChange[]|undefined {
  const phrase=normalize(text).trim();
  if(requestsReferenceScale(phrase) && !groups.some(group=>group.id==='scale-reference' && group.dimensions.some(row=>{
    const name=row.label.replace(/^(?:высота|ширина|длина)\s*(?:·\s*)?/iu,'');
    return Object.keys(namedReferenceDimensions(phrase,name)).length>0;
  })))return;
  if (!phrase || /\?|\b(?:or|maybe)\b|(?:^|\s)(?:или|между|не\s+\d|от\s+\d|до\s+\d+\s*[-–—]|если)(?:\s|$)|\d\s*[-–—]\s*\d/u.test(phrase)) return;
  const approximate=(s:string)=>/примерн|ориентировочн|приблизител|около|[≈~]/iu.test(s);
  const triplet=/(?:^|\s)(\d+(?:[.,]\d+)?)\s*[×хx]\s*(\d+(?:[.,]\d+)?)\s*[×хx]\s*(\d+(?:[.,]\d+)?)\s*(мм|см|м)?[.!]?$/u.exec(phrase);
  const main=groups.find(group=>group.id==='product');
  if (triplet && main && !/рейк|вставк|двер|полк/u.test(phrase)) {
    const k=triplet[4]==='см'?10:triplet[4]==='м'?1000:1;
    const changes: DimensionChange[]=[];
    for(const [i,id] of ['width','height','depth'].entries()){
      if(!main.dimensions.some(row=>row.id===id))return;
      changes.push({id,valueMm:Number(triplet[i+1].replace(',','.'))*k,source:approximate(phrase)?'estimated':'user',
        basis:approximate(phrase)?'Приблизительный габарит указан пользователем, Ш × В × Г.':'Габарит указан пользователем, Ш × В × Г.'});
    }
    return changes;
  }
  const clauses=phrase.split(/\n|;|[.!](?!\d)|,(?!\d)|\s+(?:а|и)\s+/u).filter(s=>s.trim());
  const changes: DimensionChange[]=[];
  for(const clause of clauses) {
    const matches=[...clause.matchAll(numbers)];
    if (!matches.length) {
      if (/^(?:(?:да|нет|подтверждаю|пожалуйста|остальное\s+(?:верно|подходит|оставь|без изменений)|остальн\p{L}*\s+без изменений|оставь\s+остальное|строй|согласен|согласна)[\s,.:—-]*)+$/u.test(clause.trim())) continue;
      return;
    }
    if(matches.length!==1)return;
    const [m]=matches, row=target(clause,groups);
    if(!row)return;
    const quantity=Number(m[1].replace(',','.'))*(['см','cm'].includes(m[2])?10:m[2]==='м'?1000:1);
    const relative=/(?:увелич|уменьш|добав|прибав|убав|сократ|выше|ниже|шире|уже|глубже|меньше|больше)\p{L}*[^.\d]*\sна\s*$/u.test(clause.slice(0,m.index));
    const sign=/(?:уменьш|сократ|убав|ниже|уже|меньше)/u.test(clause)?-1:1;
    const valueMm=relative?row.valueMm+sign*quantity:quantity;
    if (!Number.isFinite(valueMm)||valueMm<=0||valueMm>12000||changes.some(c=>c.id===row.id))return;
    const rough=approximate(clause);
    changes.push({id:row.id,valueMm,source:rough?'estimated':'user',basis:rough?'Приблизительный размер указан пользователем.':'Размер указан пользователем в поправке.'});
  }
  return changes.length?changes:undefined;
}

export function applyDimensionCorrections(groups:DimensionGroup[], changes:DimensionChange[]):DimensionGroup[] {
  const updated=structuredClone(groups), rows=new Map(updated.flatMap(g=>g.dimensions).map(row=>[row.id,row]));
  const dirty=new Set<string>();
  for(const edit of changes) {
    const row=rows.get(edit.id);
    if(!row || dirty.has(edit.id) || !Number.isFinite(edit.valueMm) || edit.valueMm<=0 || edit.valueMm>12000) throw Error('Поправка содержит недопустимый размер.');
    Object.assign(row,{valueMm:edit.valueMm,source:edit.source,basis:edit.basis});
    delete row.scale;
    dirty.add(edit.id);
  }
  // Recompute only the dependency tree of the changed references. Individually fixed values remain independent.
  for(let pass=0;pass<rows.size;pass++){
    let changed=false;
    for(const row of rows.values()){
      if(dirty.has(row.id)||!row.scale||!dirty.has(row.scale.anchorId)||row.source==='measured'||row.source==='user')continue;
      const base=rows.get(row.scale.anchorId)!;
      const mm=Math.round(base.valueMm*row.scale.factor*10)/10;
      if(!Number.isFinite(mm)||mm<=0||mm>12000)throw Error('Проверьте размер ориентира и зависимые размеры.');
      row.valueMm=mm;row.source='estimated';
      row.basis=row.scale.optical?.scope==='visible-width'?visiblePhotoWidthBasis(base.valueMm,row.scale.optical.sourceImage):
        'По пропорции к «'+base.label+'» ('+base.valueMm+' мм).';
      dirty.add(row.id);changed=true;
    }
    if(!changed)break;
  }
  return updated;
}

export function needsDimensionReviewImages(text:string, groups:DimensionGroup[]):boolean {
  return (requestsReferenceScale(text) || /фото|кадр|ракурс|изображени|крупн\p{L}*\s+план|ориентир|относительно\s+двер|по\s+двери|сравни|сопостав|на\s+референсе/iu.test(text)) &&
    !readDimensionCorrections(text,groups);
}
