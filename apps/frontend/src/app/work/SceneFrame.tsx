import {useMemo,type ReactNode} from 'react';
import {Box,Check,ChevronDown,ClipboardCheck,Clock3,Columns2,Link2,PanelLeft,PanelLeftClose,TriangleAlert,X} from 'lucide-react';
import type {CanvasProps,EventRow,Revision} from '../../live/types';
import {Button,IconButton} from '../ui';
import './SceneFrame.css';

const day=new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'long'});
const clock=new Intl.DateTimeFormat('ru-RU',{hour:'2-digit',minute:'2-digit'});
export function versionDate(revision:Revision,entry?:EventRow) {
  if(entry?.kind!=='end'||entry.seq!==revision.seq||entry.jobId!==revision.jobId||entry.revisionId!==revision.id)return;
  const time=Date.parse(entry.at);
  if(Number.isFinite(time))return day.format(time)+', '+clock.format(time);
}
type HistoryProps=Pick<CanvasProps,'revisions'|'revisionId'|'events'|'onRevision'>;
function Versions({revisions,revisionId,events,onRevision,active,toggle,compare}:HistoryProps&{
  active:boolean;toggle:()=>void;compare?:()=>void;
}){
  const history=useMemo(()=>{
    const ends=new Map(events?.filter(e=>e.kind==='end').map(e=>[e.seq,e]));
    const numbers=new Map(revisions.map((r,i)=>[r.id,i+1]));
    return revisions.map((r,i)=>({id:r.id,label:'Версия '+(i+1),date:versionDate(r,ends.get(r.seq)),
      parent:r.parentId?numbers.get(r.parentId):undefined})).reverse();
  },[revisions,events]);
  const current=history.find(v=>v.id===revisionId);
  const label=current?.label??'Версии';
  return <div className="scene-versions" data-menu="">
    <button className="scene-current" type="button" aria-expanded={active} onClick={toggle}
      aria-label={label} aria-description={current?.date} title={current?.date??label}>
      <Clock3 size={16}/>
      {current?.date&&<span className="scene-date">{current.date}</span>}
      <span className={current?.date?'scene-number':undefined}>{label}</span>
      <ChevronDown size={14}/>
    </button>
    {active&&<div className="lc-menu lc-editions" role="group" aria-label="История версий">
      <h2>История версий</h2>
      {compare&&<button type="button" className="lc-compare" onClick={compare}><Columns2 size={16}/>Сравнить версии</button>}
      {history.map(v=><button type="button" key={v.id} aria-pressed={v.id===revisionId}
        onClick={()=>{toggle();if(v.id!==revisionId)onRevision(v.id)}}>
        <span>{v.date??v.label}{v.date&&<small>{v.label}</small>}
          <small>{v.parent?'На основе версии '+v.parent:'Исходная модель'}</small>
        </span>
        {v.id===revisionId&&<Check size={16}/>}
      </button>)}
    </div>}
  </div>;
}

export type SceneMenu='versions'|'changes'|'details'|'share'|'production';
type Props=HistoryProps&Pick<CanvasProps,'openFile'|'closingFile'|'importing'|'active'|'viewer'|'chatHidden'|'onToggleChat'>&{
  menu:string|null;toggle:(id:SceneMenu)=>void;title?:string;stage?:string;notice?:string;
  dimensions?:ReactNode;children?:ReactNode;format?:string;
};

const reasons={
  share:'Ссылка для клиента пока недоступна. Сервер не поддерживает гостевой доступ к выбранным версиям.',
  production:'Подготовка пока недоступна. Для выдачи B3D нужно положительное заключение независимого инженера именно по этой сборке.',
};
export function SceneFrame({menu,toggle,title,stage,notice,dimensions,children,format,viewer,chatHidden,onToggleChat,
  active,openFile,closingFile,importing,...history}:Props){
  const status=stage??(active?'Агент работает':viewer&&format?format.toUpperCase():'Модель для осмотра');
  const editable=!viewer&&!!dimensions;
  const explanation=menu==='production'||menu==='share'?menu:undefined;
  const chatLabel=viewer?'Изделия':chatHidden?'Показать чат':'Развернуть модель';
  return <>
    <header className="scene-header" aria-label={title||'Модель'}>
      <IconButton icon={viewer||chatHidden?<PanelLeft size={17}/>:<PanelLeftClose size={17}/>} label={chatLabel} onClick={onToggleChat}/>
      {history.revisions.length>0&&<Versions {...history} active={menu==='versions'} toggle={()=>toggle('versions')}
        compare={dimensions&&history.revisionId&&history.revisions.length>1?()=>toggle('changes'):undefined}/>}
      {viewer&&title&&<strong className="scene-filename" title={title}>{title}</strong>}
      {openFile&&<div className="scene-files">
        <Button size="sm" variant="primary" icon={<Box size={16}/>} onClick={openFile} disabled={importing}
          aria-label="Открыть файл" title="Открыть файл B3D или SKP">Открыть файл</Button>
        {closingFile&&<IconButton icon={<X size={16}/>} label="Закрыть файл" onClick={closingFile}/>}
      </div>}
      {editable&&<div className="scene-access" data-menu="">
        <IconButton icon={<Link2 size={17}/>} label="Ссылка для клиента" aria-description={reasons.share}
          expanded={menu==='share'} onClick={()=>toggle('share')}/>
        {active||stage?<span role="status">{stage&&active?'Построение':status}</span>:
          history.revisionId&&<Button className="scene-prepare" variant="primary" icon={<ClipboardCheck size={16}/>}
            aria-label="Подготовить к производству" title={reasons.production}
            aria-description={reasons.production} aria-expanded={menu==='production'}
            onClick={()=>toggle('production')}>Подготовить<span className="scene-long"> к производству</span></Button>}
      </div>}
    </header>
    {explanation&&<div className="scene-explanation" data-menu="" role="status">
      <span>{reasons[explanation]}</span><IconButton icon={<X size={16}/>} label="Закрыть" onClick={()=>toggle(explanation)}/>
    </div>}
    {dimensions&&<div className="scene-summary">
      {dimensions}
      <button data-menu="" className="scene-status" type="button" aria-label="Сведения о модели"
        aria-description={notice??status} aria-expanded={menu==='details'} onClick={()=>toggle('details')}>
        <span>{status}</span>
        {notice&&<span className="scene-notice"><TriangleAlert size={14}/>{notice}</span>}
      </button>
    </div>}
    {children}
  </>;
}
