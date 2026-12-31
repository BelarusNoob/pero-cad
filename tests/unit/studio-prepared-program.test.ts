import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import type { Pool } from 'pg';
import {createKernel,prepareKernel} from '../../studio/kernel/runtime/program.js';
import {dispatchOne} from '../../studio/server/dispatch.js';
import {runStudioWorker} from '../../studio/server/worker.js';
import type {StudioBackend} from '../../studio/agent/service.js';

const boot=vi.hoisted(()=>vi.fn());
const cold=vi.hoisted(()=>vi.fn());
vi.mock('../../studio/kernel/runtime/container.js',()=>({runContainer:cold,runPreparedVm:boot}));
vi.mock('../../studio/server/dispatch.js',()=>({dispatchOne:vi.fn()}));

const image='sha256:'+'5'.repeat(64),profile={image,runtime:'vm' as const,timeoutMs:4000};
const job={source:'def build(width): return part(width)',params:{width:100}};
const measured=Buffer.from(JSON.stringify({ok:true,scene:{
  units:'mm',name:'Образец',modules:[{id:'m',name:'Узел'}],
  materials:[{id:'board',name:'Дуб',color:'#AB8B6D'}],
  panels:[{id:'a',moduleId:'m',name:'Панель',materialId:'board',plane:'xy',
    min:[0,0,0],max:[100,60,18],edges:[],holes:[],contours:[[
      {type:'line',start:[0,0],end:[100,0]},{type:'line',start:[100,0],end:[100,60]},
      {type:'line',start:[100,60],end:[0,60]},{type:'line',start:[0,60],end:[0,0]}
    ]]}]
}}));
const seen:Buffer[]=[];
const dispatch=vi.mocked(dispatchOne);
beforeEach(()=>{
  vi.useFakeTimers();
  seen.length=0;
  cold.mockReset().mockResolvedValue(measured);
  boot.mockReset().mockImplementation((_config,available,signal:AbortSignal)=>new Promise((resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    available((packet:Buffer)=>{seen.push(packet);resolve(measured);});
  }));
  dispatch.mockReset();
});
afterEach(()=>vi.useRealTimers());
it('сохраняет байты запроса, проверку параметров и доказательства холодного расчёта',async()=>{
  const reference=await createKernel(profile)(job);
  const original={...profile};
  const warm=prepareKernel(original);
  original.image='замена';
  try{
    await vi.advanceTimersByTimeAsync(0);
    expect(boot).toHaveBeenCalledTimes(1);
    expect(warm.ready()).toBe(true);
    await expect(warm.calculate({...job,params:{x:Infinity}})).rejects.toThrow();
    expect(seen).toHaveLength(0);
    const result=await warm.calculate(job);
    expect(seen).toEqual([cold.mock.calls[0][1]]);
    expect(result.scene).toEqual(reference.scene);
    expect(result.proof).toMatchObject({...reference.proof,elapsedMs:expect.any(Number)});
    expect(boot.mock.calls.every(([c])=>c.image===image&&c.maxOutputBytes===16*1024*1024)).toBe(true);
    expect(cold).toHaveBeenCalledTimes(1);
  }finally{await warm.close();}
  await expect(warm.calculate(job)).rejects.toThrow();
});
it('не создаёт локальную ВМ для сокета, произвольного образа или неверного времени ожидания',()=>{
  for(const replacement of [{vmSocket:'/run/pero/kernel.sock'},{image:'name:tag'},
    {runtime:'runsc' as const},{timeoutMs:Infinity},{timeoutMs:0},{timeoutMs:600001}]){
    expect(()=>prepareKernel({...profile,...replacement})).toThrow();
  }
  expect(boot).not.toHaveBeenCalled();
});
it('готовит вычислитель один раз на рабочий процесс, передаёт между двумя заданиями и завершает при простое',async()=>{
  const stop=new AbortController();
  const backend:StudioBackend={kernel:profile,pool:{} as Pool,privateArchive:'тест',exporter:'тест',
    resolveProfile(){throw Error('не используется');},resolver:async()=>{throw Error('не используется');}};
  dispatch.mockResolvedValueOnce(true).mockResolvedValue(false);
  const run=runStudioWorker({workspaceId:'test',userId:'tester',backend,prewarm:true,signal:stop.signal});
  await vi.advanceTimersByTimeAsync(1);
  try{
    expect(dispatch).toHaveBeenCalledTimes(2);
    const first=dispatch.mock.calls[0][1].kernel;
    expect(first).toBe(dispatch.mock.calls[1][1].kernel);
    expect(first).not.toBe(profile);
    expect(backend.kernel).toBe(profile);
    expect(boot).toHaveBeenCalledTimes(1);
    expect(boot.mock.calls[0][2].aborted).toBe(false);
  }finally{stop.abort();await run;}
  expect(boot.mock.calls[0][2].aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  await runStudioWorker({workspaceId:'test',userId:'tester',backend,prewarm:true,signal:stop.signal});
  expect(boot).toHaveBeenCalledTimes(1);
});
