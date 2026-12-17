import { useEffect, useState } from 'react';
import { Alert, Button, Checkbox, Group, NativeSelect, Stack, Text, TextInput } from '@mantine/core';
import { Library } from 'lucide-react';
import type { ConstructionCard } from '../../../packages/web-model/src/construction-search';
import { ApiError, errorText, request } from './api';
import { Dialog } from './Dialog';
import type { SessionExpired } from './use-cad-read';
import './construction-library.css';

type Row = Omit<ConstructionCard,'boxes'> & {parts:number};
export type ReuseDimensions={card:string;width:number;height:number;depth:number};
type Options={onExpired:SessionExpired;onUse?:(input:ReuseDimensions)=>Promise<void>;initialId?:string;label?:string;disabled?:boolean};
const path='/cad/planner/knowledge';
const sizes=(c:Row|ConstructionCard)=>[c.width,c.height,c.depth].join(' × ')+' мм';

export function ConstructionView({card,angle}:{card:ConstructionCard;angle:number}) {
  const size=[card.width,card.height,card.depth];
  const yaw=[-.62,0,Math.PI/2,0][angle], pitch=[.34,0,0,Math.PI/2][angle];
  const scale=230/Math.max(1,Math.hypot(...size));
  const project=(point:number[])=>{
    const [x,y,z]=point.map((v,i)=>v-size[i]/2);
    const depth=z*Math.cos(yaw)-x*Math.sin(yaw);
    return [200+scale*(x*Math.cos(yaw)+z*Math.sin(yaw)),130-scale*(y*Math.cos(pitch)+depth*Math.sin(pitch)),
      depth*Math.cos(pitch)-y*Math.sin(pitch)];
  };
  const faces=card.boxes.flatMap(box=>{
    const vertices=Array.from({length:8},(_,v)=>project([0,1,2].map(i=>v & (1<<i)?box.max[i]:box.min[i])));
    return [[0,1,3,2],[4,5,7,6],[0,2,6,4],[1,3,7,5],[0,1,5,4],[2,3,7,6]].map((indices,n)=>{
      const points=indices.map(i=>vertices[i]);
      const color=box.role==='Фасад'?['#629689','#34685d','#97bbac']:['#ddc9aa','#b09873','#f3e5cc'];
      return {points:points.map(p=>p.slice(0,2).join(',')).join(' '),
        z:points.reduce((s,p)=>s+p[2],0),fill:color[Math.floor(n/2)]};
    });
  });
  return <svg className="construction-view" viewBox="0 0 400 260" role="img" aria-label="Габаритная схема">
    {faces.sort((a,b)=>b.z-a.z).map((face,i)=>
      <polygon key={i} points={face.points} stroke="#3b423e" strokeWidth=".45" fill={face.fill}/>)}
  </svg>;
}

export function ConstructionLibrary({onExpired,onUse,initialId,label,disabled}:Options) {
  const [opened,setOpened]=useState(false);
  return <>
    <Button size="compact-sm" variant="default" disabled={disabled} leftSection={<Library size={15}/>} onClick={()=>setOpened(true)}>{label??'База конструкций'}</Button>
    {opened && <Dialog wide title="База конструкций" onClose={()=>setOpened(false)}>
      <LibraryBrowser initialId={initialId} onExpired={onExpired} onUse={onUse && (async input=>{await onUse(input);setOpened(false)})}/>
    </Dialog>}
  </>;
}

function LibraryBrowser({onExpired,onUse,initialId}:Options) {
  const [filters,setFilters]=useState({q:'',scope:'',width:'',height:'',depth:'',thickness:'',completed:'',reusable:''});
  const [offset,setOffset]=useState(0);
  const [result,setResult]=useState<{total:number;items:Row[]}>();
  const [id,setId]=useState(initialId??'');
  const [dims,setDims]=useState<ReuseDimensions>();
  const [busy,setBusy]=useState(false);
  const [detail,setDetail]=useState<ConstructionCard>();
  const [error,setError]=useState('');
  const [angle,setAngle]=useState(0);
  function set(key:keyof typeof filters,value:string) {
    setFilters(previous=>({...previous,[key]:value}));setOffset(0);setId('');
  }
  useEffect(()=>{
    const controller=new AbortController();
    setError('');setResult(undefined);setDetail(undefined);
    const params=new URLSearchParams(Object.entries(filters).filter(([,v])=>v));
    params.set('offset',String(offset));
    const signal=controller.signal;
    const timer=setTimeout(async()=>{
      try{
        if(id) {
          const {card,canReuse}=await request<{card:ConstructionCard;canReuse:boolean}>(path+'/'+id,{signal});
          if(!signal.aborted) {
            setDetail(card);
            setDims(canReuse?{card:id,width:card.width,height:card.height,depth:card.depth}:undefined);
          }
        }else{
          const data=await request<{total:number;items:Row[]}>(path+'?'+params,{signal});
          if(!signal.aborted)setResult(data);
        }
      }catch(e){
        if(!signal.aborted){
          if(e instanceof ApiError&&e.status===401)onExpired(e);
          else setError(errorText(e));
        }
      }
    },id?0:180);
    return ()=>{clearTimeout(timer);controller.abort()};
  },[filters,offset,id,onExpired]);
  return <Stack gap="sm" className="construction-library">
    {id ? <Button variant="default" size="compact-sm" onClick={()=>setId('')}>К результатам поиска</Button> : <>
      <Group grow>
        <TextInput label="Поиск" placeholder="Например, ящик ЛДСП" value={filters.q} onChange={e=>set('q',e.currentTarget.value)}/>
        <NativeSelect label="Раздел" data={[{value:'',label:'Все'},{value:'model',label:'Модели B3D'},
          {value:'assembly',label:'Узлы B3D'},{value:'component',label:'Компоненты SKP'}]}
          value={filters.scope} onChange={e=>set('scope',e.currentTarget.value)}/>
      </Group>
      <div className="library-dims">
        {([['width','Ширина'],['height','Высота'],['depth','Глубина'],['thickness','Толщина']] as const).map(([k,label])=>
          <TextInput key={k} label={label+', мм'} type="number" step={.1} min={.1} value={filters[k]}
            onChange={e=>set(k,e.currentTarget.value)}/>)}
      </div>
      <Checkbox label="Только завершённые изделия" checked={!!filters.completed} onChange={e=>set('completed',e.currentTarget.checked?'1':'')}/>
      <Checkbox label="Подходит для пересчёта" checked={!!filters.reusable} onChange={e=>set('reusable',e.currentTarget.checked?'1':'')}/>
    </>}
    {error?<Alert color="red" role="alert">{error}</Alert>:!result&&!detail&&<Text role="status">Ищем конструкции…</Text>}
    {result&&<>
      <Text size="sm" c="dimmed" role="status">Найдено {result.total} · По близости габаритов</Text>
      <div className="construction-results scrollable">{result.items.map(item=>
        <button key={item.id} onClick={()=>setId(item.id)}>
          <b>{item.family} · {item.kind.toUpperCase()}</b><span>{sizes(item)}</span>
          <small>{item.materials.join(', ')} · {item.parts} в схеме</small>
        </button>)}</div>
      <Group justify="space-between">
        <Button size="compact-sm" variant="default" disabled={!offset} onClick={()=>setOffset(offset-20)}>Назад</Button>
        <Button size="compact-sm" variant="default" disabled={offset+result.items.length>=result.total} onClick={()=>setOffset(offset+20)}>Далее</Button>
      </Group>
    </>}
    {detail&&<>
      <Text fw={650}>{detail.family} · {sizes(detail)}</Text>
      <ConstructionView card={detail} angle={angle}/>
      <Group justify="center" gap="xs">{['Объём','Спереди','Сбоку','Сверху'].map((name,i)=>
        <Button key={i} variant={i===angle?'filled':'default'} size="compact-sm" onClick={()=>setAngle(i)}>{name}</Button>)}</Group>
      <Text size="sm">Источник {detail.kind.toUpperCase()} · {detail.source} · Совпадающих раскладок {detail.examples}</Text>
      {dims&&onUse&&<Stack gap="xs">
        <div className="library-dims">
          {([['width','Ширина'],['height','Высота'],['depth','Глубина']] as const).map(([k,label])=>
            <TextInput key={k} label={label+', мм'} type="number" step={.1} min={.1} value={dims[k]||''}
              onChange={e=>setDims({...dims,[k]:Number(e.currentTarget.value)})}/>)}
        </div>
        <Button loading={busy} onClick={async()=>{
          if(busy)return;
          setBusy(true);setError('');
          try{await onUse(dims)}catch(e){setError(errorText(e))}finally{setBusy(false)}
        }}>Предпросмотр узла</Button>
        <Text size="xs" c="dimmed">Узел будет добавлен справа от имеющейся мебели после подтверждения. Переносятся только панели.</Text>
      </Stack>}
      <Alert color="yellow">{detail.kind==='skp'?'Габарит в локальных осях SketchUp до установки.':
        'Схема по габаритам распознанных панелей. Вырезы, фурнитуру и присадку нужно сверить отдельно.'}</Alert>
      <div className="construction-results scrollable">{detail.boxes.map((item,i)=><div key={i}>
        <b>{item.role}</b><span>{item.max.map((v,j)=>+(v-item.min[j]).toFixed(1)).join(' × ')} мм</span>
        <small>{item.stock} · Кромки {item.edges} · Обработки {item.cuts}</small>
      </div>)}</div>
    </>}
  </Stack>;
}
