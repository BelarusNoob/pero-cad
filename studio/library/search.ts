import { copyCandidate } from './extract.js';
import type { SnapshotData } from './snapshot.js';
import type { MaterialCode } from './records.js';

type Size = {width:number; height:number; depth:number};
type Kind = 'model' | 'node' | 'material' | 'image';
export type Query = {
  copyable?:boolean;
  text?:string; article?:string; size?:Partial<Size>; kind?:Kind; limit?:number; offset?:number;
};
export type Scores = {semantic?:ReadonlyMap<string,number>; visual?:ReadonlyMap<string,number>};
type Description = {ref:string;text:string};
type Entry = Description & {
  kind:Kind;
  owner?:string;
  layout?:NonNullable<ReturnType<typeof copyCandidate>> & {ref:string};
  title:string;
  priority?:'production'|'engineering';
  evidence?:string;
  size?:Size;
  estimated?:boolean;
  materials?:number[];
  images?:{ref:string;relation:'sameRecordOnly';ambiguous:boolean}[];
  linkedModels?:string[];
  ambiguous?:boolean;
};
type Item = {ref:string;[key:string]:unknown};

// Перевод обозначений полей исходной базы. Никогда не применяется к сообщению пользователя.
const glossary = new Map(Object.entries({
  back:'задняя стенка',bottom:'дно',front:'фасад',partition:'перегородка',plinth:'цоколь',
  rail:'рейка',shelf:'полка',side:'боковина',top:'крышка',worktop:'столешница',
  cup:'чашка',door:'дверь',drawer:'ящик',drill:'сверление',drop:'откидной',face:'лицевая часть',
  fast:'крепёж',guide:'направляющая',handle:'ручка',hanger:'подвес',hinge:'петля',holder:'держатель',
  left:'левый',lock:'замок',lower:'нижний',mount:'монтаж',push:'нажимной',right:'правый',
  shock:'амортизатор',sliding:'раздвижной',support:'опора',upper:'верхний',
  fold:'складной',gas:'газлифт',lift:'подъёмник',mech:'механизм',edge:'кромка',frame:'рама',
  layout:'раскладка',panel:'панель',profile:'профиль',roller:'ролик',
  model:'изделие',assembly:'узел',mechanism:'механизм',component:'компонент',
}));
const readable=(key:string)=>glossary.has(key) ? glossary.get(key)+' '+key : key;
function decoder(labels:string[]) {
  // У справочника свыше 32 позиций. Побитовые операции JS обрезают старшие биты.
  const cache=new Map<number,string[]>();
  return (mask:number)=>{
    const known=cache.get(mask);
    if(known)return known;
    const words=labels.filter((word,i)=>word!=='unknown' && Math.floor(mask/2**i)%2===1).map(readable);
    cache.set(mask,words);
    return words;
  };
}
function phrase(fields:(string|null|undefined)[]) {
  return [...new Set(fields.filter(Boolean))].join(' ');
}
const materialName=(m:MaterialCode)=>phrase([
  m.edge?'Кромка':undefined,m.brand,m.base,m.designation,m.decor,m.structure,m.paint,m.matching,m.sheet,...m.tags,
]);

function entries(data:SnapshotData,kind?:Kind,copyable=false) {
  const sources=new Map(data.sources.map(s=>[s.key,s]));
  const labels=data.codebook.map(materialName);
  const defs:Entry[]=[];
  const models=new Map<string,Entry>();
  const {dict}=data;
  const fit=decoder(dict.fit), hints=decoder(dict.hint), roles=decoder(dict.role);
  const stock=decoder(dict.stock), marks=decoder(dict.labels);
  for(const record of kind==='material'?[]:data.records) {
    const {key,model}=record;
    const source=sources.get(key);
    if(!source)continue;
    const priority=source.links.some(l=>l.priority==='production')?'production':'engineering';
    const root='M:'+key;
    if('components' in model) {
      const title='SketchUp';
      const text=phrase([title,...model.catalog.map(([,family])=>dict.family[family]).filter(f=>f!=='unknown')]);
      const item:Entry={ref:root,owner:key,priority,title,text,kind:'model',evidence:'inventory'};
      models.set(key,item);defs.push(item);
      continue;
    }
    for(const i of record.indexable) {
      if(i && kind && kind!=='node')continue;
      const n=record.nodes[i], g=model.groups[i];
      const mats=new Set<number>();
      // За g.internal идут опорные панели соседних групп. Их отделка к узлу не относится.
      for(const j of g.p.slice(0,g.internal)){
        const assignment=record.assignments[j];
        mats.add(assignment[2]);
        for(const [code] of assignment[9])mats.add(code);
        for(const [code] of assignment[11])mats.add(code);
      }
      const materials=Array.from(mats);
      const scope=readable(dict.scope[n.scope]);
      const title=dict.family[n.family]==='unknown' ? scope : dict.family[n.family];
      const fittings=new Set(g.f.flatMap(j=>fit(model.objects[j][1])));
      const text=phrase([title,scope,...hints(n.hints),...fittings,...roles(n.roles),
        ...stock(n.stock),...marks(n.materials),...materials.map(id=>labels[id])]);
      const item:Entry={ref:i===0?root:'N:'+key+':'+i,owner:key,title,priority,text,materials,
        evidence:dict.evidence[n.evidence],kind:i===0?'model':'node'};
      if(copyable && (!kind || kind===item.kind)){
        const candidate=copyCandidate(record,i);
        if(candidate)item.layout={ref:'N:'+key+':'+i,...candidate};
      }
      if(n.dims) {
        const [basis,width,height,depth]=n.dims;
        item.size={width,height,depth};
        item.estimated=basis!==1;
      }
      defs.push(item);
      if(!i)models.set(key,item);
    }
  }
  for(const link of data.sketches){
    const related=link.modelKeys.flatMap(key=>models.get(key)??[]);
    if(!related.length)continue;
    const text=phrase(['Эскиз',...related.map(m=>m.text)]);
    for(const image of link.images) {
      const ref='I:'+image.ref;
      for(const item of related) (item.images??=[]).push({ref,relation:link.relation,ambiguous:link.ambiguous});
      defs.push({ref,text,title:'Эскиз',kind:'image',linkedModels:related.map(m=>m.ref),ambiguous:link.ambiguous});
    }
  }
  // Только при поиске узлов учитываем снимок всего изделия. Сам узел на нём может быть скрыт.
  if(kind==='node')for(const entry of defs) {
    if(entry.kind==='node' && entry.owner)entry.images=models.get(entry.owner)?.images;
  }
  for(const [id,title] of labels.entries())
    defs.push({ref:'D:'+id,title:title||'Материал',text:phrase(['Материал',title]),kind:'material',materials:[id]});
  return defs;
}

/** На векторизацию уходят описания, идентификаторы используются только как ключи индекса. */
export function documents(data:SnapshotData):Description[] {
  return entries(data).map(({ref,text})=>({ref,text}));
}

const normalize=(s:string)=>s.normalize('NFKC').toLowerCase().replaceAll('ё','е');
const terms=(s:string)=>new Set(normalize(s).match(/[\p{L}\p{N}]+/gu));
const articleCode=(s:string)=>normalize(s).replace(/\s/gu,'');

function matchesArticle(material:MaterialCode,code:string) {
  const {brand,decor,structure,paint}=material;
  const variants=[paint,decor];
  if(decor) {
    if(structure)variants.push(decor+structure);
    if(brand)variants.push(brand+decor,brand+decor+(structure??''));
  }
  return variants.some(value=>value && articleCode(value)===code);
}

const positive=(v:number|undefined)=>v!==undefined && Number.isFinite(v) && v>0 ? v : 0;
const byRef=(a:Entry,b:Entry)=>a.ref.localeCompare(b.ref,'en');
type Axis=keyof Size;

function evaluate(doc:Entry,queryTerms:Set<string>,axes:[Axis,number][],scores:Scores){
  const words=queryTerms.size ? terms(doc.text) : new Set<string>();
  const matched=Array.from(queryTerms).filter(t=>words.has(t));
  let distance=0;
  let shape=0;
  if(doc.size && axes.length && axes.every(([axis])=>positive(doc.size![axis]))){
    // Линейные размеры по X/Y/Z сравниваются в одинаковом относительном масштабе.
    distance=Math.sqrt(axes.reduce((sum,[axis,target])=>sum+Math.log(doc.size![axis]/target)**2,0)/axes.length);
    shape=1/(1+distance);
  }
  const semantic=positive(scores.semantic?.get(doc.ref));
  const images=doc.kind==='image'?[{ref:doc.ref,ambiguous:doc.ambiguous,relation:'sameRecordOnly' as const}]:doc.images??[];
  const visual=images.map(img=>({...img,score:positive(scores.visual?.get(img.ref))}))
    .sort((a,b)=>b.score-a.score)[0];
  const channels={lexical:matched.length,shape,semantic,visual:visual?.score??0};
  const item:Item={ref:doc.ref,kind:doc.kind,title:doc.title};
  // Подробные сведения по ссылке доступны отдельным инструментом просмотра.
  if(doc.kind!=='material'){
    const words=doc.text.split(/\s+/u);
    item.description=words.slice(0,32).join(' ');
    if(words.length>32)item.truncated=true;
  }
  if(doc.size) {item.size=doc.size;item.estimated=doc.estimated;}
  if(doc.priority)item.priority=doc.priority;
  if(doc.evidence)item.evidence=doc.evidence;
  if(doc.kind==='image')Object.assign(item,{linkedModels:doc.linkedModels,ambiguous:doc.ambiguous,relation:'sameRecordOnly'});
  if(matched.length)item.terms=matched;
  if(shape)item.logDistance=+distance.toFixed(5);
  if(semantic)item.semantic=+semantic.toFixed(5);
  if(visual?.score)item.visual={...visual,score:+visual.score.toFixed(5),
    ...(doc.kind==='node'?{viaModel:'M:'+doc.owner,match:'parentImageOnly'}:{})};
  return {doc,item,channels,rank:0};
}

type Match=ReturnType<typeof evaluate>;

// Объединяем независимые ранги, сохраняя одинаковый вклад при равенстве оценок.
function combine(hits:Match[],channel:keyof Match['channels']){
  const ranked=hits.filter(h=>h.channels[channel]>0).sort((a,b)=>b.channels[channel]-a.channels[channel]);
  let position=0;
  for(const [i,row] of ranked.entries()){
    if(i && ranked[i-1].channels[channel]!==row.channels[channel])position=i;
    row.rank+=1/(10+position);
  }
}

export function search(data:SnapshotData,query:Query,scores:Scores={}):{items:Item[];total:number;next:number|null}{
  const {limit=6,offset=0}=query;
  const axes=Object.entries(query.size??{}).filter(([,v])=>v!==undefined) as [Axis,number][];
  if(!Number.isSafeInteger(limit)||limit<1||!Number.isSafeInteger(offset)||offset<0||
    axes.some(([axis,v])=>!['width','height','depth'].includes(axis)||!positive(v)))
    throw new Error('Проверьте размеры и номер страницы поиска.');
  const code=articleCode(query.article??'');
  const matchedCodes=new Set<number>();
  if(code)for(const [id,m] of data.codebook.entries())if(matchesArticle(m,code))matchedCodes.add(id);
  if(code && !matchedCodes.size)return {items:[],total:0,next:null};
  const queryTerms=terms(query.text??'');
  const browse=!queryTerms.size && !axes.length && !scores.semantic && !scores.visual;
  const hits:Match[]=[];
  for(const doc of entries(data,query.kind,query.copyable)){
    if((query.kind && query.kind!==doc.kind) || (query.copyable && !doc.layout))continue;
    const articles=code ? doc.materials?.filter(id=>matchedCodes.has(id)) : undefined;
    if(code && !articles?.length)continue;
    const hit=evaluate(doc,queryTerms,axes,scores);
    if(!code && !browse && !Object.values(hit.channels).some(Boolean))continue;
    if(doc.layout)hit.item.layout=doc.layout;
    if(articles)hit.item.articleRefs=articles.map(id=>'D:'+id);
    hits.push(hit);
  }
  for(const channel of ['lexical','shape','semantic','visual'] as const)combine(hits,channel);
  hits.sort((a,b)=>b.rank-a.rank || Number(b.doc.priority==='production')-Number(a.doc.priority==='production') ||
    Number(a.doc.estimated??2)-Number(b.doc.estimated??2) || byRef(a.doc,b.doc));
  const seen=new Set<string>();
  const first:Item[]=[],rest:Item[]=[];
  for(const {item,doc} of hits){
    const owner=doc.owner??doc.ref;
    (seen.has(owner)?rest:first).push(item);
    seen.add(owner);
  }
  const items=first.concat(rest).slice(offset,offset+limit);
  return {items,total:hits.length,next:offset+items.length<hits.length?offset+items.length:null};
}
