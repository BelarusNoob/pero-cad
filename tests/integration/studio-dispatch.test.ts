import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SessionJournal, type SessionKey } from '../../studio/agent/journal.js';
import { openItem, type StudioBackend } from '../../studio/agent/service.js';
import { dispatchOne } from '../../studio/server/dispatch.js';
import { StudioAccess,teamMayRun } from '../../studio/server/access.js';

const db=process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations=fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const scope=(workspaceId=randomUUID() as string):SessionKey=>({workspaceId,itemId:randomUUID()});
const post=()=>({id:randomUUID(),input:{text:'Нужен стол'},userId:'employee:design',profile:'test',mode:'queue' as const});
const baseUrl='https://service.test/v1';

async function answer(){
  const chunk={id:'sse',model:'test',object:'chat.completion.chunk'};
  const data=[
    {...chunk,choices:[{index:0,delta:{role:'assistant',content:'Ответ.'},finish_reason:'stop'}]},
    {...chunk,choices:[],usage:{prompt_tokens:4,completion_tokens:2,total_tokens:6}},
  ].map(event=>'data: '+JSON.stringify(event)+'\n\n');
  return new Response(data.join('')+'data: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
}

describe.skipIf(!db)('Отдельный диспетчер студии',()=>{
  const schema='studio_dispatch_'+randomUUID().replaceAll('-','');
  const previous=scope();
  const options='-c search_path='+schema+',pg_catalog';
  let admin:pg.Pool;
  let pool:pg.Pool;
  let second:pg.Pool;
  let backend:StudioBackend;
  let journal:SessionJournal;
  let directory:string;
  let created=false;

  async function marker({workspaceId,itemId}:SessionKey){
    const row=await pool.query('SELECT wakeup_seq::int AS seq FROM studio_dispatch WHERE workspace_id=$1 AND item_id=$2',
      [workspaceId,itemId]);
    return row.rows[0]?.seq;
  }

  beforeAll(async()=>{
    directory=await mkdtemp(join(tmpdir(),'pero-dispatch-'));
    admin=new pg.Pool({connectionString:db});
    await admin.query('CREATE SCHEMA "'+schema+'"');
    created=true;
    pool=new pg.Pool({connectionString:db,options,max:4});
    second=new pg.Pool({connectionString:db,options,max:2});
    expect((await pool.query('SELECT current_schema() AS name')).rows[0].name).toBe(schema);
    journal=new SessionJournal(pool);
    for(const migration of (await readdir(migrations)).filter(f=>/^04[2-5]_.*\.sql$/.test(f)).sort()){
      await pool.query(await readFile(join(migrations,migration),'utf8'));
      if(migration.startsWith('043_'))await journal.append(previous,0,'old',{...post(),kind:'input'});
    }
    backend={pool,privateArchive:directory,exporter:join(directory,'unused'),
      kernel:{runtime:'vm',image:'sha256:'+'1'.repeat(64)},fetchImpl:answer,
      resolveProfile:()=>({provider:'fixture',version:'a',protocol:'chat',baseUrl,secretRef:'fixture',
        model:'test',images:true,maxOutput:1024,contextWindow:8192,tariff:null}),
      resolver:async()=>({provider:'fixture',baseUrl,apiKey:'fixture'})};
  });

  afterAll(async()=>{
    await pool?.end();
    await second?.end();
    if(created)await admin.query('DROP SCHEMA "'+schema+'" CASCADE');
    await admin?.end();
    if(directory)await rm(directory,{recursive:true,force:true});
  });

  it('подхватывает старые задания и обновляет маркер в той же транзакции только для самостоятельных сообщений',async()=>{
    expect(await marker(previous)).toBe(1);
    const key=scope();
    const tx=await pool.connect();
    try{
      await tx.query('BEGIN');
      await tx.query("INSERT INTO studio_session_events VALUES ($1,$2,1,'test',$3::jsonb)",
        [key.workspaceId,key.itemId,{...post(),kind:'input'}]);
      expect((await tx.query('SELECT 1 FROM studio_dispatch WHERE workspace_id=$1',[key.workspaceId])).rowCount).toBe(1);
      expect(await marker(key)).toBeUndefined();
    }finally{
      await tx.query('ROLLBACK');
      tx.release();
    }
    expect(await marker(key)).toBeUndefined();
    await journal.append(key,0,'a',{kind:'input',join:null});
    await journal.append(key,1,'b',{kind:'input',join:'existing'});
    await journal.append(key,2,'c',{kind:'progress'});
    expect(await marker(key)).toBe(1);
    await journal.append(key,3,'d',{kind:'input'});
    expect(await marker(key)).toBe(4);
  });

  it('при двух пулах не прерывает живой ход и передаёт свободному исполнителю другое изделие',async()=>{
    const first=scope(), other=scope(first.workspaceId), foreign={...first,workspaceId:randomUUID()};
    const release=Promise.withResolvers<void>();
    const started=Promise.withResolvers<void>();
    const waiting=vi.fn(async()=>{started.resolve();await release.promise;return answer();});
    const remote={...backend,pool:second,fetchImpl:vi.fn(answer)};
    await openItem(first,backend).session.send(post());
    await openItem(foreign,backend).session.send(post());
    const job=dispatchOne(first.workspaceId,{...backend,fetchImpl:waiting});
    try{
      await Promise.race([started.promise,job.then(()=>{throw Error('Запрос не был отправлен.');})]);
      expect(await dispatchOne(first.workspaceId,remote)).toBe(false);
      await openItem(other,backend).session.send(post());
      expect(await dispatchOne(first.workspaceId,remote)).toBe(true);
      expect(await marker(other)).toBeUndefined();
      expect(await marker(foreign)).toBe(1);
      expect(remote.fetchImpl).toHaveBeenCalledTimes(1);
      expect((await journal.read(first)).some(e=>e.event.kind==='end')).toBe(false);
    }finally{release.resolve();await job;}
    expect((await journal.read(first)).at(-1)?.event).toMatchObject({kind:'end',status:'completed'});
    expect(waiting).toHaveBeenCalledTimes(1);
    expect(await dispatchOne(first.workspaceId,remote)).toBe(false);
  });

  it('отменяет уже поставленную в очередь команду прежнего редактора до обращения к модели',async()=>{
    const key=scope(),queued=post(),owner='employee:owner';
    const acl=new StudioAccess(pool);
    await acl.claim({workspaceId:key.workspaceId,userId:owner,admin:false},key.itemId);
    await pool.query('INSERT INTO studio_item_grants (workspace_id,item_id,user_id,role) VALUES ($1,$2,$3,$4)',
      [key.workspaceId,key.itemId,queued.userId,'editor']);
    await openItem(key,backend).session.send(queued);
    const fetchImpl=vi.fn(answer);
    const mayRun=teamMayRun(second,key.workspaceId,{invites:new Map([[queued.userId,'invited'],[owner,'owner']])});
    expect(await dispatchOne(key.workspaceId,{...backend,pool:second,mayRun,fetchImpl})).toBe(true);
    expect((await journal.read(key)).at(-1)?.event).toMatchObject({kind:'end',status:'cancelled'});
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await marker(key)).toBeUndefined();
  });

  it('восстанавливает незаконченный ход без нового обращения к модели',async()=>{
    const key=scope(),first=post();
    await openItem(key,backend).session.send(first);
    await journal.append(key,1,'start',{kind:'start',id:first.id,jobId:'lost'});
    const fetchImpl=vi.fn(answer);
    expect(await dispatchOne(key.workspaceId,{...backend,fetchImpl})).toBe(true);
    expect((await journal.read(key)).at(-1)?.event).toMatchObject({kind:'end',status:'unknown',jobId:'lost'});
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await marker(key)).toBeUndefined();
    expect(await dispatchOne(key.workspaceId,backend)).toBe(false);
  });

  it('не удаляет более новое пробуждение, даже если пришедшую команду успел выполнить тот же процесс',async()=>{
    const key=scope();
    const item=openItem(key,backend);
    const fetchImpl=vi.fn(answer).mockImplementationOnce(async()=>{
      await item.session.send(post());
      return answer();
    });
    await item.session.send(post());
    expect(await dispatchOne(key.workspaceId,{...backend,fetchImpl})).toBe(true);
    expect(await marker(key)).toBeGreaterThan(1);
    expect(await dispatchOne(key.workspaceId,{...backend,fetchImpl})).toBe(true);
    expect(await marker(key)).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('при потере соединения с блокировкой прерывает запрос, оставляет задание и не дублирует его при восстановлении',async()=>{
    const key=scope();
    await openItem(key,backend).session.send(post());
    let owner:pg.PoolClient|undefined;
    second.once('acquire',client=>{owner=client;});
    const aborted=Promise.withResolvers<void>();
    const fetchImpl=vi.fn<typeof fetch>(async(_,init)=>new Promise((_,reject)=>{
      const abort=()=>{aborted.resolve();reject(new DOMException('Запрос прерван','AbortError'));};
      init!.signal!.addEventListener('abort',abort,{once:true});
      // Закрываем только своё выделенное подключение, не трогаем чужие процессы PostgreSQL.
      void owner!.end();
    }));
    const attempt=dispatchOne(key.workspaceId,{...backend,pool:second,fetchImpl});
    await expect(attempt).rejects.toThrow();
    await aborted.promise;
    expect(await marker(key)).toBe(1);
    expect(await dispatchOne(key.workspaceId,{...backend,fetchImpl})).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((await journal.read(key)).at(-1)?.event).toMatchObject({kind:'end',status:'unknown'});
    expect(await marker(key)).toBeUndefined();
  });

  it('оставляет соединение для расходного журнала при конкуренции нескольких диспетчеров в одном пуле',async()=>{
    const key=scope(), remote={...backend,pool:second,fetchImpl:vi.fn(answer)};
    await openItem(key,backend).session.send(post());
    await openItem(scope(key.workspaceId),backend).session.send(post());
    const results=await Promise.all([dispatchOne(key.workspaceId,remote),dispatchOne(key.workspaceId,remote)]);
    expect(results.sort()).toEqual([false,true]);
    expect(await dispatchOne(key.workspaceId,remote)).toBe(true);
    expect(remote.fetchImpl).toHaveBeenCalledTimes(2);
    expect(second.idleCount).toBe(second.totalCount);
  });
});
