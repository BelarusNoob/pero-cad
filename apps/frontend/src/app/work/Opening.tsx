import {useState} from 'react';
import {DoorClosed, DoorOpen, Layers, X} from 'lucide-react';
import type {LiveArtifact} from '../../live/types';
import {motionLabels, motionSummary} from '../../live/MotionChecks';
import {Button,IconButton,SearchField,Swatch} from '../ui';

export function openingGroups({parts,motions}: Pick<LiveArtifact,'parts'|'motions'>) {
  const labels=motionLabels(motions);
  const known=new Map(parts.map(p=>[p.id,p]));
  return motions.map((m,i)=>{
    const partIds=new Set(m.tracks.flatMap(t=>t.partIds));
    const members=[...partIds].map(id=>known.get(id));
    // В текущем контракте tracks описывает перемещение, но не подтверждает
    // связь фасада с коробом и завершение движения внешнего доступа.
    const reason=m.kind==='drawer'?'Нет подтверждённой привязки фасада к коробу ящика.':
      !m.tracks.length || m.tracks.some(t=>!t.partIds.length) || members.some(p=>!p)
        ?'Не удалось определить все детали механизма.':undefined;
    const movement=[...new Set(m.tracks.map(t=>t.type==='hinge'?'Поворот':'Выдвижение'))].join(', ');
    const name=labels[i];
    return {id:m.id,name,partIds,reason,color:members[0]?.color,
      description:[movement,motionSummary(m)].filter(Boolean).join(' '),
      query:[name,...members.map(p=>p?.name)].join(' ').toLocaleLowerCase('ru-RU')};
  });
}
export type OpeningGroup=ReturnType<typeof openingGroups>[number];

export function Opening({groups,opened,onMotion,onAll,onParts,onClose}: {
  groups:OpeningGroup[];opened:ReadonlySet<string>;onMotion:(id:string)=>void;
  onAll:(open:boolean)=>void;onParts:()=>void;onClose:()=>void;
}) {
  const [query,setQuery]=useState('');
  const term=query.trim().toLocaleLowerCase('ru-RU');
  const results=groups.filter(g=>g.query.includes(term));
  const canClose=groups.some(g=>!g.reason&&opened.has(g.id));
  const canOpen=groups.every(g=>!g.reason)&&groups.some(g=>!opened.has(g.id));
  return <section className="work-opening" role="group" aria-label="Подвижные группы" data-menu="">
    <header><h2>Открывание</h2><IconButton label="Закрыть панель открывания" icon={<X size={17}/>} onClick={onClose}/></header>
    <p>Показаны группы из модели. Ход механизмов требует проверки.</p>
    <SearchField label="Поиск по подвижным группам" placeholder="Найти деталь" value={query} onChange={setQuery}/>
    <div className="work-opening-list">
      {results.map(g=>{
        const isOpen=opened.has(g.id);
        const Icon=isOpen?DoorOpen:DoorClosed;
        const action=isOpen?'Закрыть':'Открыть';
        return <button key={g.id} type="button" disabled={!!g.reason} aria-pressed={isOpen}
          title={g.reason??action} onClick={()=>onMotion(g.id)}>
          {g.color?<Swatch color={g.color} label="Цвет детали"/>:<span/>}
          <span>{g.name}<small>{g.description}</small>{g.reason&&<small className="work-opening-limit">{g.reason}</small>}</span>
          {!g.reason&&<Icon aria-label={action} size={17}/>}
        </button>;
      })}
      {!results.length&&<p role="status">Ничего не найдено</p>}
    </div>
    <footer>
      <Button variant="ghost" size="sm" icon={<Layers size={16}/>} onClick={onParts}>Состав</Button>
      {canOpen&&<Button variant="ghost" size="sm" onClick={()=>onAll(true)}>Открыть всё</Button>}
      <Button variant="ghost" size="sm" disabled={!canClose} onClick={()=>onAll(false)}>Закрыть всё</Button>
    </footer>
  </section>;
}
