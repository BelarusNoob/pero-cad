import {Tabs} from '../ui';
import './ChatPane.css';

const screens=[{id:'chat',label:'Чат'},{id:'model',label:'Модель'}] as const;
export function phonePane(width:number,scene:boolean,viewer:boolean){
  return width<=780&&scene&&!viewer;
}

// Вкладки переключают видимость уже смонтированных областей, не заменяя форму и WebGL.
export function ChatPane({model,onChat,onModel}:{model:boolean;onChat:()=>void;onModel:()=>void}){
  const value=model?'model':'chat';
  return <Tabs id="work" label="Рабочая область" className="phone-tabs" tabs={screens}
    value={value} onChange={next=>{if(next!==value)(next==='chat'?onChat:onModel)();}}/>;
}
