import {useState} from 'react';
import {ChevronDown} from 'lucide-react';
import {Select} from '../app/ui';
import {displayText} from './ChatText';

type Side='left'|'right';
type ClipReading={
  side:Side;sideMm:number;frontMm:number;apertureMm:number;wallMm:number;gapMm:number;onMaterial:boolean;
};
type Hole={side:Side;diameterMm:number;depthMm:number;matched:boolean};
type RailReading=Hole&{
  frontMm:number;heightMm:number;panelMm:number;markDiameterMm:number;axisOffsetMm:number;
};
type HookReading=Hole&{sideMm:number;bottomMm:number};
type Drawer={
  index:number;name:string;bottomThicknessMm?:number;clips:ClipReading[];rails:RailReading[];hooks:HookReading[];
};
type Report={sha256:string;article:string;drawers:Drawer[];notes:string[];releaseAllowed:false};
type Props={value:unknown;sha256:string;article:string;drawers:number};

const side=(v:Side)=>v==='left'||v==='right';
const positive=(v:number)=>Number.isFinite(v)&&v>0;
const hole=(r:Hole)=>r&&side(r.side)&&positive(r.diameterMm)&&positive(r.depthMm)&&typeof r.matched==='boolean';
function valid(d:Drawer,total:number){
  return d&&Number.isSafeInteger(d.index)&&d.index>=0&&d.index<total&&typeof d.name==='string'&&
    (d.bottomThicknessMm===undefined||positive(d.bottomThicknessMm))&&
    Array.isArray(d.clips)&&d.clips.every(c=>c&&side(c.side)&&[c.sideMm,c.frontMm,c.gapMm].every(Number.isFinite)&&
      positive(c.apertureMm)&&positive(c.wallMm)&&typeof c.onMaterial==='boolean')&&
    Array.isArray(d.rails)&&d.rails.every(r=>hole(r)&&[r.frontMm,r.heightMm].every(Number.isFinite)&&
      positive(r.panelMm)&&Number.isFinite(r.axisOffsetMm)&&r.axisOffsetMm>=0&&
      (positive(r.markDiameterMm)||(!r.matched&&r.markDiameterMm===0)))&&
    Array.isArray(d.hooks)&&d.hooks.every(h=>hole(h)&&[h.sideMm,h.bottomMm].every(Number.isFinite));
}

const decimal=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:3});
const alignment=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:4});
function mm(v:number,offset=false){
  const scale=offset ? .0001 : .001,format=offset?alignment:decimal;
  if(v!==0&&Math.abs(v)<scale)return (v<0?'>−':'<')+format.format(scale);
  return format.format(v||0);
}
const drill=(h:Hole)=>'Ø'+mm(h.diameterMm)+' × '+mm(h.depthMm)+' мм';
const rail=(r:RailReading)=>['Отверстие '+drill(r)+'.','Толщина опоры '+mm(r.panelMm)+' мм.',
  r.markDiameterMm?'Метка в металле Ø'+mm(r.markDiameterMm)+' мм.':'Размер метки неизвестен.',
  'Смещение осей '+mm(r.axisOffsetMm,true)+' мм.'];
const clip=(r:ClipReading)=>['Просвет '+mm(r.apertureMm)+' мм.','Стенка клипсы '+mm(r.wallMm)+' мм.',
  (r.gapMm<0?'Выше низа дна на '+mm(-r.gapMm):'Зазор до дна '+mm(r.gapMm))+' мм.'];
const plural=new Intl.PluralRules('ru');
function count(n:number){
  const form=plural.select(n);
  return n?', '+n+' '+(form==='one'?'отверстие':form==='few'?'отверстия':'отверстий'):'';
}

type Site={side:Side;first:number;second:number;description:string[];warning?:string};
function Sites({title,subtitle,first,second,rows}:{
  title:string;subtitle:string;first:string;second:string;rows:Site[];
}){
  if(!rows.length)return <div className="lc-sites-empty">{title}<span>Нет данных</span></div>;
  // Общие размеры пишем один раз. Отличающиеся привязываем к конкретным координатам.
  const common=rows[0].description.filter((text,i)=>rows.every(r=>r.description[i]===text));
  const separate=rows.some(r=>r.description.length!==common.length);
  return <table>
    <caption>{title}<span>{subtitle}</span>{common.length>0&&<span>{common.join(' ')}</span>}</caption>
    <thead><tr><th scope="col">Сторона</th><th scope="col">{first}</th><th scope="col">{second}</th></tr></thead>
    {rows.map((r,i)=><tbody key={i}>
      <tr><th scope="row">{r.side==='left'?'Слева':'Справа'}</th><td>{mm(r.first)}</td><td>{mm(r.second)}</td></tr>
      {(separate||r.warning)&&<tr><td className="lc-site-readout" colSpan={3}>
        {r.warning&&<b>{r.warning}</b>}{r.description.filter(text=>!common.includes(text)).join(' ')}
      </td></tr>}
    </tbody>)}
  </table>;
}

function Readings({drawer:d}:{drawer:Drawer}){
  return <>
    <Sites title={'Боковины корпуса'+count(d.rails.length)} first="Спереди" second="Снизу"
      subtitle="От переднего и нижнего краёв опоры, мм. Сверление в плите указано как Ø × глубина."
      rows={d.rails.map(r=>({side:r.side,first:r.frontMm,second:r.heightMm,description:rail(r),
        warning:r.matched?undefined:'Не совпадает с разметкой.'}))}/>
    <Sites title={'Задняя стенка ящика'+count(d.hooks.length)} first="Сбоку" second="Снизу"
      subtitle="Под зацепы. От края своей стороны и низа стенки, мм."
      rows={d.hooks.map(h=>({side:h.side,first:h.sideMm,second:h.bottomMm,description:['Отверстие '+drill(h)+'.'],
        warning:h.matched?undefined:'Не совпадает с положением зацепа.'}))}/>
    <Sites title="Точки в клипсах" first="Сбоку" second="Спереди"
      subtitle={'От бокового края своей стороны и переднего края дна, мм.'+
        (d.bottomThicknessMm===undefined?'':' Толщина дна '+mm(d.bottomThicknessMm)+' мм.')}
      rows={d.clips.map(c=>({side:c.side,first:c.sideMm,second:c.frontMm,description:clip(c),
        warning:c.onMaterial?undefined:'Вне материала дна.'}))}/>
  </>;
}

export function readSites({value,sha256,article,drawers}:Props){
  const report=value as Report|undefined;
  if(!report||report.sha256!==sha256||report.article!==article||report.releaseAllowed!==false||
      !Array.isArray(report.drawers)||!drawers||report.drawers.length!==drawers||
      !report.drawers.every(d=>valid(d,drawers))||new Set(report.drawers.map(d=>d.index)).size!==drawers||
      !Array.isArray(report.notes)||!report.notes.every(n=>typeof n==='string'&&n.trim()))return;
  // У каждой установленной пары одна и та же карта. Проверяем полноту
  // текущего ответа, не подмешивая отозванные замеры прежней версии.
  const first=report.drawers[0];
  if(report.drawers.some(d=>d.clips.length!==first.clips.length||
      d.hooks.length!==first.hooks.length||d.rails.length!==first.rails.length))return;
  return report;
}

export function RunnerSites(props:Props){
  const [index,select]=useState(0);
  const {article,drawers}=props,report=readSites(props);
  if(!report)return null;
  const list=[...report.drawers].sort((a,b)=>a.index-b.index);
  const holes=list.flatMap(d=>[...d.rails,...d.hooks]);
  const matched=holes.filter(h=>h.matched).length;
  const clips=list.flatMap(d=>d.clips);
  const review=matched!==holes.length||clips.some(c=>!c.onMaterial)||
    list.some(d=>!d.clips.length||!d.hooks.length||!d.rails.length);
  const options=list.map(d=>{
    const name=displayText(d.name).trim(),number=d.index+1;
    return !name||name==='Ящик '+number?'Ящик '+number:name+(drawers>1?' №'+number:'');
  });
  const current=list[index]??list[0];
  return <details className={'lc-boring lc-connections lc-runner-sites'+(review?' lc-connections-review':'')}>
    <summary>Крепление направляющих<span>{drawers===1?'1 ящик':'Ящиков '+drawers}</span>
      <ChevronDown size={14} aria-hidden="true"/>
      <small>{holes.length?'Отверстий в плитах '+matched+' из '+holes.length+'. ':'Нет данных об отверстиях. '}
        {clips.length?'Точек на клипсах '+clips.length+'.':'Нет данных о клипсах.'}</small>
    </summary>
    <div className="lc-sites-choice">
      <b>{displayText(article)}</b>
      {drawers===1?<span>{options[0]}</span>:<Select label="Ящик для замера креплений" value={String(current.index)}
        onChange={value=>select(Number(value))} options={options.map((label,i)=>({value:String(i),label}))}/>}
    </div>
    <div key={current.index} className="lc-connection-list" tabIndex={0} role="region" aria-label="Координаты креплений">
      {current.clips.length>0&&<p>Точки в клипсах показывают проходы в самих фиксаторах.
        Присадку дна и крепёж нужно сверить отдельно.</p>}
      <Readings drawer={current}/>
      {report.notes.map((note,i)=><p key={i}>{displayText(note)}</p>)}
    </div>
  </details>;
}
