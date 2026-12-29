import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@bazis/storage';
import { UsageLedger, measuredCall } from '../../studio/usage/ledger.js';
import { reconcileInterrupted } from '../../studio/agent/recover.js';
import { expenseCsv, summarize } from '../../studio/usage/report.js';
import type { Attempt } from '../../studio/usage/types.js';

const db = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
function plan(): Attempt {
  return {
    id:randomUUID(), jobId:randomUUID(), userId:'engineer', workspaceId:'team', itemId:randomUUID(),
    revisionId:null, role:'designer', operation:'create', provider:'alpha', profileVersion:'one',
    model:'astra', tariff:{version:'spring',currency:'USD',rates:{input:'5',output:'20',cached:'1'}},
  };
}
const receipt = {
  status:'answered',actualModel:'astra',
  usage:{input:10000,output:1000,cached:2000,cacheWrite:0,reasoning:400},
} as const;

describe.skipIf(!db)('Учёт ИИ до создания редакции',()=>{
  let pool: pg.Pool;
  let admin: pg.Pool;
  let ledger: UsageLedger;
  const schema = 'studio_usage_' + randomUUID().replaceAll('-','');
  let created = false;
  beforeAll(async()=>{
    admin = new pg.Pool({connectionString:db});
    await admin.query('CREATE SCHEMA "'+schema+'"');
    created=true;
    pool=new pg.Pool({connectionString:db,options:'-c search_path='+schema+',pg_catalog'});
    expect((await pool.query('SELECT current_schema() AS name')).rows[0].name).toBe(schema);
    await migrate(pool,migrations);
    expect(await migrate(pool,migrations)).toEqual([]);
    ledger=new UsageLedger(pool);
  });
  afterAll(async()=>{
    await pool?.end();
    if(created) await admin.query('DROP SCHEMA "'+schema+'" CASCADE');
    await admin?.end();
  });
  it('выдаёт право на отправку одному процессу и сохраняет тариф до первого ответа', async()=>{
    const a=plan();
    const results=await Promise.all([ledger.begin(a),ledger.begin(a)]);
    expect(results.sort()).toEqual([false,true]);
    a.tariff!.rates.input='1234';
    const restarted=new UsageLedger(pool);
    const first=await restarted.list(a.workspaceId,{itemId:a.itemId!});
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({status:'started',amount:null,userId:'engineer',revisionId:null,tariff:{rates:{input:'5'}}});
    const result=await restarted.finish(a.workspaceId,a.id,receipt);
    expect(result.amount).toBe('0.062');
    expect((await ledger.finish(a.workspaceId,a.id,receipt)).endedAt).toEqual(result.endedAt);
    await expect(ledger.finish(a.workspaceId,a.id,{...receipt,status:'failed'})).rejects.toThrow();
    expect(await ledger.list('someone-else',{itemId:a.itemId!})).toEqual([]);
  });

  it('распознаёт повтор с пропущенными необязательными полями тарифа после записи в JSONB',async()=>{
    const a=plan();
    const tariff={...a.tariff!,long:undefined,rates:{...a.tariff!.rates,cacheWrite:undefined}};
    expect(await ledger.begin({...a,tariff})).toBe(true);
    expect(await ledger.begin({...a,tariff})).toBe(false);
    expect(await ledger.begin(a)).toBe(false);
    const changed={...tariff,rates:{...tariff.rates,cacheWrite:'0'}};
    await expect(ledger.begin({...a,tariff:changed})).rejects.toThrow(/другой попытки/);
    expect(await ledger.list(a.workspaceId,{itemId:a.itemId!})).toHaveLength(1);
  });

  it('сохраняет известный расход без цены при некорректном имени модели в ответе',async()=>{
    for (const actualModel of ['', 'astra\n', 'x'.repeat(256)]) {
      const a=plan();
      const outcome={...receipt,actualModel};
      const {expense}=await measuredCall(ledger,a,async()=>({value:null,outcome}));
      expect(expense).toMatchObject({status:'invalid',actualModel:null,usage:receipt.usage,amount:null});
      expect(expense.endedAt).not.toBeNull();
      expect(await ledger.finish(a.workspaceId,a.id,outcome)).toEqual(expense);
      expect(await ledger.list(a.workspaceId,{itemId:a.itemId!})).toEqual([expense]);
    }
  });

  it('привязывает и неудачную попытку, и ревью к одному результату без двойного списания',async()=>{
    const a=plan();
    await ledger.begin(a);
    await ledger.finish(a.workspaceId,a.id,{...receipt,status:'invalid'});
    const review:Attempt={...a,id:randomUUID(),operation:'review',role:'reviewer'};
    await ledger.begin(review);
    await ledger.finish(a.workspaceId,review.id,receipt);
    const revision=randomUUID();
    await ledger.linkRevision(a.workspaceId,a.jobId,a.itemId!,revision);
    await ledger.linkRevision(a.workspaceId,a.jobId,a.itemId!,revision);
    await expect(ledger.linkRevision(a.workspaceId,a.jobId,a.itemId!,'second')).rejects.toThrow();
    await expect(ledger.linkRevision(a.workspaceId,a.jobId,'other',revision)).rejects.toThrow();
    await expect(ledger.linkRevision('outsider',a.jobId,a.itemId!,revision)).rejects.toThrow();
    const rows=await ledger.list(a.workspaceId,{itemId:a.itemId!});
    expect(rows.map(r=>[r.status, r.amount, r.revisionId])).toEqual([
      ['invalid','0.062',revision],['answered','0.062',revision],
    ]);
    expect(await ledger.list(a.workspaceId,{itemId:a.itemId!,userId:'other'})).toHaveLength(0);
  });

  it('не теряет попытку без ответа и не выдаёт неизвестный расход за бесплатный',async()=>{
    const a=plan();
    await ledger.begin(a);
    const result=await ledger.finish(a.workspaceId,a.id,{status:'unknown',actualModel:null,usage:null});
    expect(result).toMatchObject({operation:'create',amount:null,status:'unknown',usage:null,revisionId:null});
    expect(await ledger.begin(a)).toBe(false);
    await expect(ledger.begin({...a,provider:'another'})).rejects.toThrow();
    await expect(ledger.begin({...a,id:randomUUID(),userId:'other'})).rejects.toThrow();
    await expect(ledger.finish('outsider',a.id,receipt)).rejects.toThrow();
    const different={...a,id:randomUUID()};
    await ledger.begin(different);
    const changed=await ledger.finish(a.workspaceId,different.id,{...receipt,actualModel:'not-requested'});
    expect(changed.amount).toBeNull();
    expect(changed.usage).toEqual(receipt.usage);
    const unknownPrice={...a,id:randomUUID(),tariff:null};
    await ledger.begin(unknownPrice);
    expect((await ledger.finish(a.workspaceId,unknownPrice.id,receipt)).amount).toBeNull();
  });

  it('сначала фиксирует обращение, не повторяет при потере связи и разделяет исполнителей',async()=>{
    const a=plan();
    let sends=0;
    const call=async()=>{
      sends++;
      const [attempt]=await ledger.list(a.workspaceId,{itemId:a.itemId!});
      expect(attempt.status).toBe('started');
      throw new Error('Граница ответа неизвестна');
    };
    await expect(measuredCall(ledger,a,call)).rejects.toThrow('Граница ответа неизвестна');
    await expect(measuredCall(ledger,a,call)).rejects.toThrow(/уже/);
    expect(sends).toBe(1);
    const second={...a,id:randomUUID(),jobId:randomUUID(),userId:'colleague',operation:'edit' as const};
    expect((await measuredCall(ledger,second,async()=>({outcome:receipt,value:'accepted'}))).value).toBe('accepted');
    await ledger.linkRevision(a.workspaceId,second.jobId,a.itemId!,'second');
    const rows=await ledger.list(a.workspaceId,{itemId:a.itemId!});
    expect(rows.map(r=>r.status)).toEqual(['unknown','answered']);
    expect(summarize(rows).byUser).toHaveLength(2);
    const text=expenseCsv(rows,(item,id)=>'https://example.test/items/'+item+'/revisions/'+id);
    expect(text).toContain('/items/'+a.itemId+'/revisions/second');
    expect(text).toContain('0,062');
    expect(text).not.toContain('Граница ответа неизвестна');
  });

  it('закрывает только потерянные обращения этого изделия, сохраняя известные суммы и активные задания',async()=>{
    const a=plan(),scope={workspaceId:a.workspaceId,itemId:a.itemId!};
    const answered={...a,id:randomUUID()};
    const live={...a,id:randomUUID(),jobId:randomUUID()};
    const foreign={...a,workspaceId:randomUUID()};
    const another=plan();
    for(const entry of [a,answered,live,foreign,another])await ledger.begin(entry);
    await ledger.finish(a.workspaceId,answered.id,receipt);
    const events=[{event:{kind:'end',jobId:a.jobId,status:'unknown'}},
      {event:{kind:'end',jobId:another.jobId,status:'unknown'}},{event:{kind:'start',jobId:live.jobId}}];
    await Promise.all([reconcileInterrupted(ledger,scope,events),reconcileInterrupted(ledger,scope,events)]);
    const rows=await ledger.list(a.workspaceId,{itemId:scope.itemId});
    expect(rows.find(r=>r.id===answered.id)).toMatchObject({status:'answered',amount:'0.062'});
    expect(rows.find(r=>r.id===live.id)?.status).toBe('started');
    const interrupted=rows.find(r=>r.id===a.id);
    expect(interrupted).toMatchObject({status:'unknown',amount:null,usage:null});
    expect(interrupted?.endedAt).toBeTruthy();
    expect((await ledger.list(foreign.workspaceId))[0].status).toBe('started');
    expect((await ledger.list(another.workspaceId,{itemId:another.itemId!}))[0].status).toBe('started');
    expect(await ledger.begin(a)).toBe(false);
  });

  it('отделяет служебный расход от изделий и исключает секреты из тарифов',async()=>{
    const a=plan();
    await expect(ledger.begin({...a,itemId:null})).rejects.toThrow();
    await expect(ledger.begin({...a,tariff:{...a.tariff!,secret:'redacted'} as Attempt['tariff']})).rejects.toThrow();
    await ledger.begin({...a,itemId:null,operation:'probe',role:'system'});
    const record=await ledger.finish(a.workspaceId,a.id,receipt);
    expect(record.itemId).toBeNull();
    expect(record.amount).toBe('0.062');
    expect((await ledger.list(a.workspaceId,{from:new Date('2099-01-01')}))).toHaveLength(0);
    expect((await ledger.list(a.workspaceId,{until:new Date('2000-01-01')}))).toHaveLength(0);
  });
});
