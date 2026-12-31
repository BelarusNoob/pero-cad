import {createHash} from 'node:crypto';
import {expect,it,vi} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import * as queues from '../../studio/server/geometry-queue.js';
import {hardwareMotionSample} from './studio-hardware-motion-fixture.js';
import type {HardwareMotionReview} from '../../studio/kernel/hardware-motion.js';

const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const checked:HardwareMotionReview={coverage:'checked',motions:[],notes:[],tested:1,examined:1,findings:[],parts:[],unverified:0};

it('перед повторным использованием проверки открывания подтверждает байты и не отдаёт изменённый отчёт',async()=>{
  const run=vi.fn(async()=>structuredClone(checked));
  expect(queues).toHaveProperty('MotionQueue');
  const queue=new queues.MotionQueue(run);
  try{
    const b3d=Buffer.from('first'),sha256=sha(b3d);
    const first=await queue.get({b3d,sha256});
    expect(first).toEqual(checked);
    first.notes.push('Изменение только в клиенте');
    const changed=Buffer.from('second');
    expect((await queue.get({b3d:changed,sha256})).coverage).toBe('unavailable');
    expect(await queue.get({b3d,sha256})).toEqual(checked);
    expect(run).toHaveBeenCalledOnce();
    await queue.get({b3d:changed,sha256:sha(changed)});
    expect(run).toHaveBeenCalledTimes(2);
  }finally{await queue.close();}
});

it('проверяет неизменяемую копию сборки и отменяет вычисление только после последнего запроса',async()=>{
  const run=vi.fn(async(bytes:Buffer,signal:AbortSignal)=>{
    await new Promise<void>(resolve=>setImmediate(resolve));
    signal.throwIfAborted();
    return {...checked,notes:[bytes.toString()]};
  });
  const queue=new queues.MotionQueue(run);
  try{
    const b3d=Buffer.from('first'),sha256=sha(b3d),cancel=new AbortController();
    const a=queue.get({b3d,sha256},cancel.signal);
    const b=queue.get({b3d,sha256});
    b3d.fill(0);
    cancel.abort();
    expect((await a).coverage).toBe('unavailable');
    expect((await b).notes).toEqual(['first']);
    expect(run).toHaveBeenCalledOnce();
    const last=new AbortController(),file={b3d,sha256:sha(b3d)};
    const task=queue.get(file,last.signal);
    await Promise.resolve();
    last.abort();
    expect(run.mock.calls[1][1].aborted).toBe(true);
    expect((await task).coverage).toBe('unavailable');
    expect((await queue.get(file)).coverage).toBe('checked');
    expect(run).toHaveBeenCalledTimes(3);
  }finally{await queue.close();}
});

it.skipIf(!hasB3dExporter)('штатный расчёт видит препятствие на пути ручки без отправки программы',async()=>{
  const {b3d}=await hardwareMotionSample();
  const queue=new queues.MotionQueue();
  try{
    const report=await queue.get({b3d,sha256:sha(b3d)});
    expect(report.coverage).toBe('partial');
    expect(report.findings).toContainEqual(expect.objectContaining({kind:'travel'}));
    expect(report.notes.join(' ')).toMatch(/без.*геометр/iu);
    expect(JSON.stringify(report)).not.toMatch(/TriData|PERO_MOUNT|data:image|\.b3d/iu);
  }finally{await queue.close();}
},30000);
