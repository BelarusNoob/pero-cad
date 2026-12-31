import {ChevronDown} from 'lucide-react';
import {displayText} from './ChatText';

type Need={title:string;count?:number;note?:string;candidates?:number;ambiguous?:true};
type Row={maker:string;article:string;title:string;panel?:string;count:number;needs:Need[]};
type Report={sha256:string;rows:Row[]};

const plural=new Intl.PluralRules('ru');
const label=(s:unknown)=>typeof s==='string'&&s.trim().length>0;
const positive=(n:number)=>Number.isSafeInteger(n)&&n>0;
function valid(row:Row){
  return row&&[row.maker,row.article,row.title].every(label)&&(row.panel===undefined||label(row.panel))&&
    positive(row.count)&&Array.isArray(row.needs)&&row.needs.every(n=>n&&label(n.title)&&
      (n.note===undefined||label(n.note))&&(n.count===undefined||positive(n.count))&&
      (n.candidates===undefined||n.candidates===0||positive(n.candidates))&&
      (n.ambiguous===undefined||n.ambiguous===true));
}

function Requirement({need}:{need:Need}){
  // Сервер уже посчитал потребность для всей строки. Совпадение на панели
  // не доказывает положение детали или её принадлежность конкретному узлу.
  const {title,count,note,candidates,ambiguous}=need;
  return <li>
    <div>{displayText(title)}{count!==undefined&&<span className="lc-install-qty">Нужно {count} шт.</span>}</div>
    {candidates!==undefined&&<span>{candidates===0?'На этой панели подходящих деталей не найдено.':
      'На этой панели найдено '+candidates+' шт.'}</span>}
    {ambiguous&&<span className="lc-install-alert">Детали могут относиться к разным узлам. Сверьте их назначение.</span>}
    {note&&<span>{displayText(note)}</span>}
  </li>;
}

export function InstallationNotes({value,sha256}:{value:unknown;sha256:string}){
  const report=value as Report|undefined;
  if(!report||report.sha256!==sha256||!Array.isArray(report.rows)||!report.rows.every(valid))return null;
  const rows=report.rows.filter(row=>row.needs.length);
  if(!rows.length)return null;
  const total=rows.reduce((sum,row)=>sum+row.needs.length,0);
  const form=plural.select(total);
  const matches=rows.some(row=>row.needs.some(n=>n.candidates!==undefined));
  return <details className="lc-boring lc-install">
    <summary>Для монтажа <span>{total} {form==='one'?'пункт':form==='few'?'пункта':'пунктов'}</span>
      <ChevronDown size={14} aria-hidden="true"/>
    </summary>
    <p>Что подобрать и проверить перед сборкой.{matches&&' Совпадение на панели не подтверждает монтаж.'}</p>
    <div className="lc-install-list" role="region" aria-label="Что нужно для монтажа" tabIndex={0}>
      {rows.map((row,i)=><section key={i}>
        <strong>{displayText(row.title)}</strong>
        <div>{displayText(row.maker)} {displayText(row.article)}, {row.count} шт.</div>
        {row.panel&&<div>Панель «{displayText(row.panel)}»</div>}
        <ul>{row.needs.map((need,j)=><Requirement key={j} need={need}/>)}</ul>
      </section>)}
    </div>
  </details>;
}
