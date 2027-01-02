import {useState,type ReactNode} from 'react';
import {Blend,DoorClosed,DoorOpen,Ellipsis,EyeOff,Plus,TriangleAlert,X} from 'lucide-react';
import {Button,IconButton} from '../ui';
import './SelectionCard.css';

type Props={
  name:string;hidden?:boolean;onClear:()=>void;onHide:()=>void;
  transparent:boolean;onTransparent:()=>void;onPin?:()=>void;
  motion?:{open:boolean;reason?:string;onClick:()=>void};children:ReactNode;
};

export function SelectionCard({name,hidden,onClear,onHide,transparent,onTransparent,onPin,motion,children}:Props){
  const [more,setMore]=useState(false);
  return <div className="selection-card" role="group" aria-label="Выбранная деталь" hidden={hidden}
    onKeyDown={e=>{
      if(e.key!=='Escape'||e.defaultPrevented)return;
      e.preventDefault();
      if(more){
        setMore(false);
        e.currentTarget.querySelector<HTMLButtonElement>('header button[aria-expanded]')?.focus();
      }else onClear();
    }}>
    <header>
      <strong title={name}>{name}</strong>
      <IconButton icon={<Ellipsis size={16}/>} label="Свойства и замер" expanded={more} onClick={()=>setMore(!more)}/>
      <IconButton icon={<X size={15}/>} label="Снять выбор" onClick={onClear}/>
    </header>
    {(motion||onPin)&&<div className="selection-actions">
      {motion&&<Button size="sm" variant="ghost" data-menu="" title={motion.reason} aria-description={motion.reason}
        icon={motion.reason?<TriangleAlert size={14}/>:motion.open?<DoorOpen size={15}/>:<DoorClosed size={15}/>}
        onClick={motion.onClick}>{motion.reason?'Ограничение':motion.open?'Закрыть':'Открыть'}</Button>}
      {onPin&&<Button size="sm" variant="ghost" icon={<Plus size={15}/>} onClick={onPin}>В сообщение</Button>}
    </div>}
    <div hidden={!more} className="selection-extra">
      <div className="selection-visibility">
        <IconButton icon={<EyeOff size={16}/>} label="Скрыть деталь" onClick={onHide}/>
        <IconButton icon={<Blend size={16}/>} label={transparent?'Вернуть непрозрачность':'Сделать прозрачной'}
          pressed={transparent} onClick={onTransparent}/>
      </div>
      {children}
    </div>
  </div>;
}
