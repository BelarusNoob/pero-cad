import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@bazis/storage';
import { SessionJournal } from '../../studio/agent/journal.js';
import { StudioAccess, type Actor } from '../../studio/server/access.js';

const db=process.env.BAZIS_WEB_TEST_DATABASE_URL;
const migrations=fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const member=(userId:string,workspaceId='team',admin=false):Actor=>({workspaceId,userId,admin});
const alice=member('employee:a');
const bob=member('employee:b');
const chief=member('employee:admin','team',true);

describe.skipIf(!db)('Права на изделие в студии',()=>{
  const schema='studio_acl_'+randomUUID().replaceAll('-','');
  let admin:pg.Pool;
  let pool:pg.Pool;
  let acl:StudioAccess;
  let created=false;
  const previous=randomUUID(), unowned=randomUUID();

  async function seed(itemId:string,userId?:unknown) {
    const journal=new SessionJournal(pool);
    const scope={workspaceId:alice.workspaceId,itemId};
    await journal.append(scope,0,'legacy',{kind:'progress',userId:bob.userId});
    await journal.append(scope,1,'first',{kind:'input',userId});
    await journal.append(scope,2,'later',{kind:'input',userId:bob.userId});
  }

  beforeAll(async()=>{
    admin=new pg.Pool({connectionString:db});
    await admin.query('CREATE SCHEMA "'+schema+'"');
    created=true;
    pool=new pg.Pool({connectionString:db,options:'-c search_path='+schema+',pg_catalog'});
    expect((await pool.query('SELECT current_schema() AS name')).rows[0].name).toBe(schema);
    // Воспроизводим именно журнал, существовавший до добавления прав.
    const history='043_studio_sessions.sql';
    await pool.query(await readFile(join(migrations,history),'utf8'));
    await pool.query('CREATE TABLE schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    await pool.query('INSERT INTO schema_migrations(name) VALUES($1)',[history]);
    await seed(previous,alice.userId);
    await seed(unowned);
    await migrate(pool,migrations);
    expect(await migrate(pool,migrations)).toEqual([]);
    acl=new StudioAccess(pool);
  });
  afterAll(async()=>{
    await pool?.end();
    if(created) await admin.query('DROP SCHEMA "'+schema+'" CASCADE');
    await admin?.end();
  });

  it('определяет автора по первому сообщению, не отдаёт неопознанную историю следующему автору',async()=>{
    expect(await acl.permission(alice,previous)).toBe('owner');
    expect(await acl.owner(alice,previous)).toBe(alice.userId);
    expect(await acl.owner(chief,previous)).toBe(alice.userId);
    expect(await acl.owner(chief,unowned)).toBeNull();
    await expect(acl.owner(bob,previous)).rejects.toThrow();
    expect(await acl.permission(bob,previous)).toBeNull();
    expect(await acl.claim(bob,previous)).toBe(false);
    expect(await acl.permission(chief,unowned)).toBe('admin');
    expect(await acl.claim(bob,unowned)).toBe(false);
    expect((await acl.list(bob)).has(unowned)).toBe(false);
    expect((await acl.list(chief)).get(previous)).toBe('admin');
  });

  it('учитывает прямые записи журнала и не позволяет присвоить изделие с некорректным первым автором',async()=>{
    const valid=randomUUID();
    await seed(valid,alice.userId);
    expect(await acl.permission(alice,valid)).toBe('owner');
    for(const userId of [undefined,42,'','   ','x\n','a'.repeat(256)]){
      const id=randomUUID();
      await seed(id,userId);
      expect(await acl.claim(bob,id)).toBe(false);
      expect(await acl.permission(chief,id)).toBe('admin');
    }
  });

  it('назначает одного владельца при конкурирующих первых записях и не меняет его при повторе',async()=>{
    const id=randomUUID();
    expect(await acl.permission(chief,id)).toBeNull();
    const actors=Array.from({length:6},(_,n)=>member('writer-'+n));
    const results=await Promise.all(actors.map(user=>new StudioAccess(pool).claim(user,id)));
    expect(results.filter(Boolean)).toHaveLength(1);
    const winner=actors[results.indexOf(true)];
    expect(await acl.claim(winner,id)).toBe(true);
    expect(await acl.permission({...winner,admin:true},id)).toBe('owner');
    expect((await acl.list(winner)).get(id)).toBe('owner');
    expect(await acl.permission(chief,id)).toBe('admin');
    expect(await acl.claim(chief,id)).toBe(true);
    expect(await acl.permission(winner,id)).toBe('owner');
  });

  it.each(['viewer','editor'])('игнорирует исторические разрешения %s, не меняет ни их, ни владельца',async role=>{
    const id=randomUUID();
    await acl.claim(alice,id);
    await pool.query('INSERT INTO studio_item_grants (workspace_id,item_id,user_id,role) VALUES ($1,$2,$3,$4)',
      [alice.workspaceId,id,bob.userId,role]);
    const current=new StudioAccess(pool);
    expect(await current.permission(bob,id)).toBeNull();
    expect((await current.list(bob)).has(id)).toBe(false);
    expect(await current.claim(bob,id)).toBe(false);
    await expect(current.owner(bob,id)).rejects.toThrow();
    expect(await current.owner(chief,id)).toBe(alice.userId);
    expect(await current.permission(chief,id)).toBe('admin');
    expect(await current.permission(alice,id)).toBe('owner');
    const saved=await pool.query('SELECT role FROM studio_item_grants WHERE workspace_id=$1 AND item_id=$2',[alice.workspaceId,id]);
    expect(saved.rows).toEqual([{role}]);
  });

  it('разделяет владельцев и администраторов двух областей даже для одинаковых идентификаторов',async()=>{
    const id=randomUUID();
    const other=member('employee:a','another');
    const remote=member('employee:admin','another',true);
    await acl.claim(alice,id);
    expect(await acl.permission(other,id)).toBeNull();
    expect(await acl.permission(remote,id)).toBeNull();
    expect((await acl.list(remote)).has(id)).toBe(false);
    await expect(acl.owner(remote,id)).rejects.toThrow();
    const writer=member(bob.userId,'another');
    expect(await acl.claim(writer,id)).toBe(true);
    expect(await acl.owner(remote,id)).toBe(writer.userId);
    expect(await acl.owner(chief,id)).toBe(alice.userId);
    expect(await acl.permission(bob,id)).toBeNull();
  });

  it('отклоняет недопустимые идентификаторы до резервирования изделия',async()=>{
    const id=randomUUID();
    for(const value of ['',' ','a'.repeat(256),'x\n']){
      await expect(acl.claim(member(value),id)).rejects.toThrow();
      await expect(acl.claim(member('writer',value),id)).rejects.toThrow();
      await expect(acl.claim(alice,value)).rejects.toThrow();
    }
    await expect(acl.claim({...bob,admin:'true' as unknown as boolean},id)).rejects.toThrow();
    expect(await acl.permission(chief,id)).toBeNull();
  });
});
