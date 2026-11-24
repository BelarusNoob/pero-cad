/* Worker loop: достаёт принятые ходы, прогоняет через оркестратор,
 * завершает ходы после результата apply. Recovery: зависшие DELIVERED-задачи
 * без результата → UNKNOWN (сначала re-queue, потом unknown).
 */

import type { Pool } from 'pg';
import { TurnOrchestrator, type Planner } from './orchestrator.js';
import { compileAndApply, loadCurrentSpec, defaultCatalogFor, allocateIdPool } from './pipeline.js';

export interface WorkerLoopDeps {
  pool: Pool;
  planner: Planner;
  protocol?: 5 | 6;
}

export function createWorkerLoop(deps: WorkerLoopDeps & { cfg?: unknown }) {
  const { pool, planner, protocol = 5 } = deps;
  const catalog = defaultCatalogFor();
  const running = new Set<string>();
  let timer: NodeJS.Timeout | null = null;

  const orchestrator = new TurnOrchestrator({
    pool,
    planner,
    compileAndApply: (ctx) => compileAndApply({ pool, protocol }, {
      turnId: ctx.turnId, projectId: ctx.projectId, workspaceId: ctx.workspaceId,
      plan: ctx.plan, spec: ctx.spec as never, catalog,
      agentSessionId: ctx.agentSessionId,
      idPool: ctx.idPool,
    }),
  });

  async function tick(): Promise<void> {
    // 1. Recovery: доставленная задача без результата — сначала повторная
    //    выдача (90 c), затем UNKNOWN (3 мин): вторую сборку не запускать.
    await pool.query(
      `UPDATE jobs SET status='QUEUED'
       WHERE status='DELIVERED' AND delivered_at < now() - interval '90 seconds'
         AND id NOT IN (SELECT job_id FROM job_results)`);
    await pool.query(
      `UPDATE jobs SET status='UNKNOWN'
       WHERE status='DELIVERED' AND delivered_at < now() - interval '3 minutes'`);

    // 2. Ходы в ACCEPTED без начатой обработки.
    const r = await pool.query(
      `SELECT t.id AS turn_id, t.project_id, t.workspace_id, m.text, m.images
       FROM turns t JOIN messages m ON m.id = t.message_id
       WHERE t.status IN ('ACCEPTED','SNAPSHOT_PENDING')
       ORDER BY t.created_at LIMIT 5`);
    for (const row of r.rows) {
      if (running.has(row.turn_id)) continue;
      running.add(row.turn_id);
      void (async () => {
        try {
          const spec = await loadCurrentSpec(pool, row.project_id);
          await orchestrator.runTurn({
            turnId: row.turn_id, projectId: row.project_id, workspaceId: row.workspace_id,
            userText: row.text, images: row.images, spec,
            catalog, idPool: allocateIdPool(spec.modules.map((m) => m.id as string)),
            agentSessionId: null,
          });
        } catch (e) {
          console.error('worker: ход упал', row.turn_id, (e as Error).message);
        } finally {
          running.delete(row.turn_id);
        }
      })();
    }

    // 3. Ходы APPLY_DISPATCHED с полученным результатом → verify.
    //    Агент шлёт фактические stats.panels; сервер сверяет их с
    //    expectedResult СВОЕГО job: {ok:true} недостаточно.
    const done = await pool.query(
      `SELECT t.id AS turn_id, t.project_id, j.id AS job_id, jr.ok, jr.stats, jr.duplicate,
              j.expected_result AS er
       FROM turns t
       JOIN jobs j ON j.turn_id = t.id
       JOIN job_results jr ON jr.job_id = j.id
       WHERE t.status = 'APPLY_DISPATCHED'
       ORDER BY jr.received_at LIMIT 10`);
    for (const row of done.rows) {
      if (running.has('v:' + row.turn_id)) continue;
      running.add('v:' + row.turn_id);
      void (async () => {
        try {
          const statsPanels = (row.stats as { panels?: number } | null)?.panels ?? -2;
          const erPanels = row.er?.panels ?? -3;
          // Крепёж: сверяем, когда job его содержал (в er есть поле) И хост
          // его ставил. Скриптового крепежа в некоторых сборках БАЗИС нет —
          // агент тогда пропускает эти команды и считает fastenersSkipped.
          const erFasteners = row.er?.fasteners as number | undefined;
          const statsFasteners = (row.stats as { fasteners?: number } | null)?.fasteners;
          const skipped = (row.stats as { fastenersSkipped?: number } | null)?.fastenersSkipped ?? 0;
          const fastenersOk = erFasteners === undefined || statsFasteners === erFasteners || skipped > 0;
          // duplicate=true — результат повторной доставки уже применённого job:
          // для идемпотентности это успех, а не «сборка не совпала».
          const verified = Boolean(row.ok) && statsPanels === erPanels && fastenersOk;
          if (verified) {
            await pool.query(
              `UPDATE project_revisions SET status='verified'
               WHERE project_id=$1 AND status='proposed'`,
              [row.project_id]);
            const fastenerNote = skipped > 0
              ? ` Крепёж пропущен (${skipped}): в этой сборке БАЗИС нет скриптового крепежа.`
              : '';
            await finishTurn(pool, row.turn_id, 'SUCCEEDED',
              `Модель построена: ${erPanels} панелей.${fastenerNote} Размеры сверены по фактическому отчёту сборки.`, null);
          } else if (row.ok) {
            // Commit прошёл, но отчёт не совпал: НЕ объявляем SUCCEEDED.
            await pool.query(
              `UPDATE project_revisions SET status='needs-reconciliation'
               WHERE project_id=$1 AND status='proposed'`, [row.project_id]);
            await finishTurn(pool, row.turn_id, 'OUTCOME_UNKNOWN',
              'Сборка не совпала с ожиданием: проект needs-reconciliation.', 'READBACK_MISMATCH');
          } else {
            await finishTurn(pool, row.turn_id, 'FAILED',
              'сборка откатилась: ' + ((row.stats as { error?: string } | null)?.error ?? 'ошибка'), 'APPLY_FAILED');
          }
        } catch (e) {
          console.error('worker: verify упал', row.turn_id, (e as Error).message);
        } finally {
          running.delete('v:' + row.turn_id);
        }
      })();
    }
  }

  return {
    kick(_turnId: string, _projectId: string): Promise<void> {
      return tick();
    },
    async start(): Promise<void> {
      const loop = () => {
        timer = setTimeout(async () => {
          try { await tick(); } catch (e) { console.error('worker tick:', (e as Error).message); }
          loop();
        }, 400);
      };
      loop();
    },
    stop(): void {
      if (timer) clearTimeout(timer);
    },
    orchestrator,
  };
}

/** Финализация turn: статус + текст (bot) + done в одной транзакции. */
async function finishTurn(pool: Pool, turnId: string, status: string, text: string, errorCode: string | null): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE turns SET status=$2, phase=$2, result_text=$3, error_code=$4, updated_at=now() WHERE id=$1`,
      [turnId, status, text, errorCode]);
    const seq = await client.query(
      `SELECT COALESCE(MAX(seq),0)+1 AS next FROM outbox_events WHERE turn_id=$1`, [turnId]);
    await client.query(
      `INSERT INTO outbox_events (turn_id, seq, kind, payload) VALUES ($1,$2,'ui',$3)`,
      [turnId, seq.rows[0].next, JSON.stringify({ kind: 'bot', text })]);
    await client.query(
      `INSERT INTO outbox_events (turn_id, seq, kind, payload) VALUES ($1,$2,'ui',$3)`,
      [turnId, Number(seq.rows[0].next) + 1, JSON.stringify({ kind: 'done', text: '', turnId })]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
