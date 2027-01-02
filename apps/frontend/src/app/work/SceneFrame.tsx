import type {ReactNode} from 'react';
import {FileUp,SquarePen,ClipboardCheck,Link2,PanelLeft,PanelLeftClose,TriangleAlert,X} from 'lucide-react';
import type {CanvasProps} from '../../live/types';
import {Button,IconButton} from '../ui';
import {History,type HistoryProps} from './History';
export {versionDate} from './History';
import './SceneFrame.css';

export type SceneMenu='versions'|'changes'|'details'|'share'|'production';
type Props=HistoryProps&Pick<CanvasProps,'openFile'|'createItem'|'closingFile'|'importing'|'active'|'viewer'|'chatHidden'|'onToggleChat'>&{
  menu:string|null;toggle:(id:SceneMenu)=>void;title?:string;stage?:string;notice?:string;
  dimensions?:ReactNode;children?:ReactNode;format?:string;
};

const reasons={
  share:'Ссылка для клиента пока недоступна. Сервер не поддерживает гостевой доступ к выбранным версиям.',
  production:'Подготовка пока недоступна. Для выдачи B3D нужно положительное заключение независимого инженера именно по этой сборке.',
};
export function SceneFrame({menu,toggle,title,stage,notice,dimensions,children,format,viewer,chatHidden,onToggleChat,
  active,openFile,createItem,closingFile,importing,...history}:Props){
  const status=stage??(viewer&&format?(format==='skp'?'Статичная модель SKP':'B3D для осмотра'):
    active?'Агент работает':'Модель для осмотра');
  const editable=!viewer&&!!dimensions;
  const explanation=menu==='production'||menu==='share'?menu:undefined;
  const chatLabel=viewer?'Изделия':chatHidden?'Показать чат':'Развернуть модель';
  return <>
    <header className="scene-header" aria-label={title||'Модель'}>
      {viewer&&createItem?<Button variant="ghost" size="sm" onClick={createItem}
        icon={<SquarePen size={16}/>}>Создать</Button>:
        <IconButton className="scene-toggle" icon={viewer||chatHidden?<PanelLeft size={17}/>:<PanelLeftClose size={17}/>} label={chatLabel} onClick={onToggleChat}/>}
      {history.revisions.length>0&&<History {...history} active={menu==='versions'} toggle={()=>toggle('versions')}
        compare={dimensions&&history.revisionId&&history.revisions.length>1?()=>toggle('changes'):undefined}/>}
      {viewer&&title&&<strong className="scene-filename" title={title}>{title}</strong>}
      {openFile&&<div className="scene-files">
        <Button size="md" variant="primary" icon={<FileUp size={16}/>} onClick={openFile} disabled={importing}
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
