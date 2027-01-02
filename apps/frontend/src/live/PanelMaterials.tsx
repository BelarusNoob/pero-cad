import {useMemo,useState} from 'react';
import {ChevronDown,ChevronLeft,ChevronRight} from 'lucide-react';
import {Select} from '../app/ui';
import {grainAxis,panelDecor,type PanelBand,type PanelCard,type PanelSheet} from '../../../../studio/kernel/panel-sheet-types.js';
import {displayText} from './ChatText';

type Props={value?:unknown;part?:{id:string;sourceId:string};assembly?:boolean;viewer?:boolean};
const format=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:3});
const size=(n:number)=>format.format(n)+' мм';
const text=(name:string|null)=>name?.trim()?displayText(name.trim()):'Материал не указан';
const numeric=(n:number|null)=>n===null||Number.isFinite(n);
const count=(n:number|null)=>n===null||Number.isSafeInteger(n)&&n>=0;
const optionalText=(v:unknown)=>v===null||typeof v==='string';
const positive=(n:number)=>Number.isFinite(n)&&n>0;
const drilled=(b:PanelBand)=>b.thicknessMm>0&&b.holes!==null&&b.holes>0;
const throughBand=(p:PanelCard)=>p.bands.some(drilled);
const pageSize=6;
const plural=new Intl.PluralRules('ru');
function holeNoun(n:number){
  const form=plural.select(n);
  return form==='one'?'отверстие':form==='few'?'отверстия':'отверстий';
}

// Дополнительный отчёт не должен мешать открытию самой модели или старой выдачи.
function usable(data:unknown):data is PanelSheet{
  const value=data as PanelSheet;
  if(!value||!['checked','partial','unavailable'].includes(value.coverage)||!Array.isArray(value.panels))return false;
  const ids=new Set<number>();
  for(const p of value.panels){
    if(!p||!Number.isSafeInteger(p.panelId)||ids.has(p.panelId)||typeof p.name!=='string'||
      !optionalText(p.sourceId)||!optionalText(p.material)||!positive(p.thicknessMm)||
      !numeric(p.textureAngleRad)||!numeric(p.textureDirection)||!Number.isSafeInteger(p.segmentCount)||p.segmentCount<0||
      !count(p.catalogHoles)||!count(p.edgeHoles)||!Array.isArray(p.bands))return false;
    ids.add(p.panelId);
    for(const b of p.bands){
      if(!b||!Number.isSafeInteger(b.segment)||b.segment<0||b.segment>=p.segmentCount||!optionalText(b.material)||
         !positive(b.lengthMm)||!Number.isFinite(b.thicknessMm)||b.thicknessMm<0||!numeric(b.widthMm)||!count(b.holes))return false;
    }
  }
  return true;
}

function BandList({bands}:{bands:PanelBand[]}){
  const [offset,setOffset]=useState(0);
  const rows=useMemo(()=>[...bands].sort((a,b)=>Number(drilled(b))-Number(drilled(a))||a.segment-b.segment),[bands]);
  const start=offset<rows.length?offset:0;
  const end=Math.min(start+pageSize,rows.length);
  return <>
    <div className="lc-sheet-caption">Участки контура пронумерованы с 1.</div>
    {rows.length>pageSize&&<div className="lc-sheet-pages">
      <button type="button" aria-label="Предыдущие участки" disabled={!start}
        onClick={()=>setOffset(start-pageSize)}><ChevronLeft size={16} aria-hidden="true"/></button>
      <span role="status">{start+1}–{end} из {rows.length}</span>
      <button type="button" aria-label="Следующие участки" disabled={end===rows.length}
        onClick={()=>setOffset(end)}><ChevronRight size={16} aria-hidden="true"/></button>
    </div>}
    <ul className="lc-sheet-bands" aria-label="Кромка по участкам" tabIndex={0}>
      {rows.slice(start,end).map((b,i)=><li key={start+i}>
        <strong>Участок {b.segment+1}, длина {size(b.lengthMm)}</strong>
        <span>{text(b.material)}. {b.thicknessMm>0?'Толщина '+size(b.thicknessMm):'Толщина кромки не подтверждена'}
          {b.widthMm!==null&&b.widthMm>0?', ширина '+size(b.widthMm):''}.</span>
        {b.allowanceMm!==null&&Number.isFinite(b.allowanceMm)&&<span>Припуск {size(b.allowanceMm)}.</span>}
        {b.holes===null||b.thicknessMm===0?<span>Сверления через кромку не проверены.</span>:
          b.holes>0&&<span className="lc-sheet-check">Через кромку {b.holes} {holeNoun(b.holes)}.</span>}
      </li>)}
    </ul>
  </>;
}

type Pair=[number,number];
const validPair=(v:unknown):v is Pair=>Array.isArray(v)&&v.length===2&&v.every(positive);

function Dimension({label,pair}:{label:string;pair:Pair|null}){
  return <div><dt>{label}</dt><dd>{validPair(pair)?format.format(pair[0])+' × '+size(pair[1]):'Нет данных'}</dd></div>;
}

// Размеры приходят с конкретной панелью. Положение детали в сборке
// и кромки других панелей не влияют на порядок локальных осей U и V.
function PanelSizes({value}:{value:PanelCard['sizes']}){
  if(!value||!validPair(value.contourMm)||!['plain','trim-assumed','unresolved'].includes(value.basis))return null;
  const {basis,contourMm,finishedMm,coreMm,blankMm,note}=value;
  const plain=basis==='plain'&&[finishedMm,coreMm,blankMm].every(pair=>
    validPair(pair)&&pair[0]===contourMm[0]&&pair[1]===contourMm[1]);
  const trim=basis==='trim-assumed';
  const explanation=typeof note==='string'?displayText(note.trim()):'';
  return <section className="lc-sheet-sizes" aria-label="Размеры панели">
    <strong>Локальные размеры U × V</strong>
    {trim&&<div className="lc-sheet-check">Условный расчёт при подрезке. Раскроем не подтверждено.</div>}
    <dl>
      <Dimension label={plain?'Контур, готовая панель, плита и заготовка':'Контур'} pair={contourMm}/>
      {trim&&<>
        <Dimension label="Заданная панель" pair={finishedMm}/>
        <Dimension label="Плита после обработки торцов" pair={coreMm}/>
        <Dimension label="Заготовка до прифуговки" pair={blankMm}/>
      </>}
    </dl>
    {explanation?<div className="lc-sheet-caption">{explanation}</div>:
      !plain&&!trim&&<div className="lc-sheet-caption">Остальные размеры не подтверждены.</div>}
  </section>;
}

function PanelFinish({panel:p}:{panel:PanelCard}){
  const decor=panelDecor(p.decor);
  const {textureAngleRad,textureDirection}=p;
  if(!decor&&textureAngleRad===null&&textureDirection===null)return null;
  const product=decor?.product;
  const grain=p.grain&&p.grain===grainAxis(textureDirection,textureAngleRad)?p.grain:undefined;
  const native=[textureAngleRad!==null?'Угол текстуры '+format.format(textureAngleRad*180/Math.PI)+'°.':'',
    textureDirection!==null?'Код направления текстуры '+textureDirection+'.':''].filter(Boolean).join(' ');
  return <div className="lc-sheet-finish">
    {product&&<span>{displayText(product.manufacturer)}, арт. {displayText(product.article)}.
      {product.decor!==p.material&&' '+displayText(product.decor)}</span>}
    {decor&&<span>Проекция PERO {format.format(decor.rotationDeg)}°. Повтор {format.format(decor.scaleMm)} × {size(decor.scaleMmY)}.</span>}
    {decor?.fallbackColor&&<span className="lc-sheet-caption">
      <i aria-hidden="true" style={{backgroundColor:decor.fallbackColor}}/>Резервный цвет студии {decor.fallbackColor}
    </span>}
    {grain?<span title={native}>Рисунок БАЗИСа вдоль {grain.toUpperCase()}.</span>:
      <span className="lc-sheet-caption">{native?'БАЗИС. '+native:'Направление рисунка БАЗИСа не задано.'}</span>}
    {decor&&<span className="lc-sheet-caption">Вид материала в БАЗИСе зависит от локальной библиотеки.</span>}
  </div>;
}

function PanelInfo({panel:p}:{panel:PanelCard}){
  return <div className="lc-sheet-info">
    <strong>{text(p.material)}. Толщина {size(p.thicknessMm)}.</strong>
    <PanelFinish panel={p}/>
    {p.catalogHoles===null?<span>Каталожные отверстия не проверены.</span>:
      p.catalogHoles===0?<span>Без отверстий под крепёж по каталогу.</span>:
        <span>Отверстий по каталогу {p.catalogHoles}. {p.edgeHoles===null?'Торцы не проверены.':'В торец '+p.edgeHoles+'.'}</span>}
    <PanelSizes value={p.sizes}/>
    {p.bands.length?<BandList bands={p.bands}/>:<span>Кромка не указана.</span>}
  </div>;
}

function PanelPicker({panels,single}:{panels:PanelCard[];single:boolean}){
  const [chosen,setChosen]=useState<number>();
  const current=panels.find(p=>p.panelId===chosen)??panels.find(throughBand)??panels[0];
  const plain=panels.filter(p=>p.catalogHoles===0).length;
  return <>
    {!single&&<>
      {plain>0&&plain<panels.length&&<div className="lc-sheet-caption">Без отверстий под крепёж по каталогу — {plain} из {panels.length}.</div>}
      <label className="lc-sheet-select">Панель
        <Select label="Панель" value={String(current.panelId)} onChange={value=>setChosen(Number(value))}
          options={panels.map(p=>({value:String(p.panelId),
            label:displayText(p.name||'Панель')+' №'+p.panelId+', '+text(p.material)+', '+size(p.thicknessMm)+
              (p.catalogHoles===0?', без отверстий по каталогу':throughBand(p)?', сверление через кромку':''),
          }))}/>
      </label>
    </>}
    <PanelInfo key={current.panelId} panel={current}/>
  </>;
}

// В новой сцене номер детали может измениться. В выбранной сборке
// дополнительно проверяем номер объекта из того же B3D, не полагаемся на имя.
function matchPanel(panels:PanelCard[],part:NonNullable<Props['part']>,assembly?:boolean){
  const matching=panels.filter(p=>p.sourceId===part.sourceId);
  if(matching.length>1)return;
  const byId=panels.find(p=>'b3d-'+p.panelId===part.id);
  if(!matching.length)return byId?.sourceId===null&&part.id===part.sourceId?byId:undefined;
  if((assembly||part.id.startsWith('b3d-'))&&byId!==matching[0])return;
  return matching[0];
}

export function PanelMaterials({value,part,assembly,viewer}:Props){
  const sheet=useMemo(()=>!viewer&&usable(value)?value:undefined,[value,viewer]);
  if(!sheet)return null;
  const selected=part&&matchPanel(sheet.panels,part,assembly);
  if(part&&!selected)return null;
  const panels=selected?[selected]:sheet.panels;
  const unavailable=sheet.coverage==='unavailable';
  const banded=!unavailable&&panels.some(throughBand);
  return <div className="lc-sheet">
    {banded&&<div className="lc-sheet-check">Есть сверления через кромку. Проверьте порядок операций и глубину сверления.</div>}
    <details>
      <summary>Материалы и кромка
        {!part&&!unavailable&&<span>Панелей {panels.length}</span>}
        <ChevronDown size={14} aria-hidden="true"/>
      </summary>
      {sheet.coverage==='partial'&&<div className="lc-sheet-caption">Проверка неполная.</div>}
      {unavailable?<div>Данные панелей недоступны.</div>:!panels.length?<div>В файле нет сведений о панелях.</div>:
        <PanelPicker panels={panels} single={!!part}/>}
    </details>
  </div>;
}
