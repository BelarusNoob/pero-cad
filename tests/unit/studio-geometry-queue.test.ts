import {createHash} from 'node:crypto';
import {setImmediate} from 'node:timers/promises';
import {expect,it,vi} from 'vitest';
import type {GeometryReview} from '../../studio/kernel/geometry-review.js';
import {GeometryQueue} from '../../studio/server/geometry-queue.js';

const checked:GeometryReview={coverage:'checked',examined:1,notes:[],findings:[],
  motion:{coverage:'checked',examined:1,notes:[],findings:[],motions:[{id:'door',label:'Дверца',kind:'door',tested:30}]},
  contacts:{coverage:'checked',examined:3,notes:[],unconnected:[],pairs:[
    {partIds:['side','lid'],axis:'y',areaMm2:2650,gapMm:0},
  ]}};
const previous:GeometryReview={coverage:'partial',examined:2,notes:['Проверка по сетке.'],
  findings:[{kind:'overlap',partIds:['lid','back'],volumeMm3:3100}]};
function stored(value:string){
  const b3d=Buffer.from(value);
  return {b3d,hashes:{b3d:createHash('sha256').update(b3d).digest('hex')}};
}

it('готовая проверка не обращается к исполнителю даже при занятости очереди',async()=>{
  const run=vi.fn(async()=>checked);
  const queue=new GeometryQueue(run);
  expect(await queue.get({...stored('ready'),geometryReview:checked})).toEqual(checked);
  expect(run).not.toHaveBeenCalled();
});

it('дополняет старую проверку движением один раз и сохраняет измеренные стыки',async()=>{
  const run=vi.fn(async()=>checked);
  const queue=new GeometryQueue(run);
  const old={...previous,contacts:{...checked.contacts!,examined:10}};
  const input={...stored('old-contacts'),geometryReview:old};
  const merged=await queue.get(input);
  expect(merged).toEqual({...old,motion:checked.motion});
  expect(await queue.get(input)).toEqual(merged);
  expect(run).toHaveBeenCalledOnce();
});

it('добавляет контакты к архивной проверке, не меняет ни исходник, ни результат для той же сборки без отчёта',async()=>{
  const run=vi.fn(async()=>checked);
  const queue=new GeometryQueue(run);
  const bare=stored('mixed'),artifact={...bare,geometryReview:previous};
  const [before,without]=await Promise.all([queue.get(artifact),queue.get(bare)]);
  expect(before).toEqual({...previous,contacts:checked.contacts,motion:checked.motion});
  expect(without).toEqual(checked);
  expect(await queue.get(artifact)).toEqual(before);
  expect(artifact.geometryReview.contacts).toBeUndefined();
  expect(run).toHaveBeenCalledTimes(1);
});

it('объединяет совпадающие B3D, проверяет по одному и мягко отвечает при переполнении',async()=>{
  let active=0,peak=0;
  const run=vi.fn(async()=>{
    peak=Math.max(peak,++active);
    await setImmediate();
    active--;
    return checked;
  });
  const queue=new GeometryQueue(run);
  const [first,second,again,busy,ready]=await Promise.all([
    queue.get(stored('one')),queue.get(stored('two')),queue.get(stored('one')),queue.get(stored('overflow')),
    queue.get({...stored('ready'),geometryReview:checked}),
  ]);
  expect(peak).toBe(1);
  expect(run).toHaveBeenCalledTimes(2);
  expect([first,second,again,ready]).toEqual([checked,checked,checked,checked]);
  expect(busy.coverage).toBe('unavailable');
  expect(await queue.get(stored('one'))).toEqual(checked);
  expect(run).toHaveBeenCalledTimes(2);
});

it('при сбое расчёта контактов оставляет прежние замечания и повторяет проверку по запросу',async()=>{
  const run=vi.fn(async()=>checked).mockRejectedValueOnce(Error('secret'));
  const queue=new GeometryQueue(run);
  const old={...stored('old'),geometryReview:previous};
  const failed=await queue.get(old);
  expect(failed).toMatchObject({...previous,contacts:{coverage:'unavailable',pairs:[],unconnected:[]}});
  expect(JSON.stringify(failed)).not.toContain('secret');
  expect(await queue.get(old)).toEqual({...previous,contacts:checked.contacts,motion:checked.motion});
  expect(run).toHaveBeenCalledTimes(2);
});

it('не кэширует сбой и не передаёт внутреннюю диагностику браузеру',async()=>{
  const run=vi.fn(async()=>checked).mockRejectedValueOnce(Error('secret'));
  const queue=new GeometryQueue(run);
  const key=stored('retry');
  const failure=await queue.get(key);
  expect(failure.coverage).toBe('unavailable');
  expect(JSON.stringify(failure)).not.toContain('secret');
  expect(await queue.get(key)).toEqual(checked);
  expect(run).toHaveBeenCalledTimes(2);
});

it('вытесняет старые результаты и не запускает проверку файлов сверх размера выдачи',async()=>{
  const run=vi.fn(async()=>checked);
  const queue=new GeometryQueue(run);
  const huge={...stored('huge'),b3d:Buffer.alloc(32*1024*1024+1)};
  expect((await queue.get(huge)).coverage).toBe('unavailable');
  expect(run).not.toHaveBeenCalled();
  for(let i=0;i<33;i++)await queue.get(stored(String(i)));
  await queue.get(stored('0'));
  expect(run).toHaveBeenCalledTimes(34);
});

it('прерывает расчёт при уходе последнего зрителя, затем принимает новое задание',async()=>{
  const run=vi.fn(async(_bytes:Buffer,signal:AbortSignal)=>{
    await setImmediate();
    signal.throwIfAborted();
    return checked;
  });
  const queue=new GeometryQueue(run);
  const first=new AbortController(),second=new AbortController(),item=stored('shared');
  const a=queue.get(item,first.signal),b=queue.get(item,second.signal);
  await Promise.resolve();
  first.abort();
  expect(run.mock.calls[0][1].aborted).toBe(false);
  second.abort();
  expect(run.mock.calls[0][1].aborted).toBe(true);
  expect((await a).coverage).toBe('unavailable');
  expect((await b).coverage).toBe('unavailable');
  expect(await queue.get(item)).toEqual(checked);
  expect(run).toHaveBeenCalledTimes(2);
});

it('при немедленном повторном открытии ожидающей редакции возвращает результат новой вкладке',async()=>{
  let release!:()=>void;
  const blocker=new Promise<void>(ok=>{release=ok;});
  const run=vi.fn(async(bytes:Buffer)=>{
    if(bytes.toString()==='one')await blocker;
    return checked;
  });
  const queue=new GeometryQueue(run);
  const a=queue.get(stored('one'));
  const cancel=new AbortController();
  const b=queue.get(stored('two'),cancel.signal);
  await setImmediate();
  cancel.abort();
  const again=queue.get(stored('two'));
  release();
  await Promise.all([a,b]);
  expect(await again).toEqual(checked);
  expect(run).toHaveBeenCalledTimes(2);
});

it('возвращает недоступность для повреждённого B3D, прочитанного в дочернем процессе',async()=>{
  const result=await new GeometryQueue().get(stored('broken'));
  expect(result).toMatchObject({coverage:'unavailable',findings:[],examined:0});
  expect(result.notes.join(' ')).toContain('прочитать геометрию архивной редакции');
},15000);
