import {ChevronDown} from 'lucide-react';
import {displayText} from './ChatText';

type Panel={sourceId:string;name:string;holes:number;bearingContacts?:number};
type ConnectionGroup={
  moduleId:string;moduleName:string;groupId:string|null;name:string;
  kind:'fixed'|'slide'|'rotation';components:Panel[][];
};
type Report={
  sha256:string;coverage:'checked'|'partial'|'unavailable';panels:number;linkedOwners:number;
  unknownHoles:number;crossGroupOwners:number;groups:ConnectionGroup[];notes:string[];
};
const label=(v:unknown)=>typeof v==='string'&&v.trim().length>0;
const count=(n:number)=>Number.isSafeInteger(n)&&n>=0;
const plural=new Intl.PluralRules('ru');
function quantity(n:number,one:string,few:string,many:string){
  const form=plural.select(n);
  return n+' '+(form==='one'?one:form==='few'?few:many);
}
const panels=(n:number)=>quantity(n,'панель','панели','панелей');
const holes=(n:number)=>quantity(n,'отверстие','отверстия','отверстий');

// Неполная проверка присадки всё равно описывает все панели выбранного файла.
function valid(report:Report){
  const {coverage,panels,linkedOwners,unknownHoles,crossGroupOwners,groups,notes}=report;
  if(![panels,linkedOwners,unknownHoles,crossGroupOwners].every(count)||
      !Array.isArray(groups)||!Array.isArray(notes)||!notes.every(label))return false;
  if(coverage==='unavailable')return !groups.length&&!panels&&!linkedOwners&&!unknownHoles&&!crossGroupOwners;
  if(!panels||!['checked','partial'].includes(coverage)||coverage==='checked'&&unknownHoles>0)return false;
  const seen=new Set<string>();
  for(const g of groups){
    if(!g||![g.moduleId,g.moduleName,g.name].every(label)||!['fixed','slide','rotation'].includes(g.kind)||
        !(g.kind==='fixed'?g.groupId===null:label(g.groupId))||!Array.isArray(g.components)||!g.components.length)return false;
    for(const list of g.components){
      if(!Array.isArray(list)||!list.length)return false;
      for(const p of list){
        if(!p||!label(p.sourceId)||!label(p.name)||!count(p.holes)||seen.has(p.sourceId))return false;
        seen.add(p.sourceId);
      }
    }
  }
  return seen.size===panels;
}

function heading(g:ConnectionGroup){
  return displayText(g.name===g.moduleName?g.name:g.moduleName+', '+g.name);
}

function Group({group,supported}:{group:ConnectionGroup;supported?:Panel}){
  const split=group.components.length>1;
  const single=!split&&group.components[0].length===1;
  const all=group.components.flat();
  const names=new Map<string,number>();
  for(const panel of all)names.set(panel.name,(names.get(panel.name)??0)+1);
  const position=new Map(all.map((panel,i)=>[panel,i+1]));
  return <section>
    <strong>{heading(group)}</strong>
    {split&&group.components.every(list=>list.length>1)&&<p>Связь между частями не подтверждена.</p>}
    {single&&<p>В группе одна панель.{group.kind!=='fixed'&&' По ней нельзя проверить наличие механизма.'}</p>}
    {group.components.map((list,i)=><div className="lc-connection-part" key={i}>
      {split&&list.length>1&&<div>Связанные панели</div>}
      <ul>{list.map(p=><li key={p.sourceId}>
        <span>{displayText(p.name)}{(names.get(p.name)??0)>1?' №'+position.get(p):''}</span>
        <span>{holes(p.holes)}</span>
      </li>)}</ul>
      {split&&list.length===1&&<div>{list[0]===supported?'Опирание проверено отдельно.':
        'Соединение с другими панелями не подтверждено.'}</div>}
    </div>)}
  </section>;
}

export function ConnectionDetails({value,sha256,hasBearings}:{value:unknown;sha256:string;hasBearings?:boolean}){
  const report=value as Report|undefined;
  if(!report||report.sha256!==sha256||!valid(report))return null;
  const {coverage,groups,unknownHoles,crossGroupOwners,linkedOwners,notes}=report;
  const separate=groups.filter(g=>g.components.length>1);
  const first=separate.find(g=>g.kind!=='fixed')??separate[0];
  // Сервер отмечает конкретную панель только после сверки всех назначенных
  // ей опор. Старые или неполные данные не отменяют предупреждение по крепежу.
  const confirmed=(p:Panel)=>hasBearings&&coverage==='checked'&&p.bearingContacts!==undefined&&
    count(p.bearingContacts)&&p.bearingContacts>0;
  const components=first?.kind==='fixed'&&hasBearings?
    groups.filter(g=>g.kind==='fixed').flatMap(g=>g.components):first?.components??[];
  const singletons=components.filter(list=>list.length===1).map(list=>list[0]);
  const isolated=singletons.find(p=>!confirmed(p))??singletons[0];
  const supported=singletons.length===1&&confirmed(isolated)&&separate.length===1&&first.kind==='fixed'&&
    first.components.length===2&&first.components.some(c=>c.length===1)&&linkedOwners>0&&
    first.components.some(c=>c.length>1&&c.every(p=>p.holes>0))
    ?isolated:undefined;
  const status=coverage==='unavailable'?'Нет данных':coverage==='partial'?'Проверка неполная':panels(report.panels);
  const alert=first&&!supported||coverage!=='checked';
  return <details className={'lc-boring lc-connections'+(alert?' lc-connections-review':'')}>
    <summary>Связи деталей<span>{status}</span><ChevronDown size={14} aria-hidden="true"/>
      {supported?<small>{supported.bearingContacts===1?
        'У панели «'+displayText(supported.name)+'» подтверждён контакт с опорой.':
        'Панель «'+displayText(supported.name)+'» лежит на опорах.'} Жёсткое крепление не подтверждено.</small>:
       first&&<small>Нет подтверждённой связи {hasBearings&&'по крепежу '}{isolated?'у панели «'+displayText(isolated.name)+'»':
        'между частями «'+heading(first)+'»'}{separate.length>1?' и в других группах':''}.</small>}
    </summary>
    <div className="lc-connection-list" role="region" aria-label="Связи панелей по крепежу" tabIndex={0}>
      {hasBearings&&!supported&&<p>Съёмная панель может лежать на опорах без жёсткого крепления.
        Контакт с опорами проверяется отдельно.</p>}
      {coverage!=='unavailable'&&<>
        <p>Внутри групп учтено {quantity(linkedOwners,'крепление','крепления','креплений')} между панелями.</p>
        {crossGroupOwners>0&&<p>Отдельно учтены крепления между группами — {crossGroupOwners}.</p>}
        {unknownHoles>0&&<p>Отверстий без подтверждённой панели — {unknownHoles}.</p>}
      </>}
      {[...separate,...groups.filter(g=>g.components.length===1)].map((g,i)=><Group key={i} group={g} supported={supported}/>)}
      {notes.map((note,i)=><p key={i}>{displayText(note)}</p>)}
    </div>
  </details>;
}
