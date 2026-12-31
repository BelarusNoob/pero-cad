import {useEffect, useId, useLayoutEffect, useRef, useState} from 'react';
import {ArrowUpRight, Box, ChevronDown, Ruler} from 'lucide-react';
import {assemblyUrl as runnerUrl} from './assembly';
import {displayText} from './ChatText';
import {PanelMaterials} from './PanelMaterials';
import {InstallationNotes} from './InstallationNotes';
import {ConnectionDetails} from './ConnectionDetails';
import {RunnerSites} from './RunnerSites';
import {BearingDetails,readBearings} from './BearingDetails';
import {AssemblyMotion} from './AssemblyMotion';
import type {InspectionActions} from './types';

type Props={
  itemId:string;jobId:string;revisionId:string;number:number;current:boolean;onRevision:(id:string)=>void;
  jointAssembly?:boolean;label?:string;
  onPreview?:(sha256:string)=>void;showing?:boolean;
  inspection?:InspectionActions;
  inspectionSeq?:number;
};
type Row={label:string;actualMm:number|null;requiredMm:number|null};
type Receipt={
  maker:string;article:string;title:string;drawerKey:string;status:keyof typeof statuses;
  minDepthMm:number;freeDepthMm:number|null;rows:Row[];
};
const statuses={
  blocked:'Не подходит',incomplete:'Нужна дополнительная проверка',
  change:'Нужно изменить конструкцию',candidate:'Можно перейти к примерке',
};
const mm=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:6});
const size=(n:number|null)=>n===null?'Нет данных':mm.format(n);
const valid=(value:unknown)=>value===null||Number.isFinite(value);


const articleKey=(item:{maker:string;article:string})=>JSON.stringify([item.maker,item.article]);
const plural=new Intl.PluralRules('ru');
function drawerCount(n:number){
  const form=plural.select(n);
  return n+' '+(form==='one'?'ящик':form==='few'?'ящика':'ящиков');
}

function receipt(data:Receipt){
  return data&&typeof data.maker==='string'&&typeof data.article==='string'&&typeof data.title==='string'&&
    typeof data.drawerKey==='string'&&!!data.drawerKey&&
    typeof data.status==='string'&&Object.hasOwn(statuses,data.status)&&Number.isFinite(data.minDepthMm)&&valid(data.freeDepthMm)&&
    Array.isArray(data.rows)&&data.rows.every(row=>row&&typeof row.label==='string'&&valid(row.actualMm)&&valid(row.requiredMm));
}

function trialGroup(data:unknown,articles:Map<string,Receipt[]>){
  if(!data||typeof data!=='object')return;
  const {maker,article,drawerKeys,meshes,runnerAxes,sha256,notes}=data as Record<string,unknown>;
  if(!notesValid(notes))return;
  if(typeof maker!=='string'||typeof article!=='string'||!Array.isArray(drawerKeys)||!drawerKeys.length||
    typeof meshes!=='number'||!Number.isSafeInteger(meshes)||meshes<0||
    typeof runnerAxes!=='number'||!Number.isSafeInteger(runnerAxes)||runnerAxes<0||
    (meshes+runnerAxes===0||(!notes&&(meshes===0||runnerAxes===0)))||
    typeof sha256!=='string'||!/^[a-f0-9]{64}$/i.test(sha256))return;
  const group=articles.get(articleKey({maker,article}));
  if(!group)return;
  const eligible=new Set(group.filter(r=>r.status==='candidate').map(r=>r.drawerKey));
  const keys=new Set<string>(drawerKeys);
  if(keys.size!==drawerKeys.length||drawerKeys.some(key=>!eligible.has(key)))return;
  return {group,keys,first:drawerKeys[0] as string,notes,sha256};
}

type Results={receipts:Receipt[];trial?:unknown;joints?:unknown;hardware?:unknown;boring?:unknown;access?:unknown;
  panelSheet?:unknown;installation?:unknown;connections?:unknown;runnerSites?:unknown};
type MeasurementProps=Pick<Props,'itemId'|'jobId'|'number'|'showing'|'onPreview'|'inspection'>&Results&{
  revisionId?:string;retry?:()=>void;
};
const issues={ambiguous:'Несколько панелей',outside:'Вне панели',unsupported:'Не удалось проверить'};
type Bore={
  panel:string|null;panelId:number|null;side:'face'|'edge'|null;status:'matched'|keyof typeof issues;
  diameterMm:number;depthMm:number;effectiveDepthMm:number|null;through:boolean|null;edgeBand:boolean|null;
};
type Boring={
  coverage:'checked'|'partial'|'unavailable';expected:number;matched:number;through:number;banded:number;rows:Bore[];
  summary?:unknown;
};

function isBoring(value:unknown):value is Boring{
  if(!value||typeof value!=='object')return false;
  const {coverage,expected,matched,through,banded,rows}=value as Boring;
  return ['checked','partial','unavailable'].includes(coverage)&&
    [expected,matched,through,banded].every(n=>Number.isSafeInteger(n)&&n>=0)&&
    Array.isArray(rows)&&rows.every(r=>r&&(r.panel===null||typeof r.panel==='string')&&
      (r.panelId===null||Number.isSafeInteger(r.panelId))&&
      (r.status==='matched'||typeof r.status==='string'&&Object.hasOwn(issues,r.status))&&
      (r.side===null||r.side==='face'||r.side==='edge')&&
      Number.isFinite(r.diameterMm)&&Number.isFinite(r.depthMm)&&valid(r.effectiveDepthMm)&&
      [r.through,r.edgeBand].every(b=>b===null||typeof b==='boolean'));
}

// В старых ответах сводки нет. В новых у сервера есть ещё и номера владельцев,
// поэтому при расхождении не подменяем серверные данные локальной оценкой.
function drillingCounts({coverage,expected,matched,through,banded,rows,summary}:Boring){
  if(coverage==='unavailable')return;
  let face=0,edge=0,edgeWithBand=0,throughRows=0;
  for(const row of rows){
    if(row.status!=='matched')continue;
    if(!row.side||!row.panelId||row.panelId<0||row.through===null||row.edgeBand===null||
        row.diameterMm<=0||row.depthMm<=0||row.effectiveDepthMm===null||row.effectiveDepthMm<=0)return;
    if(row.side==='face'){
      if(row.edgeBand)return;
      face++;
    }else{
      edge++;
      if(row.edgeBand)edgeWithBand++;
    }
    if(row.through)throughRows++;
  }
  const unknown=Math.max(expected,rows.length)-matched;
  if(face+edge!==matched||throughRows!==through||edgeWithBand!==banded||
      coverage==='checked'&&(unknown!==0||matched!==expected))return;
  const counts={coverage,expected,matched,face,edge,edgeWithBand,edgeWithoutBand:edge-edgeWithBand,through,unknown};
  if(summary!==undefined&&(!summary||typeof summary!=='object'||
      Object.entries(counts).some(([key,value])=>Reflect.get(summary,key)!==value)))return;
  return counts;
}

function DrillingBreakdown({counts}:{counts:NonNullable<ReturnType<typeof drillingCounts>>}){
  const show=(n:number)=>n>0||counts.coverage==='checked'?n:'Нет данных';
  return <>
    <dl className="lc-drill-counts" aria-label="Входы сверлений">
      <div><dt>В пласть (широкую сторону)</dt><dd>{show(counts.face)}</dd></div>
      <div><dt>В торец</dt><dd>{show(counts.edge)}</dd></div>
      <div className="lc-drill-sub"><dt>Через кромочную ленту</dt><dd>{show(counts.edgeWithBand)}</dd></div>
      <div className="lc-drill-sub"><dt>Без ленты</dt><dd>{show(counts.edgeWithoutBand)}</dd></div>
      <div className="lc-drill-through"><dt>Из всех отверстий сквозные</dt><dd>{show(counts.through)}</dd></div>
      {counts.unknown>0&&<div className="lc-drill-unknown"><dt>Не удалось проверить</dt><dd>{counts.unknown}</dd></div>}
    </dl>
    <p>Сквозные отверстия уже учтены. Проёмы по контуру и выборки в подсчёт не входят.</p>
  </>;
}

function DrillingRow({hole}:{hole:Bore}){
  const {panel,panelId,status,diameterMm,depthMm}=hole;
  const target=status==='matched'?hole:undefined;
  const side=target?.side,depth=target?.effectiveDepthMm;
  return <tr>
    <th scope="row">
      {panel||panelId!==null?<>{displayText(panel||'Панель')}{panelId!==null?' №'+panelId:''}</>
        :status==='matched'?'Панель без названия':issues[status]}
      {status!=='matched'&&(panel||panelId!==null)&&<span>{issues[status]}</span>}
      <span>{side==='face'?'Пласть':side==='edge'?'Торец':'Сторона неизвестна'}</span>
    </th>
    <td>Ø{size(diameterMm)} × {size(depthMm)}
      {depth==null?<span>Глубина в панели неизвестна</span>:depth!==depthMm&&<span>В панели {size(depth)} мм</span>}
      <span>{target?.through==null?'Тип неизвестен':target.through?'Сквозное':'Глухое'}</span>
      {side!=='face'&&<span>{!side||target?.edgeBand==null?'Кромка неизвестна':
        target.edgeBand?'Через кромочную ленту':'Без ленты'}</span>}
    </td>
  </tr>;
}

function BoringDetails({report,retry}:{report:unknown;retry?:()=>void}){
  if(!isBoring(report))return null;
  const {coverage,expected,matched,rows}=report;
  const counts=drillingCounts(report);
  const title=coverage==='unavailable'?'Нет данных':
    !counts||coverage==='partial'&&matched>=expected?'Частично':matched+' из '+expected;
  return <details className="lc-boring lc-drilling">
    <summary>Присадка в B3D <span>{title}</span><ChevronDown size={14} aria-hidden="true"/></summary>
    {coverage==='unavailable'?<p>Проверка недоступна.</p>:
      !counts?<p>Проверка неполная. Не удалось сверить итоги со списком отверстий.</p>:
      <p>{coverage==='checked'?'Все оси сопоставлены.':'Проверка неполная. В разбивке только подтверждённые входы.'}
        {' '}Показана привязка номинальных отверстий всей сборки к панелям.</p>}
    {!counts&&retry&&<button type="button" onClick={retry}>Повторить проверку</button>}
    {counts&&<DrillingBreakdown counts={counts}/>}
    {rows.length>0&&<>
      <div className="lc-boring-scroll" tabIndex={0} role="region" aria-label="Привязка отверстий всей сборки">
        <table aria-label="Присадка по панелям в миллиметрах">
          <thead><tr><th scope="col">Панель</th><th scope="col">Ø × глубина, мм</th></tr></thead>
          <tbody>{rows.map((h,i)=><DrillingRow key={i} hole={h}/>)}</tbody>
        </table>
      </div>
    </>}
  </details>;
}

type AccessIssue={
  ownerId:number;panelId:number;panel:string|null;kind:'profile'|'panel'|'front';
  distanceMm?:number;overlapMm?:number|null;matePanel?:string|null;obstaclePanel?:string|null;
  cup?:{diameterMm:number;depthMm:number;axisBlocked:boolean|null};
};
type Access={coverage:'checked'|'partial'|'unavailable';examined:number;implicitRotation?:boolean;issues:AccessIssue[]};

const measured=(n:unknown):n is number=>typeof n==='number'&&Number.isFinite(n)&&n>0;
const panelName=(name:unknown)=>typeof name==='string'&&name.trim()?'«'+displayText(name.trim())+'»':'';
const compactMm=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2});
const distance=(n:number)=>(n<0.01?size(n):compactMm.format(n))+' мм';

function obstruction(row:AccessIssue){
  const {kind,distanceMm,overlapMm,cup}=row;
  if(kind==='front')return 'Чашка может быть видна спереди.';
  const far=measured(distanceMm)?' в '+distance(distanceMm)+' от входа в чашку':'';
  if(kind==='profile')return 'На оси подхода фурнитура'+far+'.';
  const obstacle=panelName(row.obstaclePanel);
  const title=obstacle?'Панель '+obstacle:'Соседняя панель';
  const axis=cup?.axisBlocked;
  // Имеется в виду только это препятствие. На одной оси могут встречаться и другие.
  if(distanceMm===0){
    if(!measured(overlapMm))return obstacle?title+' закрывает вход в чашку.':'Вход частично закрывает соседняя панель.';
    const area=axis===false?'край чашки':'вход в чашку';
    const note=axis===false?' Ось затяжки проходит мимо этой панели.':axis===true?' Перекрыта и ось затяжки.':'';
    return title+' перекрывает '+area+' на '+distance(overlapMm)+'.'+note;
  }
  if(!far)return obstacle?title+' на пути инструмента.':'На пути инструмента соседняя панель.';
  return title+' находится'+far+'.'+(axis===true?' Панель пересекает ось затяжки.':
    axis===false?' Ось затяжки проходит мимо этой панели.':'');
}

function AccessList({issues}:{issues:AccessIssue[]}){
  const byCup=new Map<number,AccessIssue[]>();
  for(const row of issues){
    if(!byCup.has(row.ownerId))byCup.set(row.ownerId,[]);
    byCup.get(row.ownerId)!.push(row);
  }
  // Замечания у самого входа видны в начале списка даже на узком экране.
  const opening=(rows:AccessIssue[])=>Number(rows.some(r=>r.kind==='panel'&&r.distanceMm===0));
  const groups=Array.from(byCup.values()).sort((a,b)=>opening(b)-opening(a));
  return <ul tabIndex={0} aria-label="Замечания по доступу к чашкам">
    {groups.map(rows=>{
      const {panel,panelId,matePanel,cup,ownerId}=rows[0];
      const mate=panelName(matePanel);
      const dimensions=measured(cup?.diameterMm)&&measured(cup.depthMm);
      return <li key={ownerId}>
        <strong>Чашка в панели {panelName(panel)||'№'+panelId}</strong>
        {(mate||dimensions)&&<span className="lc-cup">
          {mate&&'Стык с панелью '+mate+'. '}
          {dimensions&&'Ø'+size(cup.diameterMm)+' мм, глубина '+size(cup.depthMm)+' мм.'}
        </span>}
        {rows.map((r,i)=><span key={i}>{obstruction(r)}</span>)}
      </li>;
    })}
  </ul>;
}

function AccessReview({value,hasJoints=false}:{value:unknown;hasJoints?:boolean}){
  if(!value||typeof value!=='object')return null;
  const {coverage,issues,examined,implicitRotation}=value as Access;
  if(!['checked','partial','unavailable'].includes(coverage)||!Array.isArray(issues)||!Number.isSafeInteger(examined)||
    !issues.every(r=>r&&Number.isSafeInteger(r.ownerId)&&Number.isSafeInteger(r.panelId)&&
      ['front','profile','panel'].includes(r.kind)))return null;
  const count=(test:(issue:AccessIssue)=>boolean)=>new Set(issues.filter(test).map(i=>i.ownerId)).size;
  const opening=count(i=>i.kind==='panel'&&i.distanceMm===0);
  const approach=count(i=>i.kind==='panel'&&measured(i.distanceMm));
  const front=count(i=>i.kind==='front');
  const profile=count(i=>i.kind==='profile');
  return <div className="lc-access">
    {implicitRotation===true&&<p>В этом файле возможен дополнительный сдвиг двери в БАЗИСе 10. Для точного поворота запросите новую сборку.</p>}
    {hasJoints&&<>
      {front>0&&<p>Чашка может быть видна спереди. Проверьте крепления ({front}).</p>}
      {opening>0&&<p>Вход в чашку перекрывает соседняя панель ({opening}). Проверьте монтаж.</p>}
      {approach>0&&<p>В закрытом положении панели могут мешать доступу к {approach} {plural.select(approach)==='one'?'чашке':'чашкам'}.</p>}
      {profile>0&&<p>Доступ к стяжкам перекрывает фурнитура ({profile}). Проверьте, можно ли затянуть стяжки до установки этой фурнитуры.</p>}
      <details>
        <summary>Доступ к стяжкам{coverage==='partial'&&<small><br/>Проверка неполная</small>}</summary>
        <p>{coverage==='checked'?'Проверено чашек '+examined+'. ':coverage==='unavailable'?'Проверка недоступна. ':''}
          Учтена закрытая модель. Ось подхода проверяется на 40 мм, без учёта габаритов инструмента.</p>
        {issues.length>0&&<AccessList issues={issues}/>}
      </details>
    </>}
  </div>;
}

type Joints={connections:number;owners:number;axes:number};
type Runner={maker:string;article:string;drawers:number;notes?:string[]};
type CatalogPart={name:string;count:number;axes:number;mesh:boolean};
type Pivot={support:string;edge:'left'|'right';fromTopMm:number;kinematicsProven:false;plateArticle?:string};
type Through={referenceMm:number;thicknessMm:number;diameterMm:number}&(
  {status:'unselected'}|{status:'proposed';variantId:string;name:string;lengthMm:number;projectionMm:number}
);
type MountItem={key:string;id?:string;maker:string;article:string;title:string;panel:string;axes:number;
  catalogParts?:CatalogPart[];pivot?:Pivot;through?:Through};
type Hardware={items:MountItem[];axes:number;sha256:string;joints?:Joints;unverifiedPivotPairs?:number;runner?:Runner;bearings?:unknown};
type JointOutcome=Joints&{sha256:string;runner?:Runner};

const label=(v:unknown)=>typeof v==='string'&&v.trim().length>0;
const digest=(v:unknown)=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const positive=(n:number)=>Number.isSafeInteger(n)&&n>0;
const notesValid=(v:unknown):v is string[]|undefined=>v===undefined||Array.isArray(v)&&v.every(label);
const validJoints=(v:Joints)=>!!v&&[v.connections,v.owners,v.axes].every(positive);
const validRunner=(v?:Runner)=>v===undefined||!!v&&label(v.maker)&&label(v.article)&&positive(v.drawers)&&notesValid(v.notes);

function assembled(value:unknown):value is JointOutcome{
  const result=value as JointOutcome;
  return validJoints(result)&&digest(result.sha256)&&validRunner(result.runner);
}

function mounted(value:unknown):value is Hardware{
  if(!value||typeof value!=='object')return false;
  const {items,axes,sha256,joints,runner}=value as Hardware;
  return digest(sha256)&&validRunner(runner)&&(joints===undefined||validJoints(joints))&&
    Array.isArray(items)&&items.length>0&&items.every(i=>i&&(i.id===undefined||label(i.id))&&
      [i.key,i.maker,i.article,i.panel,i.title].every(label)&&
      Number.isSafeInteger(i.axes)&&i.axes>=0)&&new Set(items.map(i=>i.key)).size===items.length&&
    Number.isSafeInteger(axes)&&items.reduce((sum,i)=>sum+i.axes,0)===axes;
}

function Warnings({notes}:{notes?:string[]}){
  return <>{notes?.map((text,i)=><p key={i}>{displayText(text)}</p>)}</>;
}

// Состав относится к одной установке. Сумма сверлений уже входит в итог по узлу.
function catalogParts({catalogParts:parts,axes}:MountItem){
  if(!Array.isArray(parts)||!parts.length||
     !parts.every(p=>p&&label(p.name)&&positive(p.count)&&Number.isSafeInteger(p.axes)&&p.axes>=0&&
       typeof p.mesh==='boolean'&&(p.mesh||p.axes>0))||
     !parts.some(p=>p.mesh&&!p.axes)||parts.reduce((sum,p)=>sum+p.count*p.axes,0)!==axes)return;
  return parts;
}

function CatalogParts({parts,count,compact}:{parts:CatalogPart[];count:number;compact?:boolean}){
  if(!parts.every(p=>Number.isSafeInteger(count*p.count)))return null;
  const rows=<dl>{parts.map((p,i)=><div key={i}>
    <dt>{displayText(p.name)}{!p.mesh&&<small>Без 3D</small>}</dt>
    <dd>{count*p.count} шт.</dd>
  </div>)}</dl>;
  const title='Состав в БАЗИСе';
  return compact?<details className="lc-catalog-parts">
    <summary>{title}<ChevronDown size={14} aria-hidden="true"/></summary>{rows}
  </details>:<div className="lc-catalog-parts">{title}{rows}</div>;
}

function throughChannel({through:t,axes,pivot}:MountItem){
  if(!t||pivot!==undefined||!axes||![t.referenceMm,t.thicknessMm,t.diameterMm].every(measured)||
     Math.abs(t.referenceMm-t.thicknessMm)<=1e-6)return;
  if(t.status==='unselected')return t;
  if(t.status==='proposed'&&label(t.variantId)&&label(t.name)&&measured(t.lengthMm)&&measured(t.projectionMm)&&
      Math.abs(t.lengthMm-t.thicknessMm-t.projectionMm)<=1e-6)return t;
}

function ThroughDetails({channel:t}:{channel:Through}){
  return <div className="lc-through">
    <dl>
      <div><dt>Толщина панели</dt><dd>{size(t.thicknessMm)} мм</dd></div>
      <div><dt>В образце</dt><dd>{size(t.referenceMm)} мм</dd></div>
      <div><dt>Сквозное отверстие</dt><dd>Ø{size(t.diameterMm)} мм</dd></div>
      <div><dt>Глубина</dt><dd>{size(t.thicknessMm)} мм</dd></div>
    </dl>
    {t.status==='unselected'?<strong>Винт не выбран</strong>:<>
      <strong>Предложен винт</strong>
      <div>{displayText(t.name)}</div>
      <dl>
        <div><dt>Длина</dt><dd>{size(t.lengthMm)} мм</dd></div>
        <div><dt>Выход из плиты</dt><dd>{size(t.projectionMm)} мм по расчёту</dd></div>
      </dl>
    </>}
    <p>Сверьте резьбу и глубину завинчивания по фактической поставке.</p>
  </div>;
}

function validPivot(p?:Pivot):p is Pivot{
  return !!p&&label(p.support)&&(p.edge==='left'||p.edge==='right')&&p.kinematicsProven===false&&
    Number.isFinite(p.fromTopMm)&&p.fromTopMm>0&&(p.plateArticle===undefined||label(p.plateArticle));
}

const positions=new Intl.ListFormat('ru-RU',{type:'conjunction'});
function PivotDetails({pivot,heights}:{pivot:Pivot;heights:number[]}){
  return <dl className="lc-pivot">
    <div><dt>Сторона петель</dt><dd>{pivot.edge==='left'?'Слева':'Справа'}</dd></div>
    <div><dt>Опора</dt><dd>{displayText(pivot.support)}</dd></div>
    <div><dt>От верха фасада</dt><dd>{positions.format([...heights].sort((a,b)=>a-b).map(size))} мм</dd></div>
    {pivot.plateArticle&&<div><dt>Ответная планка</dt><dd>{displayText(pivot.plateArticle)}</dd></div>}
  </dl>;
}

function HardwareList({items}:{items:MountItem[]}){
  const groups=new Map<string,{item:MountItem;count:number;parts?:CatalogPart[];pivot?:Pivot;heights:number[];channel?:Through}>();
  let hasPivot=false;
  for(const item of items){
    const parts=catalogParts(item);
    const composition=parts?.map(p=>[p.name,p.count,p.axes,p.mesh]);
    const pivot=validPivot(item.pivot)?item.pivot:undefined;
    // У одинаковых петель различаются высоты. Не объединяем неполную запись с другой фурнитурой.
    const site=pivot?[pivot.support,pivot.edge,pivot.plateArticle]:item.pivot===undefined?null:item.key;
    const channel=throughChannel(item);
    // Название каталожной позиции не определяет, какой винт предложен для этой толщины.
    const variant=channel?.status==='proposed'?[channel.variantId,channel.name,channel.lengthMm,channel.projectionMm]:null;
    const hole=channel?[channel.referenceMm,channel.thicknessMm,channel.diameterMm,channel.status,variant]:
      item.through===undefined?null:item.key;
    const key=JSON.stringify([item.id,item.panel,item.maker,item.article,item.title,item.axes,composition,site,hole]);
    const entry=groups.get(key)??{item,count:0,parts,pivot,heights:[],channel};
    entry.count++;
    if(pivot){
      entry.heights.push(pivot.fromTopMm);
      hasPivot=true;
    }
    groups.set(key,entry);
  }
  return <>
    <ul className="lc-hardware" aria-label="Фурнитура по панелям">
      {Array.from(groups,([key,{item,count,parts,pivot,heights,channel}])=><li key={key}>
        <strong>{displayText(item.title)}</strong>
        <span>{displayText(item.maker)} {displayText(item.article)}</span>
        <span>{displayText(item.panel)}, {count} шт.</span>
        <span>Отверстий {item.axes*count}</span>
        {pivot&&<PivotDetails pivot={pivot} heights={heights}/>}
        {channel&&<ThroughDetails channel={channel}/>}
        {parts&&<CatalogParts parts={parts} count={count} compact={!!channel}/>}
      </li>)}
    </ul>
    {hasPivot&&<p className="lc-pivot-note">Поворот показан условно. Работа рычагов не подтверждена.</p>}
  </>;
}

function AssemblyPreview({data,sha256}:{data:MeasurementProps;sha256:string}){
  const {itemId,jobId,revisionId,inspection,onPreview,showing}=data;
  if(!onPreview)return null;
  const preview=<button type="button" aria-pressed={!!showing} onClick={()=>onPreview(sha256)}>
    <Box size={15} aria-hidden="true"/>Показать в 3D
  </button>;
  if(!revisionId)return <div className="lc-assembly-actions">{preview}</div>;
  return <AssemblyMotion key={JSON.stringify([itemId,jobId,revisionId,sha256])} itemId={itemId}
    target={{jobId,revisionId,sha256}} inspection={showing?inspection:undefined}>{preview}</AssemblyMotion>;
}

export function Measurements(props:MeasurementProps){
  const {number,boring,retry,receipts}=props;
  const hardware=mounted(props.hardware)?props.hardware:undefined;
  const bearings=readBearings(hardware?.bearings);
  const standalone=assembled(props.joints)?props.joints:undefined;
  const joints=hardware?hardware.joints:standalone;
  const runner=hardware?hardware.runner:standalone?.runner;
  return <>
    {(joints||hardware)&&<div className="lc-runner-trial">
      <strong>{hardware?'Сборка с фурнитурой':'Сборка с крепежом'}, редакция {number}</strong>
      <ConnectionDetails value={props.connections} sha256={hardware?.sha256??standalone!.sha256} hasBearings={!!bearings?.rows.length}/>
      {runner&&<RunnerSites value={props.runnerSites} sha256={hardware?.sha256??standalone!.sha256}
        article={runner.article} drawers={runner.drawers}/>}
      {bearings&&<BearingDetails report={bearings}/>}
      {hardware&&<HardwareList items={hardware.items}/>}
      {hardware?.unverifiedPivotPairs!==undefined&&positive(hardware.unverifiedPivotPairs)&&
        <p className="lc-pivot-note">Не удалось проверить, задевают ли петли друг друга в закрытом положении.
          {' Пар деталей без результата проверки '+hardware.unverifiedPivotPairs}.</p>}
      {joints&&<p>Стыков {joints.connections}, креплений {joints.owners}, отверстий под них {joints.axes}.</p>}
      {runner&&<p>Пар направляющих {displayText(runner.maker)} {displayText(runner.article)} — {runner.drawers}.</p>}
      <AssemblyPreview data={props} sha256={hardware?.sha256??standalone!.sha256}/>
      <PanelMaterials value={props.panelSheet}/>
      <BoringDetails report={boring} retry={retry}/>
      <InstallationNotes value={props.installation} sha256={hardware?.sha256??standalone!.sha256}/>
      <AccessReview value={props.access} hasJoints={!!joints}/>
      {joints&&<p>Крепёж записан в каталог БАЗИСа с отверстиями. В 3D часть крепежа не видна.</p>}
      <p>Проверьте материалы, полноту соединений и порядок сборки.</p>
      {runner&&(!hardware&&runner.notes===undefined?<p>Проверьте также посадку зацепов и крепления клипс.</p>:
        <Warnings notes={runner.notes}/>)}
      <strong>Передавать в производство пока нельзя.</strong>
    </div>}
    {receipts.length>0&&<RunnerTable {...props} trial={hardware||joints?undefined:props.trial}/>}
  </>;
}

function byArticle(receipts:Receipt[]){
  const articles=new Map<string,Receipt[]>();
  for(const entry of receipts){
    const key=articleKey(entry);
    if(!articles.has(key))articles.set(key,[]);
    articles.get(key)!.push(entry);
  }
  return articles;
}

function runnerSource(data:Results){
  const file=mounted(data.hardware)?data.hardware:assembled(data.joints)?data.joints:undefined;
  if(file)return file.runner&&{sha256:file.sha256,article:file.runner.article,drawers:file.runner.drawers};
  const trial=trialGroup(data.trial,byArticle(data.receipts));
  if(trial)return {sha256:trial.sha256,article:trial.group[0].article,drawers:trial.keys.size};
}

function RunnerTable(props:MeasurementProps){
  const {receipts,trial,boring,access,panelSheet,installation,connections,number,retry}=props;
  // Все артикулы используют один список ящиков. Порядок проверок может отличаться.
  const articles=byArticle(receipts);
  const drawers=new Map<string,string>();
  const names=new Map<string,string[]>();
  for(const entry of receipts){
    if(drawers.has(entry.drawerKey))continue;
    const label=displayText(entry.title);
    drawers.set(entry.drawerKey,label);
    if(!names.has(label))names.set(label,[]);
    names.get(label)!.push(entry.drawerKey);
  }
  const options=Array.from(articles.values());
  const file=trialGroup(trial,articles);
  const [article,setArticle]=useState(file?options.indexOf(file.group):0);
  const [drawer,setDrawer]=useState(file?.first??receipts[0].drawerKey);
  const choice=options[article].find(item=>item.drawerKey===drawer);
  return <>
    <div className="lc-runner-selects">
      <label>Артикул <span aria-hidden="true">{displayText(options[article][0].maker)}</span>
        <select aria-label="Артикул" value={article} onChange={e=>setArticle(Number(e.target.value))}>
          {options.map(([item],i)=><option key={i} value={i}>{displayText(item.article)}
            {options.some(([other],j)=>j!==i&&other.article===item.article)?' ('+displayText(item.maker)+')':''}</option>)}
        </select>
      </label>
      <label>Ящик
        <select value={drawer} onChange={e=>setDrawer(e.target.value)}>
          {Array.from(drawers,([key,label])=>{
            const keys=names.get(label)!;
            return <option key={key} value={key}>{label}{keys.length>1?' №'+(keys.indexOf(key)+1):''}</option>;
          })}
        </select>
      </label>
    </div>
    {choice?<Values choice={choice}>
      {file&&file.group===options[article]&&file.keys.has(drawer)&&
        <div className="lc-runner-trial">
          <strong>Редакция {number}, {drawerCount(file.keys.size)} с направляющими</strong>
          <ConnectionDetails value={connections} sha256={file.sha256}/>
          <RunnerSites value={props.runnerSites} sha256={file.sha256} article={choice.article} drawers={file.keys.size}/>
          <AssemblyPreview data={props} sha256={file.sha256}/>
          <PanelMaterials value={panelSheet}/>
          <BoringDetails report={boring} retry={retry}/>
          <InstallationNotes value={installation} sha256={file.sha256}/>
          <AccessReview value={access}/>
          <p>В разных версиях БАЗИСа части направляющих могут двигаться по отдельности.</p>
          {file.notes===undefined?<p>Клипсы, посадка зацепов и присадка требуют проверки.</p>:<Warnings notes={file.notes}/>}
          <strong>Передавать в производство пока нельзя.</strong>
        </div>}
    </Values>:<p role="status">Для этого ящика и артикула нет замеров.</p>}
  </>;
}

function Values({choice,children}:{choice:Receipt;children?:React.ReactNode}){
  return <>
    {children||<>
      <strong className={'lc-runner-result '+choice.status}>{statuses[choice.status]}</strong>
      <p>Замеры по файлу и образцу. Монтаж и присадка не подтверждены.</p>
    </>}
    <table aria-label="Замеры по файлу и образцу в миллиметрах">
      <thead><tr><th scope="col">Размер, мм</th><th scope="col">В модели</th><th scope="col">По образцу</th></tr></thead>
      <tbody>
        <tr><th scope="row">Свободная глубина</th>
          <td>{size(choice.freeDepthMm)}</td><td>от {size(choice.minDepthMm)}</td></tr>
        {choice.rows.map((row,i)=><tr key={i}>
          <th scope="row">{displayText(row.label)}</th><td>{size(row.actualMm)}</td><td>{size(row.requiredMm)}</td>
        </tr>)}
      </tbody>
    </table>
  </>;
}

export function RunnerMeasurements({itemId,jobId,revisionId,number,current,onRevision,jointAssembly,onPreview,showing,label,
  inspection,inspectionSeq}:Props){
  const id=useId();
  const panel=useRef<HTMLDivElement>(null);
  const [open,setOpen]=useState(false);
  const [data,setData]=useState<Results&{inspectionSeq?:number}>();
  const [error,setError]=useState(false);
  const [attempt,setAttempt]=useState(0);
  useEffect(()=>{
    if(!open||data&&(!inspectionSeq||data.inspectionSeq===inspectionSeq||data.runnerSites))return;
    const source=data&&runnerSource(data);
    if(data&&!source)return;
    const controller=new AbortController();
    const {signal}=controller;
    setError(false);
    fetch(runnerUrl(itemId,jobId),{signal,cache:'no-store'}).then(async response=>{
      if(!response.ok)throw Error();
      const result=await response.json();
      if(result?.revisionId!==revisionId||!Array.isArray(result.receipts)||!result.receipts.every(receipt))throw Error();
      if(signal.aborted)return;
      if(data&&source){
        // При повторном осмотре меняется только измерение. Не заменяем
        // открытый файл, выбранный ящик или ракурс другим вариантом.
        const next=runnerSource(result),sites=result.runnerSites;
        const same=next?.sha256===source.sha256&&next.article===source.article&&next.drawers===source.drawers&&
          sites?.sha256===source.sha256&&sites.article===source.article&&sites.releaseAllowed===false&&
          Array.isArray(sites.drawers)&&sites.drawers.length===source.drawers;
        setData({...data,inspectionSeq,...(same&&{runnerSites:sites})});
        return;
      }
      setData({inspectionSeq,receipts:result.receipts,trial:result.trial,joints:result.joints,
        hardware:result.hardware,boring:result.boring,access:result.access,panelSheet:result.panelSheet,
        installation:result.installation,connections:result.connections,runnerSites:result.runnerSites});
    }).catch(()=>{if(!signal.aborted&&!data)setError(true);});
    return ()=>controller.abort();
  },[open,itemId,jobId,revisionId,attempt,data,inspectionSeq]);
  useLayoutEffect(()=>{
    if(!open)return;
    const el=panel.current;
    const chat=el?.closest('.lc-messages');
    if(!el||!chat)return;
    const view=chat.getBoundingClientRect(),box=el.getBoundingClientRect();
    if(box.top<view.top || box.top>=view.bottom)return;
    // При прокрутке появляется кнопка перехода к последнему сообщению.
    if(box.bottom>view.bottom-36)chat.scrollTop+=box.top-view.top-6;
  },[open,error,data]);
  return <div ref={panel} className="lc-runner">
    <button type="button" className="lc-runner-toggle" aria-expanded={open} aria-controls={id} onClick={()=>setOpen(!open)}>
      <Ruler size={16}/>{jointAssembly?'Сборка и присадка':'Замеры направляющих'}<ChevronDown size={14}/>
    </button>
    <div id={id} hidden={!open}>
      <div className="lc-runner-head">
        {current?<span>Редакция {number}</span>:<button type="button" onClick={()=>onRevision(revisionId)}>
          Открыть редакцию {number}<ArrowUpRight size={14}/>
        </button>}
        {label&&data&&!!(data.hardware||data.joints||data.trial)&&<span>Вариант {label}</span>}
      </div>
      {error?<p role="alert">Не удалось загрузить замеры. <button type="button" onClick={()=>setAttempt(n=>n+1)}>Повторить</button></p>
        :!data?<p role="status">Загружаем замеры…</p>
        :!data.receipts.length&&!assembled(data.joints)&&!mounted(data.hardware)?<p role="status">Для этой редакции нет сохранённых результатов.</p>
        :<Measurements {...data} onPreview={onPreview} showing={showing} inspection={inspection}
          retry={()=>{setData(undefined);setAttempt(n=>n+1);}} itemId={itemId} jobId={jobId}
          revisionId={revisionId} number={number}/>}
    </div>
  </div>;
}
