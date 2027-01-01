/* HTTP-контракт API BAZIS AI.
 *
 * Две границы:
 *  1) v5 COMPATIBILITY (ТЗ 11) — в КОРНЕ origin, потому что старый агент
 *     ходит по адресу хоста без base path: POST /api/session, /api/turn,
 *     /api/turn/stop, GET /poll, POST /result.
 *  2) v6 PRODUCTION (ТЗ 15.2) — /api/v1/agent/* и /api/v1/turns*.
 */

import Fastify, { type FastifyInstance } from 'fastify';
import pg from 'pg';
import {
  IdentityRepo, SessionRepo, TurnRepo, JobRepo, OutboxRepo,
  type AuthContext,
} from '@bazis/storage';
import type { AppConfig } from './config.js';
import type { WebOptions } from './web/config.js';
import { registerWebRoutes } from './web/routes.js';
import { registerWebStatic } from './web/static.js';

export interface ApiDeps {
  cfg: AppConfig;
  pool: pg.Pool;
  web?: WebOptions;
  /** Хук запуска обработки хода (worker в том же процессе для dev/тестов). */
  onTurnAccepted?: (turnId: string, projectId: string, workspaceId: string) => Promise<void> | void;
  /** Фейковый/настоящий БАЗИС-поллинг для интеграционных тестов не нужен тут:
   *  агент сам ходит по /poll. */
}

const LONG_POLL_HOLD_MS = 25_000;
const LONG_POLL_CHECK_MS = 250;

function bearer(req: { headers: Record<string, string | string[] | undefined> }): string | null {
  const h = req.headers['authorization'];
  if (!h || typeof h !== 'string') return null;
  const m = h.match(/^Bearer (.+)$/);
  return m ? m[1] : null;
}

export async function buildApp(deps: ApiDeps): Promise<FastifyInstance> {
  const app = Fastify({ bodyLimit: 16 * 1024 * 1024, logger: false, trustProxy: deps.web?.trustedProxyIp ?? false });
  const identity = new IdentityRepo(deps.pool);
  const sessions = new SessionRepo(deps.pool);
  const turns = new TurnRepo(deps.pool);
  const jobs = new JobRepo(deps.pool);
  const outbox = new OutboxRepo(deps.pool);

  // ---- Аутентификация: bearer токен рабочего места -----------------------
  app.decorateRequest('auth', null as AuthContext | null);

  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0];
    const isHealth = path === '/healthz' || path === '/health';
    const isAdmin = path.startsWith('/admin');
    if (isHealth) return;
    if (isAdmin) return; // admin endpoints имеют собственную auth (ниже)
    if (req.routeOptions.config.webEndpoint) return;
    const token = bearer(req as never);
    if (!token) return reply.code(401).send({ error: 'нет токена рабочего места' });
    const auth = await identity.authByToken(token);
    if (!auth) return reply.code(401).send({ error: 'токен не признан' });
    (req as unknown as { auth: AuthContext }).auth = auth;
  });

  app.get('/healthz', async () => ({ ok: true, service: 'bazis-ai-api' }));

  // ---- v5 compatibility (в корне origin) ---------------------------------

  app.post('/api/session', async (req, reply) => {
    const auth = (req as unknown as { auth: AuthContext }).auth;
    // v5 не передаёт instance id — сессия одна на workstation (правило ТЗ 11).
    const s = await sessions.ensure(auth.workstationId, 'v5-default');
    return reply.code(200).send({ sessionId: s.sessionId });
  });

  app.post('/api/session/end', async (req, reply) => {
    const auth = (req as unknown as { auth: AuthContext }).auth;
    const active = await sessions.activeForWorkstation(auth.workstationId);
    if (active) await sessions.end(active.id);
    return reply.code(200).send({ ended: true });
  });

  app.post('/api/turn', async (req, reply) => {
    const auth = (req as unknown as { auth: AuthContext }).auth;
    const body = req.body as { text?: unknown; images?: unknown; allowForce?: unknown };
    if (!body || typeof body.text !== 'string' || !body.text.trim()) {
      return reply.code(400).send({ error: 'текст просьбы обязателен' });
    }
    // Один активный turn на проект (по s.lane): v5 не знает проекта —
    // используем дефолтный проект workspace.
    const project = await ensureDefaultProject(deps.pool, auth.workspaceId);
    const active = await turns.activeTurnForProject(project.id);
    if (active) return reply.code(409).send({ error: 'ход уже идёт' });
    const created = await turns.create({
      workspaceId: auth.workspaceId,
      projectId: project.id,
      text: body.text,
      images: body.images ?? null,
      clientRequestId: `v5-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    });
    if (deps.onTurnAccepted) await deps.onTurnAccepted(created.turnId, project.id, auth.workspaceId);
    return reply.code(202).send({ turnId: created.turnId, status: 'ACCEPTED' });
  });

  app.post('/api/turn/stop', async (req, reply) => {
    const auth = (req as unknown as { auth: AuthContext }).auth;
    const project = await ensureDefaultProject(deps.pool, auth.workspaceId);
    const active = await turns.activeTurnForProject(project.id);
    if (!active) return reply.code(200).send({ stopped: false });
    const r = await turns.requestCancel(active.id);
    return reply.code(200).send({ stopped: r.stopped, phase: r.phase });
  });

  // Long poll: держим до 25 c (hold=0 — отдать 204 сразу: движок скриптов
  // БАЗИС 2018 перестаёт качать сообщения отрисовки, пока розетка открыта),
  // отдаём ОДИН job в КОРНЕ ответа (не {data:...}).
  app.get('/poll', async (req, reply) => {
    const auth = (req as unknown as { auth: AuthContext }).auth;
    const session = await sessions.activeForWorkstation(auth.workstationId);
    if (!session) return reply.code(204).send();
    // Каждое касание опроса продлевает сессию: без этого она «протухает»
    // через 10 минут (last_seen), и все последующие /poll отвечают 204,
    // а ходы становятся невидимыми для агента.
    await deps.pool.query('UPDATE agent_sessions SET last_seen=now() WHERE id=$1', [session.id]);
    const holdQ = Number((req.query as { hold?: string }).hold);
    const holdMs = Number.isFinite(holdQ)
      ? Math.max(0, Math.min(LONG_POLL_HOLD_MS, holdQ))
      : LONG_POLL_HOLD_MS;
    const started = Date.now();
    for (;;) {
      const next = await outbox.nextForSession(session.id, auth.workstationId);
      if (next) {
        if (next.kind === 'job') {
          const jobId = String(next.payload['jobId']);
          const job = await jobs.get(jobId);
          if (job) {
            return reply.code(200).send(job.payload);
          }
          // job-событие без записи (мусор): ack уже поставлен, продолжаем.
        } else {
          return reply.code(200).send({
            v: 5, jobId: `ui-${next.id}`, method: 'ui',
            kind: (next.payload['kind'] as string) ?? 'log',
            text: next.payload['text'] ?? '',
          });
        }
      }
      if (Date.now() - started >= holdMs) return reply.code(204).send();
      await sleep(LONG_POLL_CHECK_MS);
    }
  });

  app.post('/result', async (req, reply) => {
    const body = req.body as { jobId?: string; ok?: boolean; duplicate?: boolean; stats?: unknown; error?: string; data?: unknown };
    if (!body || !body.jobId) return reply.code(400).send({ error: 'jobId обязателен' });
    const job = await jobs.get(body.jobId);
    if (!job) return reply.code(404).send({ error: 'job неизвестен' });
    const verdict = await jobs.submitResult(job.id, job.payload_hash, {
      ok: Boolean(body.ok), duplicate: Boolean(body.duplicate),
      outcome: body.ok ? 'COMMITTED' : 'REVERTED',
      stats: body.stats, error: body.error,
    });
    // Уведомляем оркестратор (worker подписывается на результаты через БД).
    return reply.code(200).send({ accepted: verdict === 'accepted' });
  });

  // ---- v6 agent boundary ---------------------------------------------------

  app.post('/api/v1/agent/hello', async (req, reply) => {
    const auth = (req as unknown as { auth: AuthContext }).auth;
    const body = (req.body ?? {}) as { agentInstanceId?: string; capabilities?: Record<string, unknown> };
    if (!body.agentInstanceId) return reply.code(400).send({ error: 'agentInstanceId обязателен' });
    const s = await sessions.ensure(auth.workstationId, body.agentInstanceId);
    await deps.pool.query(
      'UPDATE agent_sessions SET capabilities=$2 WHERE id=$1',
      [s.sessionId, JSON.stringify(body.capabilities ?? {})]);
    return reply.code(200).send({
      sessionId: s.sessionId,
      serverProtocol: 6,
      poll: '/poll',
      result: '/result',
    });
  });

  app.post('/api/v1/agent/session', async (req, reply) => {
    const auth = (req as unknown as { auth: AuthContext }).auth;
    const body = (req.body ?? {}) as { agentInstanceId?: string; documentId?: string };
    if (!body.agentInstanceId) return reply.code(400).send({ error: 'agentInstanceId обязателен' });
    const s = await sessions.ensure(auth.workstationId, body.agentInstanceId);
    if (body.documentId) {
      await deps.pool.query(
        'UPDATE agent_sessions SET document_binding=$2 WHERE id=$1',
        [s.sessionId, body.documentId]);
    }
    return reply.code(200).send({ sessionId: s.sessionId });
  });

  app.get('/api/v1/agent/poll', async (req, reply) => {
    const auth = (req as unknown as { auth: AuthContext }).auth;
    const session = await sessions.activeForWorkstation(auth.workstationId);
    if (!session) return reply.code(204).send();
    // Продление сессии при опросе (см. /poll).
    await deps.pool.query('UPDATE agent_sessions SET last_seen=now() WHERE id=$1', [session.id]);
    const started = Date.now();
    for (;;) {
      const next = await outbox.nextForSession(session.id, auth.workstationId);
      if (next) {
        if (next.kind === 'job') {
          const jobId = String(next.payload['jobId']);
          const job = await jobs.get(jobId);
          if (job) return reply.code(200).send(job.payload);
        } else {
          return reply.code(200).send({ v: 6, method: 'ui', ...next.payload });
        }
      }
      if (Date.now() - started >= LONG_POLL_HOLD_MS) return reply.code(204).send();
      await sleep(LONG_POLL_CHECK_MS);
    }
  });

  app.post('/api/v1/agent/result', async (req, reply) => {
    const body = req.body as { jobId?: string; ok?: boolean; duplicate?: boolean; payloadHash?: string; outcome?: string; stats?: unknown; error?: string };
    if (!body?.jobId || !body.payloadHash) return reply.code(400).send({ error: 'jobId и payloadHash обязательны' });
    const job = await jobs.get(body.jobId);
    if (!job) return reply.code(404).send({ error: 'job неизвестен' });
    if (job.payload_hash !== body.payloadHash) {
      return reply.code(409).send({ error: 'payloadHash не совпадает: job изменился' });
    }
    const verdict = await jobs.submitResult(job.id, job.payload_hash, {
      ok: Boolean(body.ok), duplicate: Boolean(body.duplicate),
      outcome: body.outcome, stats: body.stats, error: body.error,
    });
    return reply.code(200).send({ accepted: verdict === 'accepted' });
  });

  // ---- v6 turns ------------------------------------------------------------

  app.post('/api/v1/turns', async (req, reply) => {
    const auth = (req as unknown as { auth: AuthContext }).auth;
    const body = req.body as { text?: string; images?: unknown; allowForce?: boolean; projectId?: string };
    if (!body?.text?.trim()) return reply.code(400).send({ error: 'текст обязателен' });
    const project = body.projectId
      ? await getProject(deps.pool, body.projectId, auth.workspaceId)
      : await ensureDefaultProject(deps.pool, auth.workspaceId);
    if (!project) return reply.code(404).send({ error: 'проект не найден' });
    const active = await turns.activeTurnForProject(project.id);
    if (active) return reply.code(409).send({ error: 'ход уже идёт', turnId: active.id });
    const created = await turns.create({
      workspaceId: auth.workspaceId,
      projectId: project.id,
      text: body.text,
      images: body.images ?? null,
      clientRequestId: `v6-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    });
    if (deps.onTurnAccepted) await deps.onTurnAccepted(created.turnId, project.id, auth.workspaceId);
    return reply.code(202).send({ turnId: created.turnId, status: 'ACCEPTED' });
  });

  app.post('/api/v1/turns/:id/cancel', async (req, reply) => {
    const turn = await turns.get((req.params as { id: string }).id);
    if (!turn) return reply.code(404).send({ error: 'ход не найден' });
    const r = await turns.requestCancel(turn.id);
    return reply.code(200).send({ stopped: r.stopped, phase: r.phase });
  });

  app.post('/api/v1/turns/:id/approval', async (req, reply) => {
    const body = req.body as { approve: boolean; diffHash?: string };
    const turnId = (req.params as { id: string }).id;
    const r = await deps.pool.query(
      `UPDATE approvals SET decided_at=now(), decision=$2
       WHERE turn_id=$1 AND ($3::text IS NULL OR diff_hash=$3)
       RETURNING id`, [turnId, body.approve ? 'approved' : 'rejected', body.diffHash ?? null]);
    return reply.code(200).send({ updated: r.rowCount ?? 0 });
  });

  // ---- Admin: отдельная аутентификация (bearer админ-ключа окружения) -----
  // Production: за TLS-прокси; admin-ключ из ADMIN_TOKEN (не токен БАЗИС).
  const adminGuard = async (req: { headers: Record<string, string | string[] | undefined> }, reply: { code: (n: number) => { send: (b: unknown) => void } }) => {
    const adminToken = process.env.ADMIN_TOKEN;
    // Без заданного ключа админка ЗАКРЫТА (deny по умолчанию).
    if (!adminToken || bearer(req as never) !== adminToken) {
      return reply.code(401).send({ error: 'админ-доступ запрещён' });
    }
    return null;
  };

  app.get('/admin/health', async (req, reply) => {
    if (await adminGuard(req as never, reply as never)) return;
    return reply.code(200).send({
      ok: true,
      service: 'bazis-ai-api',
      protocol: { v5: true, v6: true },
      time: new Date().toISOString(),
    });
  });

  app.post('/admin/workstations', async (req, reply) => {
    if (await adminGuard(req as never, reply as never)) return;
    const body = req.body as { workspaceId?: string; name?: string };
    if (!body?.workspaceId || !body.name) return reply.code(400).send({ error: 'workspaceId и name обязательны' });
    const st = await identity.createWorkstation(body.workspaceId, body.name);
    // Токен показывается ОДИН раз; на сервере остаётся только digest.
    return reply.code(200).send({
      workstationId: st.workstationId,
      token: st.token,
      note: 'токен показывается один раз и больше не восстанавливается',
    });
  });

  app.post('/admin/workstations/:id/rotate', async (req, reply) => {
    if (await adminGuard(req as never, reply as never)) return;
    const id = (req.params as { id: string }).id;
    const token = await identity.rotateToken(id);
    return reply.code(200).send({ token, note: 'старый токен отозван' });
  });

  app.get('/admin/workspaces', async (req, reply) => {
    if (await adminGuard(req as never, reply as never)) return;
    const r = await deps.pool.query('SELECT id, name FROM workspaces ORDER BY created_at');
    return reply.code(200).send(r.rows);
  });

  app.get('/admin/turns', async (req, reply) => {
    if (await adminGuard(req as never, reply as never)) return;
    const r = await deps.pool.query(
      `SELECT t.id, t.status, t.phase, t.error_code, t.result_text, t.created_at,
              p.name AS project, m.text AS request
       FROM turns t
       LEFT JOIN projects p ON p.id = t.project_id
       LEFT JOIN messages m ON m.id = t.message_id
       ORDER BY t.created_at DESC LIMIT 100`);
    return reply.code(200).send(r.rows);
  });

  app.get('/admin/diagnostics', async (req, reply) => {
    if (await adminGuard(req as never, reply as never)) return;
    const counts = await deps.pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM workstations) AS workstations,
        (SELECT COUNT(*)::int FROM agent_sessions) AS agent_sessions,
        (SELECT COUNT(*)::int FROM turns WHERE status IN ('ACCEPTED','PLANNING','VALIDATING','READY_TO_APPLY','APPLY_DISPATCHED','VERIFYING')) AS active_turns,
        (SELECT COUNT(*)::int FROM turns WHERE status = 'SUCCEEDED') AS succeeded,
        (SELECT COUNT(*)::int FROM turns WHERE status = 'OUTCOME_UNKNOWN') AS unknown_outcomes,
        (SELECT COUNT(*)::int FROM jobs WHERE status = 'QUEUED') AS queued_jobs,
        (SELECT COUNT(*)::int FROM outbox_events WHERE ack_state='PENDING') AS pending_events`);
    return reply.code(200).send({
      db: counts.rows[0],
      opencode: { configured: Boolean(process.env.OPENCODE_URL), verified: false, note: 'проверка tools/Go — BLOCKED_EXTERNAL без ключа' },
      native: { bazis: 'BLOCKED_EXTERNAL: нет GUI-стенда в этом окружении' },
    });
  });

  const web = deps.web;
  if (web) {
    registerWebStatic(app, web.staticRoot, web.brandFontsRoot, Boolean(web.studio && web.publicOrigin && web.cadObjectRoot));
    app.register((scope) => registerWebRoutes(scope, deps.pool, web), { prefix: '/api/web' });
  }

  return app;
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

async function ensureDefaultProject(pool: pg.Pool, workspaceId: string): Promise<{ id: string }> {
  // Один проект на workspace по умолчанию (UNIQUE в миграции 002):
  // ревизия spec стабильна между ходами v5-агента.
  const r = await pool.query(
    `INSERT INTO projects (workspace_id, name)
     VALUES ($1, 'Основной проект')
     ON CONFLICT (workspace_id, name) DO NOTHING
     RETURNING id`,
    [workspaceId]);
  if (r.rows[0]) return { id: r.rows[0].id };
  const existing = await pool.query(
    `SELECT id FROM projects WHERE workspace_id=$1 AND name='Основной проект'`,
    [workspaceId]);
  return existing.rows[0];
}

async function getProject(pool: pg.Pool, projectId: string, workspaceId: string) {
  const r = await pool.query(
    'SELECT id FROM projects WHERE id=$1 AND workspace_id=$2', [projectId, workspaceId]);
  return r.rows[0] ?? null;
}
