/* Turns + jobs + outbox: транзакционные границы хода.
 * TurnOrchestrator — единственный, кто помещает мутирующий job в очередь;
 * переходы состояний и запись outbox выполняются В ОДНОЙ транзакции БД.
 */

import type { Pool, PoolClient } from 'pg';

export interface TurnRecord {
  id: string;
  project_id: string;
  status: string;
  phase: string;
  generation: string | number;
  cancel_requested: boolean;
}

export class TurnRepo {
  constructor(private pool: Pool) {}

  /** Создание хода + сообщение + стартовое событие в ОДНОЙ транзакции. */
  async create(input: {
    workspaceId: string;
    projectId: string;
    text: string;
    images?: unknown;
    clientRequestId: string;
  }): Promise<{ turnId: string; messageId: string }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const msg = await client.query(
        `INSERT INTO messages (project_id, role, text, images, client_request_id)
         VALUES ($1,'user',$2,$3,$4)
         ON CONFLICT (project_id, client_request_id) DO UPDATE SET text = EXCLUDED.text
         RETURNING id`,
        [input.projectId, input.text, JSON.stringify(input.images ?? null), input.clientRequestId]);
      // Один активный turn на проект: возможен 409 (unique index).
      const turn = await client.query(
        `INSERT INTO turns (workspace_id, project_id, message_id, status, phase)
         VALUES ($1,$2,$3,'ACCEPTED','ACCEPTED') RETURNING id`,
        [input.workspaceId, input.projectId, msg.rows[0].id]);
      await client.query(
        `INSERT INTO outbox_events (turn_id, seq, kind, payload)
         VALUES ($1, 1, 'ui', $2)`,
        [turn.rows[0].id, JSON.stringify({ kind: 'step', text: 'запрос принят' })]);
      await client.query('COMMIT');
      return { turnId: turn.rows[0].id, messageId: msg.rows[0].id };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async get(turnId: string): Promise<TurnRecord | null> {
    const r = await this.pool.query('SELECT * FROM turns WHERE id=$1', [turnId]);
    return (r.rows[0] as TurnRecord) ?? null;
  }

  /** Переход состояния + событие outbox в одной транзакции. */
  async transition(turnId: string, status: string, phase: string, uiEvent?: { kind: string; text: string }): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE turns SET status=$2, phase=$3, updated_at=now() WHERE id=$1`,
        [turnId, status, phase]);
      if (uiEvent) {
        const seq = await client.query(
          `SELECT COALESCE(MAX(seq),0)+1 AS next FROM outbox_events WHERE turn_id=$1`, [turnId]);
        await client.query(
          `INSERT INTO outbox_events (turn_id, seq, kind, payload) VALUES ($1,$2,'ui',$3)`,
          [turnId, seq.rows[0].next, JSON.stringify(uiEvent)]);
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async finish(turnId: string, status: string, resultText: string | null, errorCode: string | null): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE turns SET status=$2, phase=$2, result_text=$3, error_code=$4, updated_at=now() WHERE id=$1`,
        [turnId, status, resultText, errorCode]);
      // Ответ бота попадает и в messages: без этого у следующего хода нет
      // истории диалога, и модель переспрашивает одно и то же.
      if (resultText) {
        await client.query(
          `INSERT INTO messages (project_id, role, text)
           SELECT project_id, 'bot', $2 FROM turns WHERE id=$1`,
          [turnId, resultText]);
      }
      const seq = await client.query(
        `SELECT COALESCE(MAX(seq),0)+1 AS next FROM outbox_events WHERE turn_id=$1`, [turnId]);
      // Текст ответа (bot) обязан доехать до чата ДО события done.
      if (resultText) {
        await client.query(
          `INSERT INTO outbox_events (turn_id, seq, kind, payload) VALUES ($1,$2,'ui',$3)`,
          [turnId, seq.rows[0].next, JSON.stringify({ kind: 'bot', text: resultText })]);
        seq.rows[0].next = Number(seq.rows[0].next) + 1;
      }
      await client.query(
        `INSERT INTO outbox_events (turn_id, seq, kind, payload) VALUES ($1,$2,'ui',$3)`,
        [turnId, seq.rows[0].next, JSON.stringify({ kind: 'done', text: '', turnId })]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  /** История диалога проекта для планировщика: последние N сообщений
   *  (user/bot) СТРОГО ДО текущего сообщения, в хронологическом порядке.
   *  Без неё модель не помнит уже данных ответов и переспрашивает их. */
  async recentMessages(projectId: string, beforeMessageId: string, limit: number): Promise<{ role: string; text: string }[]> {
    const r = await this.pool.query(
      `SELECT role, text FROM messages
       WHERE project_id=$1 AND role IN ('user','bot')
         AND created_at < (SELECT created_at FROM messages WHERE id=$2)
       ORDER BY created_at DESC LIMIT $3`,
      [projectId, beforeMessageId, limit]);
    return r.rows.reverse().map((row: { role: string; text: string }) => ({ role: row.role, text: row.text }));
  }

  async requestCancel(turnId: string): Promise<{ stopped: boolean; phase: string }> {    const r = await this.pool.query(
      `UPDATE turns
       SET cancel_requested = true, cancel_generation = generation
       WHERE id=$1 AND status NOT IN ('SUCCEEDED','FAILED','CANCELLED','NEEDS_INPUT','OUTCOME_UNKNOWN')
       RETURNING phase`,
      [turnId]);
    if (!r.rowCount) return { stopped: false, phase: 'кончился' };
    return { stopped: true, phase: r.rows[0].phase };
  }

  async activeTurnForProject(projectId: string): Promise<TurnRecord | null> {
    const r = await this.pool.query(
      `SELECT * FROM turns WHERE project_id=$1
       AND status NOT IN ('SUCCEEDED','FAILED','CANCELLED','NEEDS_INPUT','OUTCOME_UNKNOWN')
       LIMIT 1`, [projectId]);
    return (r.rows[0] as TurnRecord) ?? null;
  }

  async bumpGeneration(turnId: string): Promise<number> {
    const r = await this.pool.query(
      `UPDATE turns SET generation = generation + 1 WHERE id=$1 RETURNING generation`, [turnId]);
    return Number(r.rows[0].generation);
  }
}

export interface JobRecord {
  id: string;
  turn_id: string;
  method: string;
  protocol: number;
  payload: Record<string, unknown>;
  payload_hash: string;
  status: string;
  generation: string | number;
}

export class JobRepo {
  constructor(private pool: Pool) {}

  /** Оркестратор кладёт job + ui-событие атомарно. id записи = jobId из
   *  payload: агент шлёт результат по нему, а (id, payload_hash) — ключ
   *  неизменности выданного задания. */
  async enqueue(input: {
    turnId: string;
    workspaceId: string;
    agentSessionId: string | null;
    method: string;
    protocol: number;
    payload: Record<string, unknown>;
    payloadHash: string;
    expectedSceneHash?: string | null;
    expectedResult?: Record<string, unknown> | null;
  }): Promise<string> {
    const jobId = String(input.payload['jobId'] ?? '');
    if (!/^[0-9a-f-]{36}$/i.test(jobId)) throw new Error('enqueue: payload.jobId обязателен (uuid)');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const j = await client.query(
        `INSERT INTO jobs (id, turn_id, workspace_id, agent_session_id, method, protocol, payload, payload_hash, expected_scene_hash, expected_result, generation)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
                 (SELECT generation FROM turns WHERE id=$2))
         RETURNING id`,
        [jobId, input.turnId, input.workspaceId, input.agentSessionId, input.method, input.protocol,
         JSON.stringify(input.payload), input.payloadHash, input.expectedSceneHash ?? null,
         JSON.stringify(input.expectedResult ?? null)]);
      await client.query(
        `UPDATE turns SET status='APPLY_DISPATCHED', phase='APPLY_DISPATCHED', updated_at=now() WHERE id=$1`,
        [input.turnId]);
      const seq = await client.query(
        `SELECT COALESCE(MAX(seq),0)+1 AS next FROM outbox_events WHERE turn_id=$1`, [input.turnId]);
      await client.query(
        `INSERT INTO outbox_events (turn_id, seq, kind, payload) VALUES ($1,$2,'job',$3)`,
        [input.turnId, seq.rows[0].next, JSON.stringify({ jobId: j.rows[0].id })]);
      await client.query('COMMIT');
      return j.rows[0].id;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async get(jobId: string): Promise<JobRecord | null> {
    const r = await this.pool.query('SELECT * FROM jobs WHERE id=$1', [jobId]);
    return (r.rows[0] as JobRecord) ?? null;
  }

  /** Приём результата: идемпотентен по (jobId, payloadHash, ok). */
  async submitResult(jobId: string, payloadHash: string, result: {
    ok: boolean; duplicate: boolean; outcome?: string; stats?: unknown; error?: string;
  }): Promise<'accepted' | 'stale'> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const job = await client.query(
        `SELECT status, payload_hash FROM jobs WHERE id=$1 FOR UPDATE`, [jobId]);
      if (!job.rowCount) throw new Error('job не найден');
      if (job.rows[0].payload_hash !== payloadHash) {
        await client.query('ROLLBACK');
        return 'stale';
      }
      const already = await client.query('SELECT 1 FROM job_results WHERE job_id=$1', [jobId]);
      if (already.rowCount) {
        await client.query('COMMIT'); // повторный результат безопасен
        return 'accepted';
      }
      await client.query(
        `INSERT INTO job_results (job_id, ok, duplicate, outcome, stats, error)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [jobId, result.ok, result.duplicate, result.outcome ?? null,
         JSON.stringify(result.stats ?? null), result.error ?? null]);
      await client.query(
        `UPDATE jobs SET status=$2, result_at=now() WHERE id=$1`,
        [jobId, result.ok ? 'RESULT_RECEIVED' : 'FAILED']);
      await client.query(
        `UPDATE outbox_events SET ack_state='DELIVERED'
         WHERE kind='job' AND payload->>'jobId'=$1`, [jobId]);
      await client.query('COMMIT');
      return 'accepted';
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }
}

export class OutboxRepo {
  constructor(private pool: Pool) {}

  /** Следующее событие для рабочей станции workspace: ui-поток и job-поручения
   *  по порядку (created_at, seq). Ack — по первичному ключу события. */
  async nextForSession(agentSessionId: string, workstationId: string): Promise<{ id: string; kind: string; payload: Record<string, unknown> } | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Правило «один доставленный job до результата»: пока есть job в
      // DELIVERED без результата, новые события этого хода не выдаются.
      const gate = await client.query(
        `SELECT 1 FROM jobs
         WHERE status = 'DELIVERED'
           AND turn_id IN (SELECT turn_id FROM turns WHERE workspace_id =
             (SELECT workspace_id FROM workstations WHERE id = $1::uuid))
         LIMIT 1`,
        [workstationId]);
      if (gate.rowCount) {
        await client.query('COMMIT');
        return null;
      }
      const r = await client.query(
        `SELECT e.id, e.kind, e.payload
         FROM outbox_events e
         JOIN turns t ON t.id = e.turn_id
         WHERE e.ack_state = 'PENDING'
           AND t.workspace_id = (SELECT workspace_id FROM workstations WHERE id = $1::uuid)
           AND (e.kind = 'ui' OR e.kind = 'job')
         ORDER BY e.created_at, e.turn_id, e.seq
         LIMIT 1
         FOR UPDATE OF e SKIP LOCKED`,
        [workstationId]);
      if (!r.rowCount) {
        await client.query('COMMIT');
        return null;
      }
      const row = r.rows[0];
      await client.query(
        `UPDATE outbox_events SET ack_state='DELIVERED', agent_session_id=$1 WHERE id=$2`,
        [agentSessionId, row.id]);
      if (row.kind === 'job') {
        // Job-событие выдано: сам job переходит в DELIVERED; результат снимет
        // гейт «один доставленный job до результата» через submitResult.
        await client.query(
          `UPDATE jobs SET status='DELIVERED', delivered_at=now()
           WHERE id = $1::uuid AND status = 'QUEUED'`,
          [String(row.payload['jobId'])]);
      }
      await client.query('COMMIT');
      return { id: row.id, kind: row.kind, payload: row.payload };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  /** Переоткрыть job-событие (recovery после зависания доставки). */
  async reopenJobEvent(jobId: string): Promise<void> {
    await this.pool.query(
      `UPDATE outbox_events SET ack_state='PENDING'
       WHERE kind='job' AND payload->>'jobId'=$1`, [jobId]);
  }

  async countPending(turnId: string): Promise<number> {
    const r = await this.pool.query(
      `SELECT COUNT(*)::int AS n FROM outbox_events WHERE turn_id=$1 AND ack_state='PENDING'`, [turnId]);
    return r.rows[0].n;
  }
}
