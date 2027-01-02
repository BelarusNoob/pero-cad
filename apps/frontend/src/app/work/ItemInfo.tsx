import {useMemo,useState} from 'react';
import {Blend,Check,EyeOff,RotateCcw,X} from 'lucide-react';
import type {FindingFocus,LiveArtifact} from '../../live/types';
import {Findings} from './Findings';
import {partLookup,ReviewDetails} from '../../live/GeometryReview';
import {motionLabels} from '../../live/MotionChecks';
import {PanelMaterials} from '../../live/PanelMaterials';
import {Button,IconButton,SearchField,Swatch} from '../ui';
import './ItemInfo.css';

type Part=LiveArtifact['parts'][number];
const format=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:3});
export function dimensions({min,max}:LiveArtifact['bounds']){
  return [0,2,1].map(i=>format.format(max[i]-min[i])).join(' × ')+' мм';
}

// Подписи совпадают с отчётом по геометрии. Номера назначаются до фильтрации.
export function indexParts({parts,motions}:Pick<LiveArtifact,'parts'|'motions'>){
  const lookup=partLookup(parts);
  const groups=new Map<string,string[]>();
  const names=motionLabels(motions);
  motions.forEach((motion,i)=>{
    for(const id of new Set(motion.tracks.flatMap(track=>track.partIds)))
      groups.set(id,[...(groups.get(id)??[]),names[i]]);
  });
  return parts.map(part=>{
    const match=lookup(part.sourceId);
    const label=match?.label??part.name;
    const group=groups.get(part.id)?.join(', ');
    const text=[label,part.material,part.id,part.sourceId,group].join(' ').toLocaleLowerCase('ru-RU');
    return {part,label,group,text,ambiguous:!match};
  });
}

const filters={all:'Все',moving:'Подвижные',hidden:'Скрытые',transparent:'Прозрачные'};
type Filter=keyof typeof filters;
export function searchParts(rows:ReturnType<typeof indexParts>,query:string,filter:Filter,
  hidden:ReadonlySet<string>,transparent:ReadonlySet<string>){
  const terms=query.trim().toLocaleLowerCase('ru-RU').split(/\s+/);
  return rows.filter(({part,group,text})=>terms.every(t=>text.includes(t))&&(
    filter==='all'||(filter==='moving'?!!group:(filter==='hidden'?hidden:transparent).has(part.id))));
}

type Props={
  artifact:LiveArtifact;selected:string|null;hiddenIds:ReadonlySet<string>;transparentIds:ReadonlySet<string>;
  onSelect:(part:Part)=>void;onPin?:(part:Part)=>void;onRestore:()=>void;onClose:()=>void;
  viewer?:boolean;stage?:string;overview?:boolean;
  onInspect?:(focus:FindingFocus)=>void;
};

export function ItemInfo({artifact,selected,hiddenIds,transparentIds,onSelect,onPin,onRestore,onClose,viewer,stage,overview,onInspect}:Props){
  const [query,setQuery]=useState('');
  const [filter,setFilter]=useState<Filter>('all');
  const rows=useMemo(()=>indexParts(artifact),[artifact]);
  const results=searchParts(rows,query,filter,hiddenIds,transparentIds);
  const {parts,motions,panelSheet,geometryReview,sourceFormat}=artifact;
  const materials=useMemo(()=>[...new Set(parts.map(p=>p.material).filter(Boolean))],[parts]);
  return <section className="work-parts item-info" data-menu="" role="group" aria-label="Сведения об изделии">
    <header>
      <h2>Сведения об изделии</h2>
      <IconButton icon={<X size={17}/>} label="Закрыть сведения" onClick={onClose}/>
    </header>
    <SearchField value={query} onChange={setQuery} label="Поиск по деталям" placeholder="Деталь, секция или материал" autoFocus={!overview}/>
    <div className="item-filters" role="group" aria-label="Фильтр деталей">
      {(Object.keys(filters) as Filter[]).map(key=><Button variant="ghost" size="sm" key={key} aria-pressed={filter===key}
        onClick={()=>setFilter(key)}>{filters[key]}</Button>)}
    </div>
    {(hiddenIds.size>0||transparentIds.size>0)&&<Button variant="ghost" size="sm" icon={<RotateCcw size={15}/>}
      onClick={()=>{onRestore();setFilter('all');}}>Показать все детали</Button>}
    <div className="item-scroll">
      {!query.trim()&&filter==='all'&&<details className="item-report" open={overview}>
        <summary>Материалы и проверки</summary>
        {stage&&<p>{stage}. Показана рабочая модель.</p>}
        <p><strong>Материалы</strong> {materials.join(', ')||'Не указаны'}</p>
        <p><strong>Фурнитура</strong> Подвижных групп в модели — {motions.length}. Полная комплектность не подтверждена.</p>
        <p><strong>Присадка</strong> {!viewer&&panelSheet?.panels?.length&&panelSheet.coverage!=='unavailable'
          ?'Сведения об отверстиях доступны по панелям.':'Нет отчёта по панелям.'}</p>
        <PanelMaterials value={panelSheet} viewer={viewer}/>
        <p><strong>Источники</strong> {sourceFormat?'Данные модели '+sourceFormat.toUpperCase()+'.':'Данные текущей версии.'} Внешние источники не указаны.</p>
        <strong>Проверки</strong>
        <Findings artifact={artifact} onInspect={onInspect}/>
        {geometryReview&&<details><summary>Подробности проверки геометрии</summary>
          <ReviewDetails review={geometryReview} parts={parts} motions={motions} onSelect={onSelect} onPin={onPin}/>
        </details>}
        {artifact.issues.length>0&&<ul>{artifact.issues.map((warning,i)=><li key={i}>{warning}</li>)}</ul>}
      </details>}
      <p className="item-count" role="status">{results.length?'Состав изделия. Найдено '+results.length+' из '+rows.length:'Ничего не найдено'}</p>
      {results.map(({part,label,group,ambiguous})=><button type="button" className="item-choice" key={part.id}
        aria-pressed={selected===part.id} disabled={ambiguous} onClick={()=>onSelect(part)}>
        <Swatch color={part.color} label="Цвет детали"/>
        <span><strong>{label}</strong>{group&&<small>{group}</small>}<small>{part.material}</small>
          <small className="lc-dimension">{dimensions(part)}</small>
          {ambiguous&&<small>Нет однозначной связи с деталью</small>}</span>
        {hiddenIds.has(part.id)?<EyeOff size={16} aria-label="Скрыта"/>:transparentIds.has(part.id)?
          <Blend size={16} aria-label="Прозрачная"/>:part.id===selected&&<Check size={16}/>}
      </button>)}
    </div>
  </section>;
}
