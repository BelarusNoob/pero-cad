import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { isDeepStrictEqual } from 'node:util';
import { price, validateTariff, validateUsage } from './pricing.js';
import type { Attempt, Expense, Outcome } from './types.js';

const read = `SELECT a.id, a.workspace_id AS "workspaceId", a.job_id AS "jobId",
  j.user_id AS "userId", j.item_id AS "itemId", j.revision_id AS "revisionId",
  a.operation, a.actor_role AS role, a.provider, a.profile_version AS "profileVersion", a.model, a.tariff,
  a.status, a.actual_model AS "actualModel", a.token_usage AS usage, a.amount::text AS amount,
  a.started_at AS "startedAt", a.ended_at AS "endedAt"
  FROM studio_usage_attempts a JOIN studio_usage_jobs j USING (workspace_id,job_id)`;

function record(row: QueryResultRow): Expense {
  return {...row,startedAt:row.startedAt.toISOString(),endedAt:row.endedAt?.toISOString()??null,
    currency:row.tariff?.currency??null} as Expense;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 255 && value.trim() !== ''
    && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value);
}

function checkIds(...values: string[]) {
  if (!values.every(validId)) throw new Error('В журнале нужен корректный идентификатор.');
}

async function transaction<T>(pool: Pool, action: (client: PoolClient)=>Promise<T>) {
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    const result=await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {client.release();}
}

export class UsageLedger {
  constructor(private readonly pool:Pool) {}

  // До коммита этой записи внешний запрос отправлять нельзя.
  async begin(input: Attempt): Promise<boolean> {
    const a=structuredClone(input);
    checkIds(a.id,a.workspaceId,a.jobId,a.userId,a.provider,a.model,a.profileVersion);
    if(a.itemId!==null) checkIds(a.itemId);
    if(a.revisionId!==null) checkIds(a.revisionId);
    if(a.tariff!==null) validateTariff(a.tariff);
    if(!a.itemId && (a.revisionId || !['probe','index'].includes(a.operation)))
      throw new Error('Не указано изделие для расчёта.');
    return transaction(this.pool,async db=>{
      await db.query(`INSERT INTO studio_usage_jobs (workspace_id,job_id,user_id,item_id,revision_id)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,[a.workspaceId,a.jobId,a.userId,a.itemId,a.revisionId]);
      const {rows:[owner]}=await db.query(`SELECT user_id,item_id,revision_id FROM studio_usage_jobs
        WHERE workspace_id=$1 AND job_id=$2 FOR UPDATE`,[a.workspaceId,a.jobId]);
      if(owner.user_id!==a.userId || owner.item_id!==a.itemId || (a.revisionId!==null && owner.revision_id!==a.revisionId))
        throw new Error('Не совпадает принадлежность задания.');
      const params=[a.workspaceId,a.id,a.jobId,a.operation,a.role,a.provider,a.profileVersion,a.model,a.tariff];
      const result=await db.query(`INSERT INTO studio_usage_attempts
        (workspace_id,id,job_id,operation,actor_role,provider,profile_version,model,tariff)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,params);
      if(result.rowCount) return true;
      // Сравниваем тариф в том же виде, в котором он попадает в JSONB без полей undefined.
      const same=await db.query(`SELECT 1 FROM studio_usage_attempts
        WHERE workspace_id=$1 AND id=$2 AND job_id=$3 AND operation=$4 AND actor_role=$5
          AND provider=$6 AND profile_version=$7 AND model=$8 AND tariff IS NOT DISTINCT FROM $9::jsonb`,params);
      if(!same.rowCount) throw new Error('Этот идентификатор уже использован для другой попытки.');
      return false;
    });
  }

  async finish(workspaceId:string,id:string,value:Outcome):Promise<Expense> {
    checkIds(workspaceId,id);
    const outcome=structuredClone(value);
    if(outcome.usage!==null)validateUsage(outcome.usage);
    if(outcome.actualModel!==null && !validId(outcome.actualModel)) {
      outcome.actualModel=null;
      outcome.status='invalid';
    }
    return transaction(this.pool,async db=>{
      const lookup=read+' WHERE a.workspace_id=$1 AND a.id=$2';
      const params=[workspaceId,id];
      const {rows:[found]}=await db.query(lookup+' FOR UPDATE OF a',params);
      if(!found) throw new Error('Попытка не зарегистрирована.');
      const entry=record(found);
      if(entry.status!=='started') {
        if(entry.status===outcome.status && entry.actualModel===outcome.actualModel &&
           isDeepStrictEqual(entry.usage,outcome.usage)) return entry;
        throw new Error('У попытки уже есть другой результат.');
      }
      const amount=outcome.actualModel===entry.model ? price(entry.tariff,outcome.usage):null;
      await db.query(`UPDATE studio_usage_attempts SET ended_at=clock_timestamp(),status=$3,
        actual_model=$4,token_usage=$5,amount=$6 WHERE workspace_id=$1 AND id=$2`,
        [...params,outcome.status,outcome.actualModel,outcome.usage,amount]);
      return record((await db.query(lookup,params)).rows[0]);
    });
  }

  // Работник исчез после начала обращения. Назначать ему нулевой расход или отправлять снова нельзя.
  async closeInterrupted(workspaceId:string,itemId:string,jobs:readonly string[]){
    checkIds(workspaceId,itemId);
    jobs.forEach(id=>checkIds(id));
    await this.pool.query(`UPDATE studio_usage_attempts a
      SET ended_at=clock_timestamp(),status='unknown'
      FROM studio_usage_jobs j
      WHERE j.workspace_id=$1 AND j.item_id=$2 AND j.job_id=ANY($3::text[])
        AND a.workspace_id=j.workspace_id AND a.job_id=j.job_id AND a.status='started'`,
      [workspaceId,itemId,jobs]);
  }

  // При сохранении изделия передавайте тот же клиент PostgreSQL, что записывает редакцию.
  async linkRevision(workspaceId:string,jobId:string,itemId:string,revisionId:string,
    client:PoolClient | Pool=this.pool):Promise<void> {
    checkIds(workspaceId,jobId,itemId,revisionId);
    const result=await client.query(`UPDATE studio_usage_jobs SET revision_id=$4
      WHERE workspace_id=$1 AND job_id=$2 AND item_id=$3 AND (revision_id IS NULL OR revision_id=$4)`,
      [workspaceId,jobId,itemId,revisionId]);
    if(result.rowCount!==1)throw new Error('Редакция не относится к заданию или уже назначена.');
  }

  async list(workspaceId:string, filter:{itemId?:string; userId?:string; from?:Date; until?:Date}={}):Promise<Expense[]> {
    checkIds(workspaceId);
    const result=await this.pool.query(read+` WHERE a.workspace_id=$1
      AND ($2::text IS NULL OR j.item_id=$2) AND ($3::text IS NULL OR j.user_id=$3)
      AND ($4::timestamptz IS NULL OR a.started_at >= $4) AND ($5::timestamptz IS NULL OR a.started_at < $5)
      ORDER BY a.started_at,a.id`,
      [workspaceId,filter.itemId,filter.userId,filter.from,filter.until]);
    return result.rows.map(record);
  }
}

// При потере ответа отправлять то же задание автоматически нельзя. Ошибку
// протокола с известным расходом вызывающий код возвращает как status: invalid.
export async function measuredCall<T>(
  ledger: UsageLedger,
  attempt: Attempt,
  perform: () => Promise<{value:T;outcome:Outcome}>,
  signal?:AbortSignal,
):Promise<{value:T;expense:Expense}> {
  const request = structuredClone(attempt);
  signal?.throwIfAborted();
  if (!await ledger.begin(request)) throw new Error('Вызов уже зарегистрирован. Повторная отправка пропущена.');
  let response: {value:T;outcome:Outcome};
  try {
    signal?.throwIfAborted();
    response=await perform();
  } catch (error) {
    try {
      await ledger.finish(request.workspaceId,request.id,{
        usage:null,actualModel:null,status:signal?.aborted?'cancelled':'unknown',
      });
    } catch (storage) {
      throw new AggregateError([error,storage],'Не удалось подтвердить исход отправки.',{cause:error});
    }
    throw error;
  }
  const expense=await ledger.finish(request.workspaceId,request.id,response.outcome);
  return {value:response.value,expense};
}
