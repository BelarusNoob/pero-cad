import {ChevronDown} from 'lucide-react';
import {displayText} from './ChatText';

type Side='left'|'right'|'front'|'back';
type Row={
  panel:string;host:string;side:Side;fromEdgesMm:Partial<Record<Side,number>>;
  supportYmm:number;bottomYmm:number;gapMm:number;overlapMm:number;shoulderClearanceMm:number|null;
  seated:boolean;notes:string[];
};
type Report={rows:Row[];notes:string[]};
const sides={left:'Слева',right:'Справа',front:'Спереди',back:'Сзади'};
const edges={left:'От левого края',right:'От правого края',front:'От переднего края',back:'От заднего края'};
const axes=[['left','right'],['front','back']] as const;
const offsets=(side:Side)=>side==='left'||side==='right'?axes[1]:axes[0];
const label=(s:unknown)=>typeof s==='string'&&s.trim().length>0;
const notes=(v:unknown)=>Array.isArray(v)&&v.every(label);
const epsilon=1e-6;
const clean=(n:number)=>Math.abs(n)<=epsilon?0:n;
const decimal=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:6});
const mm=(n:number)=>decimal.format(clean(n))+' мм';

function valid(r:Row){
  if(!r||!label(r.panel)||!label(r.host)||typeof r.side!=='string'||!Object.hasOwn(sides,r.side)||!notes(r.notes)||
      typeof r.seated!=='boolean'||![r.supportYmm,r.bottomYmm,r.gapMm,r.overlapMm].every(Number.isFinite)||
      r.overlapMm<0||Math.abs(r.bottomYmm-r.supportYmm-r.gapMm)>=3*epsilon||
      r.shoulderClearanceMm!==null&&!Number.isFinite(r.shoulderClearanceMm))return false;
  const from=r.fromEdgesMm;
  return from&&Object.keys(from).length===2&&offsets(r.side).every(k=>Number.isFinite(from[k]))&&
    (!r.seated||clean(r.gapMm)===0&&r.overlapMm>0&&r.shoulderClearanceMm!==null&&r.shoulderClearanceMm>=-epsilon);
}

export function readBearings(value:unknown){
  const report=value as Report|undefined;
  if(report&&Array.isArray(report.rows)&&notes(report.notes)&&report.rows.every(valid)&&
      (report.rows.length||report.notes.length))return report;
}

// Пары показываем по порядку от одного края. Оценку смещения и контакта даёт измеритель.
function order(rows:Row[]){
  const result:Row[]=[];
  for(const [a,b] of axes){
    const first=offsets(a)[0];
    const bySide=(side:Side)=>rows.filter(r=>r.side===side).sort((l,r)=>l.fromEdgesMm[first]!-r.fromEdgesMm[first]!);
    const left=bySide(a),right=bySide(b);
    for(let i=0;i<Math.max(left.length,right.length);i++){
      if(left[i])result.push(left[i]);
      if(right[i])result.push(right[i]);
    }
  }
  return result;
}

function status(row:Row){
  const gap=clean(row.gapMm);
  return row.seated?'Контакт подтверждён':gap>0?'Зазор '+mm(gap):
    gap<0?'Пересечение '+mm(-gap):'Контакт не подтверждён';
}

function summary(rows:Row[]){
  let gap=0,overlap=0,noSpace=false;
  for(const r of rows){
    gap=Math.max(gap,clean(r.gapMm));
    overlap=Math.max(overlap,-clean(r.gapMm));
    if(r.shoulderClearanceMm!==null&&clean(r.shoulderClearanceMm)<=0)noSpace=true;
  }
  if(gap||overlap)return [gap?'Зазор до '+mm(gap)+'.':'',overlap?'Пересечение до '+mm(overlap)+'.':''].filter(Boolean).join(' ');
  if(rows.some(r=>!r.seated))return 'Есть опоры без подтверждённого контакта.';
  if(noSpace)return 'Проверьте запас у буртика.';
}

function Dimensions({row}:{row:Row}){
  const reserve=row.shoulderClearanceMm===null?null:clean(row.shoulderClearanceMm);
  return <>
    <div className="lc-bearing-status">{status(row)}</div>
    <dl>
      <div><dt>Верх опоры</dt><dd>{mm(row.supportYmm)}</dd></div>
      <div><dt>Низ панели</dt><dd>{mm(row.bottomYmm)}</dd></div>
      <div><dt>Заход под панель</dt><dd>{mm(row.overlapMm)}</dd></div>
      {reserve!==null&&<div><dt>{reserve<0?'Буртик заходит под панель':'Запас у буртика'}</dt>
        <dd>{mm(Math.abs(reserve))}</dd></div>}
    </dl>
    {reserve===0&&!row.notes.length&&<p>У буртика нет запаса. Проверьте посадку.</p>}
  </>;
}

function Panel({name,rows}:{name:string;rows:Row[]}){
  const first=rows[0];
  const shared=new Set(first.notes.filter(note=>rows.every(r=>r.notes.includes(note))));
  const common=rows.every(r=>r.supportYmm===first.supportYmm&&r.bottomYmm===first.bottomYmm&&
    r.gapMm===first.gapMm&&r.seated===first.seated&&r.overlapMm===first.overlapMm&&
    r.shoulderClearanceMm===first.shoulderClearanceMm);
  return <section>
    <strong>{displayText(name)}</strong>
    {common&&<Dimensions row={first}/>}
    {Array.from(shared,note=><p key={note}>{displayText(note)}</p>)}
    <ol>{order(rows).map((r,i)=><li key={i}>
      <div><b>{sides[r.side]}</b> {displayText(r.host)}</div>
      <dl>{offsets(r.side).map(edge=><div key={edge}>
        <dt>{edges[edge]}</dt><dd>{mm(r.fromEdgesMm[edge]!)}</dd>
      </div>)}</dl>
      {!common&&<Dimensions row={r}/>}
      {r.notes.map((note,j)=>!shared.has(note)&&<p key={j}>{displayText(note)}</p>)}
    </li>)}</ol>
  </section>;
}

export function BearingDetails({report}:{report:Report}){
  const {rows}=report;
  const panels=new Map<string,Row[]>();
  for(const row of rows){
    const group=panels.get(row.panel)??[];
    group.push(row);
    panels.set(row.panel,group);
  }
  const alert=summary(rows);
  const title=rows.length?'Контакт '+rows.filter(r=>r.seated).length+' из '+rows.length:'Нет замеров';
  return <details className={'lc-boring lc-connections lc-bearings'+(alert?' lc-connections-review':'')}>
    <summary>Опирание панелей<span>{title}</span><ChevronDown size={14} aria-hidden="true"/>
      {alert&&<small>{alert}</small>}
    </summary>
    <div className="lc-connection-list" role="region" aria-label="Замеры опор по панелям" tabIndex={0}>
      {report.notes.map((note,i)=><p key={i}>{displayText(note)}</p>)}
      {Array.from(panels,([name,list])=><Panel key={name} name={name} rows={list}/>)}
    </div>
  </details>;
}
