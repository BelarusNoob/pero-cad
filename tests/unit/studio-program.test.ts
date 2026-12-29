import { describe, expect, it, vi } from 'vitest';
import { createKernel } from '../../studio/kernel/runtime/program.js';

const exchange = vi.hoisted(() => vi.fn());
vi.mock('../../studio/kernel/runtime/container.js', () => ({runContainer:exchange}));
const image = 'sha256:' + '3'.repeat(64);
const request = {source:'def build(width):\n    return assembled(width)', params:{width:500}};
const measured = {
  ok: true, scene: {
    units:'mm',name:'Образец',modules:[{id:'m',name:'Образец'}],
    materials:[{id:'board',name:'Дуб',color:'#AB8B6D'}],
    panels:[{id:'a',moduleId:'m',name:'Панель',materialId:'board',plane:'xy',
      min:[0,0,0],max:[500,60,18],edges:[],holes:[],contours:[[
        {type:'line',start:[0,0],end:[500,0]},{type:'line',start:[500,0],end:[500,60]},
        {type:'line',start:[500,60],end:[0,60]},{type:'line',start:[0,60],end:[0,0]},
      ]]}],
  },
};

describe('Программа построения',()=>{
  it('передаёт исходный текст без фильтра и закрепляет доверенную конфигурацию', async()=>{
    const options = {image,runtime:'vm' as const};
    const kernel = createKernel(options);
    options.image = 'bad';
    exchange.mockResolvedValueOnce(Buffer.from(JSON.stringify(measured)));
    const result = await kernel(request);
    const [config,body] = exchange.mock.calls.at(-1)!;
    expect(config.image).toBe(image);
    expect(JSON.parse(body.toString('utf8'))).toEqual({version:1,...request});
    expect(result.scene).toEqual(measured.scene);
    expect(result.info.partCount).toBe(1);
    expect(result.status).toBe('calculated');
    expect(result.proof.inputHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.proof.image).toBe(image);
  });
  it('до запуска отклоняет подмену профиля и недопустимые параметры', async()=>{
    expect(()=>createKernel({image,runtime:'fixture' as 'vm'})).toThrow();
    expect(()=>createKernel({image:'test:latest',runtime:'vm'})).toThrow();
    const kernel = createKernel({image,runtime:'runsc'});
    const count = exchange.mock.calls.length;
    const many = Object.fromEntries(Array.from({length: 17},(_,index) => [index, 'т'.repeat(140000)]));
    for (const extra of [{image}, {runtime:'fixture'},{params:{width:NaN}},{params:{a:[Infinity]}},{source:''},
      {params:many}, {source:'ф'.repeat(2*1024*1024)}, {source:'test',params:{a:undefined}}]){
      await expect(kernel({...request,...extra} as typeof request)).rejects.toThrow();
    }
    expect(exchange).toHaveBeenCalledTimes(count);
  });
  it('не повторяет автоматически неудачную попытку с меньшей изоляцией', async()=>{
    const kernel = createKernel({image,runtime:'runsc'});
    const count = exchange.mock.calls.length;
    exchange.mockRejectedValueOnce(new Error('Недоступен runsc'));
    await expect(kernel(request)).rejects.toThrow('Недоступен runsc');
    expect(exchange).toHaveBeenCalledTimes(count+1);
  });
});
