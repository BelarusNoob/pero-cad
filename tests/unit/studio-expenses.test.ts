import Fastify from 'fastify';
import type { Pool } from 'pg';
import { afterEach, expect, it, vi } from 'vitest';
import { UsageLedger } from '../../studio/usage/ledger.js';
import type { Expense } from '../../studio/usage/types.js';
import { registerExpenses } from '../../studio/server/expenses.js';

const item='77bb3720-902d-4705-802c-c25793e3cb88';
const rev='f2a0a4ad-ed16-4e16-9a7e-3bec2d2b479b';
const legacy='9b90a267-6d3b-41fd-bde9-dda6194d214c';
const path='/studio-api/expenses';

function row(id:string,patch:Partial<Expense>={}):Expense{
  return {id,workspaceId:'team',userId:'anna',itemId:item,revisionId:rev,jobId:'job-'+id,operation:'create',
    role:'designer',provider:'one',profileVersion:'demo',model:'test',actualModel:'test',
    status:'answered',startedAt:'2026-12-29T11:35:10.000Z',endedAt:'2026-12-29T11:35:20.000Z',
    usage:{input:120,output:12,cached:40,cacheWrite:2,reasoning:5},
    tariff:{version:'private-rate',currency:'USD',rates:{input:'1',output:'2'}},
    amount:'0.000144',currency:'USD',...patch};
}
const list=[
  row('a'),
  row('b',{provider:'two',userId:'oleg',amount:'0.000000000000000001'}),
  row('c',{userId:'oleg',amount:null,status:'started',usage:null,actualModel:null,endedAt:null,revisionId:null}),
  row('d',{itemId:legacy,actualModel:'snap',amount:null,status:'invalid'}),
  row('e',{operation:'probe',role:'system',itemId:null,revisionId:null,currency:'EUR',amount:'0.08',
    tariff:{version:'v2',currency:'EUR',rates:{input:'1',output:'1'}}}),
];

const apps:ReturnType<typeof Fastify>[]=[];
afterEach(async()=>{
  vi.restoreAllMocks();
  await Promise.all(apps.splice(0).map(app=>app.close()));
});

function setup(admin:boolean|null=true,records:Expense[]=list){
  const app=Fastify();
  apps.push(app);
  const load=vi.spyOn(UsageLedger.prototype,'list').mockResolvedValue(records);
  const query=vi.fn().mockResolvedValue({rows:[{item_id:item,title:'Полка',revision_id:rev,revision_no:1}]});
  const authorize=vi.fn(async()=>admin===null?null:{workspaceId:'team',userId:'lead',admin});
  registerExpenses(app,{pool:{query} as unknown as Pool,authorize,origin:'https://cad.example/studio/'});
  const get=(url=path)=>app.inject({url,headers:{host:'foreign.test'}});
  return {load,query,get,authorize};
}

it.each([null,false])('запрещает отчёт и выгрузку до чтения журнала без прав администратора %#',async admin=>{
  const {get,query,load}=setup(admin);
  expect((await get()).statusCode).toBe(403);
  expect((await get(path+'.csv')).statusCode).toBe(403);
  expect(load).not.toHaveBeenCalled();
  expect(query).not.toHaveBeenCalled();
});

it('учитывает частичные суммы, исходные счётчики, фактическую модель и валюту, не выдаёт приватные тарифы',async()=>{
  const {get,query,load}=setup();
  const response=await get();
  expect(response.statusCode).toBe(200);
  expect(load).toHaveBeenCalledWith('team',expect.any(Object));
  expect(query.mock.calls[0][1][0]).toBe('team');
  expect(response.headers['cache-control']).toContain('no-store');
  expect(response.body).not.toContain('private-rate');
  const data=response.json();
  expect(data.total).toMatchObject({
    attempts:5,unknownAmounts:2,unknownUsage:1,started:1,
    tokens:{input:480,output:48},
    currencies:[{currency:'USD',knownAmount:'0.000144000000000001'},{currency:'EUR',knownAmount:'0.08'}],
  });
  expect(data.byUser.find((r:{key:string})=>r.key==='oleg')).toMatchObject({attempts:2,unknownUsage:1,tokens:{input:120,output:12}});
  expect(data.byModel).toHaveLength(3);
  expect(data.byModel).toContainEqual(expect.objectContaining({key:'snap',provider:'one',unknownAmounts:1}));
  expect(data.byItem).toContainEqual(expect.objectContaining({key:null,attempts:1}));
  expect(data.byItem).toContainEqual(expect.objectContaining({key:legacy,available:false}));
  expect(data.byRevision).toContainEqual(expect.objectContaining({key:rev,itemId:item,number:1,attempts:2,title:'Полка'}));
  expect(data.byRevision).toContainEqual(expect.objectContaining({key:rev,itemId:legacy,number:null,available:false}));
});

it('отличает неизвестные счётчики от нулевых и не суммирует размышления со всем выходом',async()=>{
  const {get}=setup(true,[row('missing',{usage:null,amount:null}),row('zero',{userId:'oleg',amount:'0',
    usage:{input:0,output:0,reasoning:null,cached:null,cacheWrite:null}})]);
  const data=(await get()).json();
  expect(data.byUser[0].tokens).toMatchObject({input:null,output:null});
  expect(data.byUser[0].currencies[0].knownAmount).toBeNull();
  expect(data.byUser[1].tokens).toMatchObject({input:0,output:0});
  expect(data.byUser[1].currencies[0].knownAmount).toBe('0');
});

it('применяет одинаковые фильтры к таблице и CSV и не использует заголовок Host в ссылке',async()=>{
  const {get,load}=setup();
  const q='?userId=oleg&itemId='+item+'&provider=two&model=test&from=2026-12-28T21:00:00.000Z&until=2026-12-29T21:00:00.000Z';
  expect((await get(path+q)).json().total.attempts).toBe(1);
  const csv=await get(path+'.csv'+q);
  expect(csv.statusCode).toBe(200);
  expect(csv.headers['content-disposition']).toContain('expenses.csv');
  expect(csv.body).toContain('https://cad.example/studio/?item='+item+'&revision='+rev);
  expect(csv.body).not.toContain('foreign.test');
  expect(csv.body).toContain(';job-b;');
  expect(csv.body).not.toContain(';job-a;');
  expect(csv.body.split('\r\n')).toHaveLength(3);
  for(const [,range] of load.mock.calls)expect(range).toMatchObject({
    from:new Date('2026-12-28T21:00:00Z'),until:new Date('2026-12-29T21:00:00Z'),
  });
});

it('не создаёт битую ссылку для архивной редакции и не принимает чужую рабочую область из URL',async()=>{
  const {get}=setup();
  const csv=await get(path+'.csv?itemId='+legacy);
  expect(csv.statusCode).toBe(200);
  expect(csv.body).toContain(legacy+';'+rev+';;');
  for(const query of ['workspaceId=other','from=wrong','until=2026-02-31T00:00:00Z',
    'from=2026-12-29T01:00:00Z&until=2026-12-29T00:00:00Z','model=one&model=two']){
    expect((await get(path+'?'+query)).statusCode).toBe(400);
  }
});
