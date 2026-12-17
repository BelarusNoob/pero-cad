import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { extractConstruction } from './construction-reader.js';
import type { ConstructionCard, LibraryBox } from './construction-search.js';
export { searchConstructions } from './construction-search.js';

type B3d = ReturnType<typeof extractConstruction>;
type Panel = B3d['panels'][number];
type Skp = { coverage: 'partial'; components: {index:number;sizeMm?:number[]|null;name?:string|null}[]; placements: unknown[] };
type Receipt = { id:string; product?:string|null; project:string; ext:string; sha256:string; status?:string|null };
const hash = (value:string) => createHash('sha256').update(value).digest('hex').slice(0,20);
const round = (value:number) => Math.round(value * 10)/10;
const unique = (values:string[]) => [...new Set(values)].sort();

// В открываемый редактором индекс попадают только значения из словарей и измерения.
const families: [RegExp,string][] = [
  [/ящик|выдвиж/iu,'Ящик'], [/пенал/iu,'Пенал'], [/гардероб|шкаф/iu,'Шкаф'], [/кухн|кухон/iu,'Кухня'],
  [/стеллаж/iu,'Стеллаж'], [/комод/iu,'Комод'], [/тумб/iu,'Тумба'], [/столешниц/iu,'Столешница'],
  [/стол/iu,'Стол'], [/полк|полоч/iu,'Полка'], [/фасад|двер/iu,'Фасад'], [/кроват/iu,'Кровать'],
  [/консол/iu,'Консоль'], [/прихож/iu,'Прихожая'],
];
const roles: [RegExp,string][] = [
  [/фасад|двер|створк/iu,'Фасад'], [/полк|полоч/iu,'Полка'], [/боков|бок\.|бок |стойк/iu,'Боковина'],
  [/задн|з\.ст/iu,'Задняя стенка'], [/дно|днище/iu,'Дно'], [/крыш|верх/iu,'Крышка'],
  [/цокол/iu,'Цоколь'], [/царг/iu,'Царга'], [/перегород/iu,'Перегородка'], [/столеш/iu,'Столешница'],
];
const stocks: [RegExp,string][] = [[/лдсп/iu,'ЛДСП'],[/мдф|mdf/iu,'МДФ'],[/хдф|hdf/iu,'ХДФ'],[/дсп/iu,'ДСП'],
  [/стекло/iu,'Стекло'],[/зеркал/iu,'Зеркало'],[/фанер/iu,'Фанера'],[/шпон/iu,'Шпон'],[/массив/iu,'Массив']];
const from = (terms:[RegExp,string][], name?:string|null) => terms.find(([re])=>re.test(name??''))?.[1];
export const constructionTerms = new Set([
  ...[...families,...roles,...stocks].map(([,word])=>word),
  'Корпус','Панель','Компонент','Другой материал','Не подтверждён','Локальные оси','Гиб','Обработка','Кромка',
]);

function describePanel(p:Panel): LibraryBox {
  const shape=p.shape, frame=shape.frame;
  const thickness=frame?.thickness??shape.bend?.thickness??0;
  const sizes=shape.max.map((m,i)=>m-shape.min[i]).sort((a,b)=>a-b);
  const local=frame && [frame.width,frame.height,frame.thickness].sort((a,b)=>a-b);
  const rectangular=!!local && !shape.bend && shape.contours?.length===1 && shape.contours[0].length===4 &&
    shape.contours[0].every(s=>s.type==='line' && (Math.abs(s.start[0]-s.end[0])<.001 || Math.abs(s.start[1]-s.end[1])<.001)) &&
    local.every((v,i)=>Math.abs(v-sizes[i])<.01) && !p.unsupportedEdges && !p.unsupportedCuts && !shape.holes.length && !shape.milling?.length;
  return {role:from(roles,p.name)??'Панель',stock:from(stocks,p.material)??'Другой материал',
    min:shape.min,max:shape.max,thickness:round(thickness),rectangular,edges:shape.edges.length,cuts:p.sourceCuts.length};
}

function makeCard(source:string,kind:ConstructionCard['kind'],scope:ConstructionCard['scope'],path:string,
  family:string,completed:boolean,raw:LibraryBox[],partial:boolean,tags:string[]): ConstructionCard {
  const low=[Infinity,Infinity,Infinity], high=[-Infinity,-Infinity,-Infinity];
  for(const part of raw) for(let i=0;i<3;i++){
    low[i]=Math.min(low[i],part.min[i]);
    high[i]=Math.max(high[i],part.max[i]);
  }
  const [width,height,depth]=high.map((v,i)=>round(v-low[i]));
  const boxes=raw.map(b=>({...b,min:b.min.map((x,i)=>round(x-low[i])),max:b.max.map((x,i)=>round(x-low[i]))}));
  // Координаты отсчитываются от минимума группы. Перенос всей группы не создаёт новый вариант.
  const signature=boxes.map(b=>JSON.stringify([b.role,b.thickness,b.stock,b.rectangular,b.edges,b.cuts,b.min,b.max])).sort();
  const pattern=hash(JSON.stringify([kind,family,signature]));
  return {id:hash(source+'|'+path),source,kind,scope,family,width,height,depth,boxes,completed,
    coverage:partial?'partial':'panels',examples:1,pattern,
    tags:unique([...tags,...boxes.map(p=>p.role),...(boxes.some(b=>b.cuts)?['Обработка']:[]),
      ...(boxes.some(b=>b.edges)?['Кромка']:[])]),materials:unique(boxes.map(p=>p.stock))};
}

function b3dCards(source:string, doc:B3d, completed:boolean) {
  const cards:ConstructionCard[]=[];
  const groups = new Map(doc.groups.map(group=>[group.path,group]));
  const children=new Map<string,Panel[]>();
  for (const p of doc.panels) {
    const seen = new Set<string>();
    let path=p.group;
    while (path && groups.has(path) && !seen.has(path)) {
      seen.add(path);
      const parts=children.get(path)??[];
      parts.push(p); children.set(path,parts);
      path=groups.get(path)?.group;
    }
  }
  const add=(path:string,panels:Panel[],scope:'model'|'assembly',title?:string) => {
    if(!panels.length)return;
    const boxes=panels.map(describePanel);
    const family=from(families,title)??'Корпус';
    const tags=panels.some(p=>p.shape.bend)?['Гиб']:[];
    if (scope==='model') tags.push(...doc.groups.flatMap(g=>from(families,g.name)??[]));
    const partial=doc.coverage!=='panels'||panels.some(p=>p.warning);
    const card=makeCard(source,'b3d',scope,path,family,completed,boxes,partial,tags);
    card.materialized=scope==='assembly' && !doc.truncated && !doc.oversized &&
      !doc.skipped.some(part=>part.path.startsWith(path+'.')) && panels.every(p=>!p.warning && !p.unsupportedEdges && !p.unsupportedCuts);
    cards.push(card);
  };
  add('model',doc.panels,'model',doc.groups.find(g=>!g.group)?.name);
  for(const [path,panels] of children) {
    if(panels.length<2 || panels.length===doc.panels.length)continue;
    add(path,panels,'assembly',groups.get(path)?.name);
  }
  return cards;
}

function skpCards(source:string, doc:Skp, completed:boolean) {
  return doc.components.flatMap(part=>{
    const size=part.sizeMm;
    if(!size||size.length!==3||!size.every(v=>Number.isFinite(v)&&v>0))return [];
    const role=from(families,part.name)??'Компонент';
    return [makeCard(source,'skp','component',String(part.index),role,completed,[{
      role,stock:'Не подтверждён',thickness:0,min:[0,0,0],max:[size[0],size[2],size[1]],rectangular:false,edges:0,cuts:0,
    }],true,['Локальные оси'])];
  });
}

/** Одна строка на вложение, одна геометрия на хеш. Реальные идентификаторы остаются в закрытом SQLite. */
export function collectLibrary(db:DatabaseSync, receipts:Receipt[], load:(sha:string,ext:string)=>B3d|Skp|undefined) {
  db.exec('PRAGMA foreign_keys=ON; BEGIN;');
  try {
    db.exec('CREATE TABLE models(sha TEXT PRIMARY KEY, format TEXT, coverage TEXT, document TEXT);'+
      'CREATE TABLE sources(id TEXT PRIMARY KEY, project TEXT, product TEXT, status TEXT, sha TEXT REFERENCES models);'+
      'CREATE TABLE panels(sha TEXT REFERENCES models, path TEXT, role TEXT, stock TEXT, thickness REAL, geometry TEXT, PRIMARY KEY(sha,path));'+
      'CREATE TABLE cards(id TEXT PRIMARY KEY, sha TEXT REFERENCES models, family TEXT, width REAL, height REAL, depth REAL, pattern TEXT, card TEXT);'+
      'CREATE INDEX by_type ON cards(family,width,height,depth); CREATE INDEX by_stock ON panels(stock,thickness);');
    const model = db.prepare('INSERT INTO models VALUES(?,?,?,?)');
    const link = db.prepare('INSERT INTO sources VALUES(?,?,?,?,?)');
    const panel = db.prepare('INSERT INTO panels VALUES(?,?,?,?,?,?)');
    const card = db.prepare('INSERT INTO cards VALUES(?,?,?,?,?,?,?,?)');
    const rows = new Map<string,Receipt[]>();
    for(const entry of receipts) {
      if(!/^[a-f0-9]{64}$/.test(entry.sha256)||!['b3d','skp','skb'].includes(entry.ext))throw Error('Некорректная запись описи.');
      const list=rows.get(entry.sha256)??[];
      list.push(entry); rows.set(entry.sha256,list);
    }
    const all:ConstructionCard[]=[];
    const origins=new Map<string,string>();
    const repeats=new Map<string,Set<string>>();
    for(const [sha,refs] of rows){
      const ext=refs[0].ext;
      const data=load(sha,ext);
      model.run(sha,ext,data?.coverage??'unavailable',data?JSON.stringify(data):null);
      for(const row of refs)link.run(row.id,row.project,row.product??null,row.status??null,sha);
      if(!data)continue;
      if('panels' in data)for(const p of data.panels){
        const b=describePanel(p);
        panel.run(sha,p.path,b.role,b.stock,b.thickness,JSON.stringify(p));
      }
      const completed=refs.some(r=>r.status==='DONE');
      const source=hash('model:'+sha);
      const cards='panels' in data?b3dCards(source,data,completed):skpCards(source,data,completed);
      for(const item of cards) {
        const set=repeats.get(item.pattern)??new Set<string>();
        set.add(item.source);repeats.set(item.pattern,set);
        origins.set(item.id,sha);all.push(item);
      }
    }
    for(const item of all){
      item.examples=repeats.get(item.pattern)!.size;
      card.run(item.id,origins.get(item.id)!,item.family,item.width,item.height,item.depth,item.pattern,JSON.stringify(item));
    }
    db.exec('COMMIT');
    return all;
  } catch(error) { db.exec('ROLLBACK');throw error; }
}
