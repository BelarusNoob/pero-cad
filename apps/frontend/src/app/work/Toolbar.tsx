import {ChevronDown,DoorClosed,DoorOpen,Grid2X2,Info,Layers,RotateCcw,Ruler,ScanLine,ZoomIn,ZoomOut} from 'lucide-react';
import type {CameraAction} from '../../types';
import {Button,IconButton} from '../ui';
import type {OpeningGroup} from './Opening';
import './Toolbar.css';

type Menu='parts'|'camera'|'motions'|'details';
export function Toolbar({groups,opened,grid,xray,measure,menu,move,toggle,onGrid,onXray,onMeasure,onMotion}:{
  groups:OpeningGroup[];opened:ReadonlySet<string>;grid:boolean;xray:boolean;measure:boolean;
  menu:Menu|'changes'|'versions'|null;move:(action:CameraAction)=>void;toggle:(id:Menu)=>void;
  onGrid:()=>void;onXray:()=>void;onMeasure:()=>void;onMotion:(id:string)=>void;
}){
  const single=groups.length===1?groups[0]:undefined;
  const direct=single&&!single.reason?single:undefined;
  const open=direct&&opened.has(direct.id);
  const action=direct?(open?'Закрыть дверь':'Открыть дверь'):'Открывание';
  return <div className="work-toolbar" data-menu="">
    <div className="work-tools" role="group" aria-label="Инструменты модели">
      <IconButton label="Рентген" icon={<ScanLine size={17}/>} pressed={xray} onClick={onXray}/>
      <IconButton label="Сетка" icon={<Grid2X2 size={16}/>} pressed={grid} onClick={onGrid}/>
      <IconButton label="Отдалить" icon={<ZoomOut size={17}/>} onClick={()=>move('zoom-out')}/>
      <IconButton label="Приблизить" icon={<ZoomIn size={17}/>} onClick={()=>move('zoom-in')}/>
      <Button variant="ghost" size="sm" className="work-front" aria-label="Вид спереди" title="Вид спереди"
        icon={<DoorClosed size={16}/>} onClick={()=>move('front')}>Спереди</Button>
      <IconButton label="Другие ракурсы" className="work-angles" icon={<ChevronDown size={14}/>}
        expanded={menu==='camera'} onClick={()=>toggle('camera')}/>
      {menu==='camera'&&<div className="lc-menu work-views" role="group" aria-label="Ракурсы">
        <button onClick={()=>move('side')}>Справа</button>
        <button onClick={()=>move('top')}>Сверху</button>
      </div>}
      <IconButton label="Исходный ракурс" icon={<RotateCcw size={17}/>} onClick={()=>move('home')}/>
      <IconButton label="Размеры" icon={<Ruler size={17}/>} pressed={measure} onClick={onMeasure}/>
      <IconButton label="Детали" icon={<Layers size={17}/>} expanded={menu==='parts'} onClick={()=>toggle('parts')}/>
      <IconButton label="Сведения об изделии" icon={<Info size={17}/>} expanded={menu==='details'} onClick={()=>toggle('details')}/>
    </div>
    {!!groups.length&&<Button variant="ghost" className="work-motion" icon={open?<DoorOpen size={17}/>:<DoorClosed size={17}/>}
      aria-label={action} title={single?.reason??action} aria-description={single?.reason}
      aria-expanded={direct?undefined:menu==='motions'} onClick={()=>direct?onMotion(direct.id):toggle('motions')}>
      {action}
    </Button>}
  </div>;
}
