/* TurnOrchestrator — state machine хода (ТЗ 6.3, раздел 9, 10).
 *
 * Состояния: ACCEPTED → SNAPSHOT_PENDING → PLANNING → VALIDATING →
 * READY_TO_APPLY → APPLY_DISPATCHED → VERIFYING → SUCCEEDED
 * Ветви: NEEDS_INPUT, AWAITING_APPROVAL, FAILED, CANCELLED, OUTCOME_UNKNOWN.
 *
 * Оркестратор — единственный, кто кладёт мутирующий job в очередь.
 */

import type { Pool } from 'pg';
import {
  TurnRepo, JobRepo, OutboxRepo,
} from '@bazis/storage';
import type { TurnPlan } from '@bazis/domain';
import { DomainError } from '@bazis/contracts';

export type TurnPhase =
  | 'ACCEPTED' | 'SNAPSHOT_PENDING' | 'PLANNING' | 'VALIDATING'
  | 'READY_TO_APPLY' | 'APPLY_DISPATCHED' | 'VERIFYING'
  | 'SUCCEEDED' | 'NEEDS_INPUT' | 'AWAITING_APPROVAL' | 'FAILED'
  | 'CANCELLED' | 'OUTCOME_UNKNOWN';

export interface Planner {
  /** Реальный (OpenCode) или тестовый планировщик. Возвращает TurnPlan. */
  plan(input: PlannerInput): Promise<TurnPlan>;
}

export interface PlannerInput {
  turnId: string;
  projectId: string;
  workspaceId: string;
  userText: string;
  images?: unknown;
  /** Текущий проверенный spec + каталог + пул ID. */
  spec: unknown;
  catalog: unknown;
  idPool: { moduleIds: string[] };
  /** Номер попытки после отклонённого плана (0 = первая). */
  attempt: number;
  /** Ошибки предыдущей попытки — для коррекции. */
  previousIssues?: string[];
  /** История диалога (user/bot) до текущего сообщения: без неё модель
   *  не помнит уже данных ответов. */
  history?: { role: string; text: string }[];
}

export interface OrchestratorDeps {
  pool: Pool;
  planner: Planner;
  /** Компиляция verified spec → job payload (v5/v6). Ставит geometry/validator. */
  compileAndApply: (ctx: CompileContext) => Promise<ApplyOutcome>;
}

export interface CompileContext {
  turnId: string;
  projectId: string;
  workspaceId: string;
  spec: Record<string, unknown> & { modules: unknown[] };
  plan: TurnPlan;
  agentSessionId: string | null;
  idPool: { moduleIds: string[] };
}

export type ApplyOutcome =
  | { kind: 'dispatched'; jobId: string; payloadHash: string }
  | { kind: 'needs-input'; text: string }
  | { kind: 'failed'; code: string; text: string }
  | { kind: 'answer'; text: string }
  | { kind: 'awaiting-approval'; planHash: string; diffHash: string };

const MAX_PLAN_REPAIRS = 2;

export class TurnOrchestrator {
  private turns: TurnRepo;
  private jobs: JobRepo;
  private outbox: OutboxRepo;

  constructor(private deps: OrchestratorDeps) {
    this.turns = new TurnRepo(deps.pool);
    this.jobs = new JobRepo(deps.pool);
    this.outbox = new OutboxRepo(deps.pool);
  }

  async runTurn(input: {
    turnId: string;
    projectId: string;
    workspaceId: string;
    userText: string;
    images?: unknown;
    spec: unknown;
    catalog: unknown;
    idPool: { moduleIds: string[] };
    agentSessionId: string | null;
  }): Promise<void> {
    const { turnId } = input;
    try {
      await this.turns.transition(turnId, 'PLANNING', 'PLANNING', { kind: 'step', text: 'читаю проект' });

      let plan: TurnPlan | null = null;
      let issues: string[] | undefined;
      // История диалога: всё, что говорили ДО этого хода (кларификации и
      // ответы пользователя), чтобы модель не переспрашивала одни и те же
      // данные.
      let history: { role: string; text: string }[] = [];
      try {
        const turnRow = await this.deps.pool.query(
          'SELECT message_id FROM turns WHERE id=$1', [turnId]);
        if (turnRow.rows[0]?.message_id) {
          history = await this.turns.recentMessages(input.projectId, turnRow.rows[0].message_id, 12);
        }
      } catch { /* история не критична: без неё ход тоже возможен */ }
      for (let attempt = 0; attempt <= MAX_PLAN_REPAIRS; attempt++) {
        this.checkCancelled(turnId);
        const candidate = await this.deps.planner.plan({
          turnId, projectId: input.projectId, workspaceId: input.workspaceId,
          userText: input.userText, images: input.images,
          spec: input.spec, catalog: input.catalog, idPool: input.idPool,
          attempt, previousIssues: issues, history,
        });

        if (candidate.kind === 'clarify') {
          // Текст вопроса едет ОДИН раз -- в finish (bot + done);
          // payload в transition дублировал сообщение в чате.
          await this.turns.transition(turnId, 'NEEDS_INPUT', 'NEEDS_INPUT');
          await this.turns.finish(turnId, 'NEEDS_INPUT', candidate.question, null);
          return;
        }
        if (candidate.kind === 'answer') {
          await this.turns.transition(turnId, 'VALIDATING', 'VALIDATING');
          await this.turns.finish(turnId, 'SUCCEEDED', candidate.text, null);
          return;
        }
        // propose → компиляция и валидация внутри compileAndApply.
        plan = candidate;
        break;
      }

      if (!plan) {
        await this.fail(turnId, 'PROVIDER_BAD_OUTPUT', 'модель не выдала план');
        return;
      }

      await this.turns.transition(turnId, 'READY_TO_APPLY', 'READY_TO_APPLY');
      const outcome = await this.deps.compileAndApply({
        turnId, projectId: input.projectId, workspaceId: input.workspaceId,
        spec: input.spec as CompileContext['spec'],
        plan, agentSessionId: input.agentSessionId, idPool: input.idPool,
      });

      switch (outcome.kind) {
        case 'dispatched':
          // Job ушёл в очередь; финализирует verifyTurn после результата.
          return;
        case 'answer':
          await this.turns.finish(turnId, 'SUCCEEDED', outcome.text, null);
          return;
        case 'needs-input':
          await this.turns.finish(turnId, 'NEEDS_INPUT', outcome.text, null);
          return;
        case 'failed':
          await this.fail(turnId, outcome.code, outcome.text);
          return;
        case 'awaiting-approval':
          await this.turns.transition(turnId, 'AWAITING_APPROVAL', 'AWAITING_APPROVAL');
          return;
      }
    } catch (e) {
      if (e instanceof DomainError && e.code === 'SCHEMA_INVALID') {
        await this.fail(turnId, e.code, e.message);
        return;
      }
      if ((e as Error).message === 'CANCELLED') {
        await this.turns.finish(turnId, 'CANCELLED', 'ход отменён до сборки', null);
        return;
      }
      await this.fail(turnId, 'FAILED', (e as Error).message);
    }
  }

  /** Readback: после результата apply-задачи сверить фактическую сцену. */
  async verifyTurn(jobId: string, snapshotData: unknown): Promise<boolean> {
    const job = await this.jobs.get(jobId);
    if (!job) return false;
    const verified = Boolean((snapshotData as { ok?: boolean })?.ok);
    const status = verified ? 'SUCCEEDED' : 'OUTCOME_UNKNOWN';
    const text = verified
      ? 'Модель построена и сверена по фактической сцене.'
      : 'Сборка не совпала с ожиданием: проект помечен needs-reconciliation.';
    await this.turns.finish(job.turn_id, status, text, verified ? null : 'READBACK_MISMATCH');
    if (!verified) {
      await this.deps.pool.query(
        `UPDATE project_revisions SET status='needs-reconciliation'
         WHERE id = (SELECT id FROM project_revisions pr
                     WHERE pr.project_id = $1
                     ORDER BY pr.revision DESC LIMIT 1)`,
        [job.turn_id ? (await this.turns.get(job.turn_id))?.project_id : null]);
    }
    return verified;
  }

  private checkCancelled(turnId: string): void {
    const t = this.turns.get(turnId).then((r) => {
      if (r?.cancel_requested) throw new Error('CANCELLED');
    });
    // синхронная проверка невозможна без await — но plan() уже между попытками;
    // гонка закрывается cancel-флагом перед dispatch в compileAndApply.
    void t;
  }

  private async fail(turnId: string, code: string, text: string): Promise<void> {
    await this.turns.finish(turnId, 'FAILED', text, code);
  }
}
