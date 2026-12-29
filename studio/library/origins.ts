import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';

export type Origin = {
  key: string;
  format: 'b3d' | 'skp' | 'skb';
  sources: {project: string; product: string; priority: 'production' | 'engineering'}[];
  rootPatterns: string[];
  rootGeometry: string[];
  nodes: {card: string; patterns: string[]; geometry: string[]}[];
};
export type OriginFiles = {receipts: string; trace: string; details: string; catalog: string};

type Row = Record<string,unknown>;
type Source = Origin['sources'][number];
type Card = {pattern:string; source:string; kind:string; scope:string};
type Ref = {model:Origin; root:boolean};
const sha=(text:string)=>createHash('sha256').update(text).digest('hex');
const digest=(...args:string[])=>sha(JSON.stringify(args));
const production=new Set(['PRODUCTION','INSTALLATION','DONE']);

function check(valid:unknown):asserts valid {
  if(!valid)throw new Error('Недостоверная связь.');
}
function row(v:unknown):Row {
  check(v && typeof v==='object' && !Array.isArray(v));
  return v as Row;
}
function text(v:unknown) {
  check(typeof v==='string' && v.trim());
  return v;
}
function hex(v:unknown,length:number) {
  check(typeof v==='string' && v.length===length && /^[0-9a-f]+$/.test(v));
  return v;
}
async function* lines(path:string) {
  const stream=createReadStream(path,{encoding:'utf8'});
  const reader=createInterface({input:stream,crlfDelay:Infinity});
  try {
    for await(const line of reader)if(line.trim())yield row(JSON.parse(line.replace(/^\uFEFF/,'')));
  } finally {reader.close();stream.destroy();}
}

// Идентификаторы и оценочные подписи не определяют тождество геометрии.
// Порядок в массивах значим, на индексы панелей ссылаются крепёж и движение.
function canonical(value:unknown):string {
  if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
  if(value!==null && typeof value==='object'){
    const record=row(value);
    const keys=Object.keys(record).filter(k=>!['hint','roleHint','stockHint'].includes(k)).sort();
    return '{'+keys.map(k=>JSON.stringify(k)+':'+canonical(record[k])).join(',')+'}';
  }
  check(typeof value!=='number' || Number.isFinite(value));
  return JSON.stringify(value);
}

async function sources(path:string) {
  const models=new Map<string,Origin>();
  const seen=new Set<string>();
  for await(const r of lines(path)){
    const sha256=hex(r.sha256,64);
    const format=r.ext;
    check(format==='b3d'||format==='skp'||format==='skb');
    const project=text(r.project);
    const source:Source={
      project:digest('project',project),product:digest('product',project,text(r.product)),
      // Статус CRM относится к изделию. Привязка не удостоверяет конкретную редакцию.
      priority:production.has(String(r.status))?'production':'engineering',
    };
    let model=models.get(sha256);
    if(!model){
      const key=sha('model:'+sha256).slice(0,20);
      check(!seen.has(key));
      seen.add(key);
      model={key,format,sources:[],rootPatterns:[],rootGeometry:[],nodes:[]};
      models.set(sha256,model);
    }
    check(model.format===format);
    const existing=model.sources.find(s=>s.product===source.product);
    if(!existing)model.sources.push(source);
    else check(existing.priority===source.priority);
  }
  check(models.size>0);
  return models;
}

async function catalog(path:string) {
  const cards=row(JSON.parse((await readFile(path,'utf8')).replace(/^\uFEFF/,''))).cards;
  check(Array.isArray(cards));
  const result=new Map<string,Card>();
  for(const entry of cards){
    const c=row(entry);
    const id=hex(c.id,20);
    check(!result.has(id));
    result.set(id,{source:hex(c.source,20),pattern:hex(c.pattern,20),kind:text(c.kind),scope:text(c.scope)});
  }
  return result;
}

async function load(paths:OriginFiles){
  const models=await sources(paths.receipts);
  const old=await catalog(paths.catalog);
  const details=new Map<string,string[]>();
  for await(const record of lines(paths.details)){
    const {id,...geometry}=record;
    const card=hex(id,24);
    check(!details.has(card));
    // В исходном наборе компоненты SketchUp не содержат описания формы.
    // Общий хэш пустого объекта ошибочно объединил бы все такие компоненты.
    const empty=!Object.keys(geometry).length;
    if(!empty)check(Array.isArray(geometry.panels)&&Array.isArray(geometry.fittings)&&Array.isArray(geometry.motion));
    details.set(card,empty?[]:[sha(canonical(geometry))]);
  }
  const roots=new Set<string>();
  for await(const record of lines(paths.trace)){
    const card=hex(record.id,24);
    const geometry=details.get(card);
    check(geometry && Array.isArray(record.origins) && record.origins.length);
    details.delete(card);
    const refs=new Map<string,Ref>();
    const patterns=new Set<string>();
    for(const entry of record.origins){
      const origin=row(entry);
      const model=models.get(hex(origin.sha,64));
      check(model);
      const b3d=model.format==='b3d';
      check(b3d ? typeof origin.node==='string' && geometry.length===1 :
        origin.node===undefined && !geometry.length);
      const root=origin.node==='';
      if(root){check(!roots.has(model.key));roots.add(model.key);}
      const ref=refs.get(model.key);
      check(!ref || ref.root===root);
      refs.set(model.key,{model,root});
      // У части узлов (прежде всего механизмов) в первом каталоге ещё не было карточки.
      if(origin.catalogId===null)continue;
      const id=hex(origin.catalogId,20);
      const previous=old.get(id);
      check(previous && previous.source===model.key &&
        previous.kind===(b3d?'b3d':'skp') && previous.scope===(b3d?(root?'model':'assembly'):'component'));
      old.delete(id);
      patterns.add(previous.pattern);
    }
    // Один объединённый узел мог встречаться в нескольких похожих исходниках.
    // Для контроля утечек сохраняем все шаблоны, включая отличающиеся.
    const family=[...patterns].sort();
    for(const {model,root} of refs.values()){
      model.nodes.push({card,patterns:family.slice(),geometry:geometry.slice()});
      if(root){
        model.rootPatterns=family.slice();
        model.rootGeometry=geometry.slice();
      }
    }
  }
  check(!old.size && !details.size);
  const result=[...models.values()];
  for(const model of result){
    check(model.nodes.length && (model.format!=='b3d' || roots.has(model.key)));
    model.sources.sort((a,b)=>a.product.localeCompare(b.product));
    model.nodes.sort((a,b)=>a.card.localeCompare(b.card));
  }
  return result.sort((a,b)=>a.key.localeCompare(b.key));
}

/** Потребитель исключает резервные копии по признаку skb до выдачи результатов. */
export async function readOrigins(paths:OriginFiles):Promise<Origin[]> {
  try {return await load(paths);}
  catch {throw new Error('Не удалось проверить связи закрытых источников.');}
}
