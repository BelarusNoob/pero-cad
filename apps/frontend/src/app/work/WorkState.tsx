import {Box,Pause} from 'lucide-react';
import type {EventRow} from '../../live/types';
import {Button,Modal,Status} from '../ui';
import './WorkState.css';

type Stage=NonNullable<EventRow['stage']>;
export const workStages:Record<Stage,string>={
  shape:'Собрана форма',runners:'Добавлены направляющие',joints:'Добавлен крепёж',hardware:'Добавлена фурнитура',
};

// Прогресс не меняет адресата остановки. Новый ход требует нового подтверждения.
export function stopTarget(events:EventRow[]){
  for(let i=events.length-1;i>=0;i--){
    const row=events[i];
    if(row.kind==='start'||row.kind==='end'||row.kind==='stop')return row.seq;
  }
  return 0;
}

export function StopDialog({discard,commands,onConfirm,onCancel}:{
  discard:boolean;commands:string[];onConfirm:()=>void;onCancel:()=>void;
}){
  return <Modal title={discard?'Отменить незавершённые правки?':'Остановить работу?'} onClose={onCancel} className="work-stop">
    <p>{discard?'Последняя сохранённая версия останется доступна. Незавершённые правки и очередь будут отменены.':
      'Остановится текущее задание. Сохранённые версии останутся доступны.'}</p>
    {!!commands.length&&<>
      <strong>{discard?'Будут отменены':'Останутся в очереди'}</strong>
      <ol>{commands.map((text,i)=><li key={i}>{text}</li>)}</ol>
    </>}
    <footer><Button onClick={onCancel}>Отмена</Button>
      <Button variant="danger" onClick={onConfirm}>{discard?'Отменить правки':'Остановить работу'}</Button>
    </footer>
  </Modal>;
}

export function WorkState({stage,active,queue,onQueue,onShowModel,locked,queued=0}:{
  stage?:Stage;active:boolean;queue:boolean;onQueue?:(value:boolean)=>void;onShowModel?:()=>void;
  locked?:boolean;queued?:number;
}){
  if(!active&&!onShowModel)return null;
  return <div className="work-state">
    {onShowModel&&<div className="work-ready">
      <Status tone={active?'progress':'neutral'}>{stage?workStages[stage]:'Модель доступна'}</Status>
      <Button variant="secondary" size="sm" icon={<Box size={15}/>} onClick={onShowModel}>Открыть модель</Button>
    </div>}
    {active&&<div className="work-dispatch" role="group" aria-label="Когда отправить уточнение">
      {onQueue&&<Button size="sm" variant="ghost" aria-pressed={!queue} disabled={locked}
        title="Отправить уточнение к текущему заданию" onClick={()=>onQueue(false)}>Сейчас</Button>}
      <Button size="sm" variant="ghost" aria-pressed={queue} disabled={locked||!onQueue}
        title="Отправить следующим заданием" onClick={()=>onQueue?.(true)}>В очередь{queued?' ('+queued+')':''}</Button>
      <span className="work-no-pause" title="Пауза по запросу пока недоступна">
        <Pause size={13} aria-hidden="true"/>Пауза недоступна
      </span>
    </div>}
  </div>;
}
