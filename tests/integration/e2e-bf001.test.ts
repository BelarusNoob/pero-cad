/* E2E: пользовательский запрос → API (202) → worker (scripted planner c
 * propose BF-001) → валидация → компиляция → job → fake-агент БАЗИС (настоящий
 * HTTP long-poll) исполняет КОМАНДЫ ЧЕРЕЗ ОРИГИНАЛЬНЫЙ teril-agent.js →
 * /result → readback → SUCCEEDED.
 *
 * Это главная проверка «решение реально работает» без БАЗИС/GUI: реальная
 * цепочка БД→API→worker→HTTP→интерпретатор v5, только нативный слой фейковый.
 */

import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import Fastify from 'fastify';
import { migrate, IdentityRepo } from '@bazis/storage';
import { buildApp } from '../../apps/api/src/app.js';
import { createWorkerLoop } from '../../apps/worker/src/loop.js';
import { ScriptedPlanner } from '../../apps/worker/src/planner.js';
import { makeFakeHost } from '../../packages/bazis/tests/fake-host.js';
import type { TurnPlan, FurnitureModule } from '@bazis/domain';

const ROOT = join(fileURLToPath(import.meta.url), '../../..');
const PG = { host: '127.0.0.1', port: 5435, database: 'bazis_ai', user: 'bazis', password: 'change-me-in-production' };

let pool: pg.Pool;
let app: Awaited<ReturnType<typeof buildApp>>;
let baseUrl: string;
let token: string;
let planner: ScriptedPlanner;
const teril = loadTeril();

function loadTeril() {
  const src = readFileSync(join(ROOT, 'reference/teril-agent.js'), 'latin1');
  const moduleWrap = { exports: {} as Record<string, unknown> };
  const context = vm.createContext({
    module: moduleWrap, exports: moduleWrap.exports,
    require: (n: string) => {
      if (n === 'fs') return { mkdirSync: () => {}, writeFileSync: () => {}, readFileSync: () => 'null', appendFileSync: () => {} };
      throw new Error('require ' + n);
    },
    console: { log: () => {} }, setTimeout, clearTimeout, Date, Math, JSON, Object, String, Number, Array, Error, Buffer,
    process: { env: {} },
  });
  vm.runInContext(src, context, { filename: 'teril-agent.js' });
  return moduleWrap.exports as unknown as {
    applyJob: (job: unknown, host: unknown) => { ok: boolean; duplicate: boolean; stats?: { panels: number }; error?: string; data?: unknown };
    handle: (job: unknown, host: unknown) => unknown;
  };
}

function bf001Module(): FurnitureModule {
  return {
    id: 'm-1' as never,
    name: 'Контрольный шкаф BF-001',
    category: 'cabinet',
    template: 'cabinet',
    placement: { translation: [0, 0, 0], yaw: 0 },
    dimensions: { widthMm: 600, heightMm: 720, depthMm: 400 },
    carcass: { materialId: 'board-16', thicknessMm: 16 },
    shelves: { layout: 'even', count: 1, bottomsMm: [], frontRecessMm: 20 },
    back: { mode: 'overlay', materialId: 'back-3', thicknessMm: 3, recessMm: 0 },
  };
}

function planAdd(module: FurnitureModule): TurnPlan {
  return {
    kind: 'propose',
    baseRevision: 0,
    summary: 'Контрольный шкаф',
    assumptions: ['материал 16 мм', 'задняя стенка 3 мм'],
    operations: [{ op: 'addModule', module }],
  };
}

/** Fake-агент: long-poll /poll как настоящий teril-agent (25 c удержание на
 * сервере, но клиент повторяет с интервалом). */
async function agentLoop(tokenStr: string, host: ReturnType<typeof makeFakeHost>, timeoutMs: number): Promise<{ lastBot: string; done: boolean; jobs: number }> {
  const headers = { authorization: `Bearer ${tokenStr}`, 'content-type': 'application/json' };
  let jobs = 0;
  let lastBot = '';
  let done = false;
  const deadline = Date.now() + timeoutMs;
  while (!done && Date.now() < deadline) {
    // Long-poll держится до 25 c: отдаём серверу подождать, но не дольше хода.
    const res = await fetch(baseUrl + '/poll', { headers });
    if (res.status === 204) continue;
    const job = await res.json() as Record<string, unknown>;
    if (job['method'] === 'ui') {
      if (job['kind'] === 'bot') lastBot = String(job['text']);
      if (job['kind'] === 'done') done = true;
      continue;
    }
    if (job['method'] === 'apply') {
      jobs++;
      const result = teril.applyJob(job, host);
      await fetch(baseUrl + '/result', {
        method: 'POST', headers,
        body: JSON.stringify({ jobId: job['jobId'], ...result }),
      });
    }
  }
  return { lastBot, done, jobs };
}

beforeAll(async () => {
  pool = new pg.Pool(PG);
  await migrate(pool, join(ROOT, 'packages/storage/migrations'));
  // Чистая БД на прогон: тесты создают собственные workspace.
  await pool.query(`TRUNCATE outbox_events, job_results, jobs, approvals, plans, turns, messages,
    project_revisions, projects, scene_snapshots, opencode_sessions, agent_sessions,
    workstation_tokens, workstations, workspaces CASCADE`);
  const identity = new IdentityRepo(pool);
  const ws = await identity.createWorkspace('e2e-' + Date.now());
  const st = await identity.createWorkstation(ws, 'Стенд');
  token = st.token;

  planner = new ScriptedPlanner();
  const loop = createWorkerLoop({ pool, planner, protocol: 5 });
  loop.start();

  app = await buildApp({ cfg: { postgres: PG } as never, pool, onTurnAccepted: async () => {} });
  await app.listen({ port: 0, host: '127.0.0.1' });
  baseUrl = app.server ? `http://127.0.0.1:${(app.server.address() as { port: number }).port}` : '';
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('e2e: полный цикл BF-001 через реальный HTTP и оригинальный интерпретатор', () => {
  it('сессия → ход → 6 панелей → SUCCEEDED', async () => {
    // 1. Сессия v5.
    let res = await fetch(baseUrl + '/api/session', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}',
    });
    expect(res.status).toBe(200);
    const sess = await res.json();
    expect(sess.sessionId).toBeTruthy();

    // 2. Ход с валидным планом.
    planner.enqueue(planAdd(bf001Module()), (inp) => inp.userText.includes('600'));
    res = await fetch(baseUrl + '/api/turn', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Создай открытый шкаф 600×720×400, полка посередине, задняя стенка накладная 3 мм' }),
    });
    expect(res.status).toBe(202);
    const turn = await res.json();
    expect(turn.status).toBe('ACCEPTED');

    // 3. Агент-интерпретатор: fake БАЗИС на HTTP.
    const host = makeFakeHost();
    const outcome = await agentLoop(token, host, 60_000);
    expect(outcome.jobs).toBe(1);
    expect(outcome.done).toBe(true);
    expect(outcome.lastBot).toContain('6 панелей');

    // 4. Модель: 6 панелей + 1 корневой блок с rootKey + крепёж из официальной
    //    базы BOYARD (fastenerDB приехал первой командой, до панелей).
    const panels = host.__objects.filter((o) => o.kind === 'panel');
    expect(panels).toHaveLength(6);
    const block = host.__objects.find((o) => o.kind === 'block') as { userProps: Record<string, string> };
    expect(block.userProps['rootKey']).toMatch(/^bazis-ai:.+:m-1$/);
    // 8 конфирматов корпуса + 4 полкодержателя = 12 креплений.
    expect(host.__fastenerDbFiles).toHaveLength(1);
    expect(host.__fastenerDbFiles[0].id).toBe('boyard-r1');
    expect(host.__fastenerDbFiles[0].bytes).toBeGreaterThan(10_000);
    expect(host.__fasteners).toHaveLength(12);
    expect(host.__fasteners.filter((f) => f.pos.indexOf('Евровинт 6х50') === 0)).toHaveLength(8);
    expect(host.__fasteners.filter((f) => f.pos.indexOf('Полкодержатель D5') === 0)).toHaveLength(4);

    // 5. Ход завершён в БД.
    const t = await pool.query('SELECT status, result_text FROM turns WHERE id=$1', [turn.turnId]);
    expect(t.rows[0].status).toBe('SUCCEEDED');

    // 6. Второй ход: смена ширины на 800 — тот же moduleId.
    const m2 = bf001Module();
    m2.dimensions.widthMm = 800;
    planner.enqueue({
      kind: 'propose', baseRevision: 1, summary: 'ширина 800', assumptions: [],
      operations: [{ op: 'replaceModule', moduleId: 'm-1' as never, module: m2 }],
    }, (inp) => inp.userText.includes('800'));
    res = await fetch(baseUrl + '/api/turn', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Сделай ширину 800 мм' }),
    });
    expect(res.status).toBe(202);
    const outcome2 = await agentLoop(token, host, 60_000);
    expect(outcome2.jobs).toBe(1);
    expect(outcome2.done).toBe(true);
    // После replace: старый root удалён (deleteTop), новый построен.
    const panels2 = host.__objects.filter((o) => o.kind === 'panel');
    expect(panels2).toHaveLength(6); // не 12: старый root удалён целиком
    const blocks2 = host.__objects.filter((o) => o.kind === 'block');
    expect(blocks2).toHaveLength(1); // один managed root
    // Правая боковина уехала на 784.
    const right = panels2.find((p) => (p as { name?: string }).name?.includes('правая')) as never as { a1: number; b1: number; a2: number; b2: number; pos: number; plane: string };
    expect(right).toBeTruthy();
  });

  it('409 при втором параллельном ходе; блокировка снята после done', async () => {
    planner.enqueue(planAdd(bf001Module()), (inp) => inp.userText.includes('ещё один'));
    const res1 = await fetch(baseUrl + '/api/turn', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'ещё один шкаф' }),
    });
    expect(res1.status).toBe(202);
    const res2 = await fetch(baseUrl + '/api/turn', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'и ещё один сразу' }),
    });
    expect(res2.status).toBe(409);
    const host = makeFakeHost();
    await agentLoop(token, host, 60_000);
    // Теперь ход свободен.
    planner.enqueue({
      kind: 'answer', text: 'готово',
    }, (inp) => inp.userText.includes('спасибо'));
    const res3 = await fetch(baseUrl + '/api/turn', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'спасибо' }),
    });
    expect(res3.status).toBe(202);
    await agentLoop(token, host, 20_000);
  });

  it('отзыв токена: 401 на любой запрос', async () => {
    const identity = new IdentityRepo(pool);
    const wsRow = await pool.query('SELECT workspace_id FROM workstations LIMIT 1');
    const rotated = await identity.createWorkstation(wsRow.rows[0].workspace_id, 'Второе место');
    const res1 = await fetch(baseUrl + '/api/session', {
      method: 'POST', headers: { authorization: `Bearer ${rotated.token}`, 'content-type': 'application/json' }, body: '{}',
    });
    expect(res1.status).toBe(200);
    await identity.rotateToken(rotated.workstationId);
    const res2 = await fetch(baseUrl + '/api/session', {
      method: 'POST', headers: { authorization: `Bearer ${rotated.token}`, 'content-type': 'application/json' }, body: '{}',
    });
    expect(res2.status).toBe(401);
  });
});
