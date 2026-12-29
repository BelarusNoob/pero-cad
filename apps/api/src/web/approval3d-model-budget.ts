import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { ApprovalProfileId, OpenAiDailyLimit } from './approval3d-model-profiles.js';
import { WebError } from './types.js';

type Turn = { owner: string; key: string; revisionId: string };
export type Receipt = { actual: ApprovalProfileId; inputTokens: number; outputTokens: number };

export function repeatedCall() {
  return new WebError(409, 'Срок задания истёк или запрос уже отправлялся. Проверьте историю и при необходимости создайте новое задание.');
}

function unavailable() {
  return new WebError(503, 'Не удалось проверить журнал отправок. Проверьте историю задания перед новой попыткой.');
}

export function approvalTurnHash(owner: string, key: string) {
  return createHash('sha256').update(JSON.stringify([owner, key])).digest('hex');
}

export function approvalBudget(pool: Pool, { owner, key, revisionId }: Turn) {
  const hash = approvalTurnHash(owner, key);
  const run = randomUUID();

  // Не начинаем даже проверку подписки или прежний вызов, если другая отправка уже была.
  async function checkUnused() {
    try {
      const result = await pool.query('SELECT 1 FROM cad_approval3d_provider_attempts WHERE turn_hash=$1 LIMIT 1', [hash]);
      if (result.rowCount) throw repeatedCall();
    } catch (error) {
      throw error instanceof WebError ? error : unavailable();
    }
  }

  async function reserve(id: ApprovalProfileId, attempt: number, dailyLimit?: OpenAiDailyLimit) {
    const client = await pool.connect().catch(() => { throw unavailable(); });
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      // Блокировка общая для всех экземпляров сервера. После ожидания получаем
      // свежий снимок для подсчёта и отпускаем блокировку до вызова поставщика.
      await client.query('LOCK TABLE cad_approval3d_provider_attempts IN SHARE ROW EXCLUSIVE MODE');
      const current = await client.query(`
        SELECT 1 FROM cad_approval3d_turns
        WHERE owner_key=$1 AND request_key=$2 AND revision_id=$3 AND project_id IS NULL
          AND started_at > clock_timestamp() - interval '6 minutes'
        FOR UPDATE
      `, [owner, key, revisionId]);
      if (!current.rowCount) throw repeatedCall();

      const { rows: [last] } = await client.query(`
        SELECT attempt, run_id, profile_id, state FROM cad_approval3d_provider_attempts
        WHERE turn_hash=$1 ORDER BY attempt DESC LIMIT 1
      `, [hash]);
      if (last ? last.run_id !== run || last.attempt !== attempt - 1 || last.profile_id !== id ||
          !['answered', 'invalid'].includes(last.state) : attempt !== 1) throw repeatedCall();

      // Пропускать проверку числа отправок OpenAI разрешает только явный выбор администратора.
      const reserved = await client.query(`
        INSERT INTO cad_approval3d_provider_attempts (turn_hash, attempt, run_id, profile_id)
        SELECT $1, $2, $3, $4 WHERE NOT starts_with($4, 'openai:') OR $6::boolean OR (
          SELECT count(*) FROM cad_approval3d_provider_attempts
          WHERE starts_with(profile_id, 'openai:')
            AND reserved_at >= date_trunc('day', statement_timestamp(), 'UTC')
            AND reserved_at < date_trunc('day', statement_timestamp(), 'UTC') + interval '24 hours'
        ) < $5::integer
      `, [hash, attempt, run, id, typeof dailyLimit === 'number' ? dailyLimit : null, dailyLimit === 'unlimited']);
      if (reserved.rowCount !== 1) throw new WebError(429, 'Суточный предел отправок в OpenAI исчерпан. Повторите после полуночи по UTC.');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error instanceof WebError ? error : unavailable();
    } finally {
      client.release();
    }
  }

  async function confirmation(attempt: number) {
    const started = performance.now();
    const { rows: [permit] } = await pool.query<{ observed: Date; day: Date; expires: Date }>(`
      SELECT clock_timestamp() AS observed, date_trunc('day', a.reserved_at, 'UTC') AS day,
             t.started_at + interval '6 minutes' AS expires
      FROM cad_approval3d_provider_attempts a CROSS JOIN cad_approval3d_turns t
      WHERE a.turn_hash=$1 AND a.run_id=$2 AND a.attempt=$3 AND a.state='reserved'
        AND t.owner_key=$4 AND t.request_key=$5 AND t.revision_id=$6 AND t.project_id IS NULL
    `, [hash, run, attempt, owner, key, revisionId]).catch(() => { throw unavailable(); });
    if (!permit) throw repeatedCall();
    const midnight = permit.day.getTime();
    const expires = Math.min(midnight + 86_400_000, permit.expires.getTime());
    const observed = permit.observed.getTime();
    // Учитываем время ожидания ответа БД целиком и округление до миллисекунд.
    // Проверку вызываем синхронно перед отправкой, даже если часы сервера отстали.
    return () => {
      const now = Date.now();
      const upperBound = observed + (performance.now() - started) + 1;
      if (!(midnight <= now && now < expires && midnight <= observed && upperBound < expires)) throw repeatedCall();
    };
  }

  async function finish(attempt: number, state: 'answered' | 'invalid' | 'failed', receipt?: Receipt) {
    const result = await pool.query(`
      UPDATE cad_approval3d_provider_attempts SET state=$4, actual=$5, input_tokens=$6, output_tokens=$7
      WHERE turn_hash=$1 AND run_id=$2 AND attempt=$3 AND state='reserved'
    `, [hash, run, attempt, state, receipt?.actual, receipt?.inputTokens, receipt?.outputTokens])
      .catch(() => { throw unavailable(); });
    if (result.rowCount !== 1) throw unavailable();
  }

  return { checkUnused, reserve, confirmation, finish };
}
