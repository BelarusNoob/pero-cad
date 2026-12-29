import type { Pool, PoolClient } from 'pg';
import { openItem, type StudioBackend } from '../agent/service.js';

const leases=new WeakMap<Pool,number>();
const lockKey="hashtextextended(jsonb_build_array('studio_dispatch',$1::text,$2::text)::text,0)";

// Блокировка привязана к соединению, а не к долгой транзакции. Пока агент думает,
// HTTP может добавлять сообщения и выставлять остановку в том же журнале.
async function processOne(client:PoolClient,workspaceId:string,backend:StudioBackend,signal:AbortSignal){
  const candidates=await client.query<{item_id:string}>(
    'SELECT item_id FROM studio_dispatch WHERE workspace_id=$1 ORDER BY ticket',[workspaceId]);
  for(const {item_id:itemId} of candidates.rows){
    signal.throwIfAborted();
    const key=[workspaceId,itemId];
    const lock=await client.query<{held:boolean}>('SELECT pg_try_advisory_lock('+lockKey+') AS held',key);
    if(!lock.rows[0].held)continue;
    try{
      // Другой процесс мог снять или заменить маркер между выборкой и захватом.
      // При сбое или новом вводе у остальных изделий сохраняется очередь.
      const current=await client.query<{wakeup_seq:string}>(`
        UPDATE studio_dispatch SET ticket=DEFAULT WHERE workspace_id=$1 AND item_id=$2
        RETURNING wakeup_seq`,key);
      if(!current.rowCount)continue;
      signal.throwIfAborted();
      const item=openItem({workspaceId,itemId},backend,client);
      const {active}=await item.session.dispatchState();
      if(active)await item.session.interruptLostWorker(active);
      // work() всегда завершает обработку сверкой расходов, даже при пустой очереди.
      await item.work(signal);
      signal.throwIfAborted();
      const state=await item.session.dispatchState();
      if(!state.active&&!state.queued){
        await client.query(`
          DELETE FROM studio_dispatch WHERE workspace_id=$1 AND item_id=$2 AND wakeup_seq=$3`,
          [...key,current.rows[0].wakeup_seq]);
      }
      return true;
    }finally{
      const unlock=await client.query<{released:boolean}>('SELECT pg_advisory_unlock('+lockKey+') AS released',key);
      if(!unlock.rows[0].released)throw new Error('Потеряна блокировка изделия.');
    }
  }
  return false;
}

/** Один вызов берёт максимум одно свободное изделие. Веб-процесс в этой области только пишет команды. */
export async function dispatchOne(workspaceId:string,backend:StudioBackend,signal?:AbortSignal):Promise<boolean>{
  if(signal?.aborted)return false;
  const {pool}=backend;
  // Нужен запас для журнала расходов и проверки прав, которые обращаются к пулу независимо от блокировки.
  const limit=pool.options.max-1;
  if(limit<1)throw new Error('Диспетчеру студии нужны минимум два подключения к PostgreSQL.');
  const used=leases.get(pool)??0;
  if(used>=limit)return false;
  leases.set(pool,used+1);
  try{
    const client=await pool.connect();
    const lost=new AbortController();
    const abort=()=>lost.abort(new Error('Связь с диспетчером студии потеряна.'));
    client.on('error',abort);
    client.on('end',abort);
    let release=false;
    try{
      const guard=signal?AbortSignal.any([signal,lost.signal]):lost.signal;
      guard.throwIfAborted();
      const result=await processOne(client,workspaceId,backend,guard);
      release=true;
      return result;
    }finally{
      client.off('error',abort);
      client.off('end',abort);
      // При сбое нет гарантии снятия блокировки. Такое соединение не возвращаем на повторное использование.
      client.release(!release||lost.signal.aborted);
    }
  }finally{leases.set(pool,leases.get(pool)!-1);}
}
