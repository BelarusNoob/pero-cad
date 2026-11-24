/* Живой дымовой прогон «как у пользователя» (offline-провайдер):
 *  1. API (порт 8787) + встроенный worker;
 *  2. рабочее место с токеном (как из bootstrap-admin);
 *  3. просьба пользователя «Создай открытый шкаф...» через HTTP 202;
 *  4. worker обрабатывает ход: план → валидация → компиляция → v5-задание;
 *  5. АГЕНТ (настоящий agent/bazis-ai-agent.js в node:vm на эмуляции
 *     нативного слоя, как в тестах) забирает задание по long-poll,
 *     собирает модели и возвращает результат;
 *  6. проверяем: ход SUCCEEDED, в модели 6 панелей, ответ содержит «6 панелей».
 *
 * LLM-план в smoke замещён scripted-планом (offline): план проходит НАСТОЯЩИЙ
 * конвейер валидации/компиляции. Это не фиктивный «ответ ИИ».
 */

import pg from 'pg';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { migrate, IdentityRepo } from '@bazis/storage';
import { buildApp } from '../apps/api/src/app.js';
import { createWorkerLoop } from '../apps/worker/src/loop.js';
import { ScriptedPlanner } from '../apps/worker/src/planner.js';
import { makeFakeHost } from '../packages/bazis/tests/fake-host.js';
import type { TurnPlan } from '@bazis/domain';

const ROOT = join(fileURLToPath(import.meta.url), '..');
const PG = { host: '127.0.0.1', port: 5435, database: 'bazis_ai', user: 'bazis', password: 'change-me-in-production' };

function loadAgent() {
  const src = readFileSync(join(ROOT, '..', 'agent/bazis-ai-agent.js'), 'utf8');
  const mw = { exports: {} as Record<string, unknown> };
  const ctx = vm.createContext({
    module: mw, exports: mw.exports,
    require: (n: string) => {
      if (n === 'fs') return { mkdirSync: () => {}, writeFileSync: () => {}, readFileSync: () => '', appendFileSync: () => {} };
      throw new Error('require ' + n);
    },
    console: { log: () => {} }, setTimeout, clearTimeout, Date, Math, JSON, Object, String, Number, Array, Error, Buffer,
    process: { env: {} },
  });
  vm.runInContext(src, ctx, { filename: 'bazis-ai-agent.js' });
  return mw.exports as unknown as {
    applyJob: (job: unknown, host: unknown) => { ok: boolean; duplicate: boolean; stats?: { panels: number }; error?: string };
    handle: (job: unknown, host: unknown) => unknown;
  };
}

async function main() {
  const pool = new pg.Pool(PG);
  await migrate(pool, join(ROOT, '..', 'packages/storage/migrations'));
  await pool.query(`TRUNCATE outbox_events, job_results, jobs, approvals, plans, turns, messages,
    project_revisions, projects, scene_snapshots, opencode_sessions, agent_sessions,
    workstation_tokens, workstations, workspaces CASCADE`);

  const identity = new IdentityRepo(pool);
  const ws = await identity.createWorkspace('smoke-' + Date.now());
  const st = await identity.createWorkstation(ws, 'Дымовое место');
  console.log('[1] рабочее место создано (токен выдан один раз)');

  const planner = new ScriptedPlanner();
  planner.enqueue({
    kind: 'propose', baseRevision: 0, summary: 'Контрольный шкаф', assumptions: ['материал 16 мм'],
    operations: [{ op: 'addModule', module: {
      id: 'm-1' as never, name: 'Контрольный шкаф BF-001', category: 'cabinet', template: 'cabinet',
      placement: { translation: [0, 0, 0], yaw: 0 },
      dimensions: { widthMm: 600, heightMm: 720, depthMm: 400 },
      carcass: { materialId: 'board-16', thicknessMm: 16 },
      shelves: { layout: 'even', count: 1, bottomsMm: [], frontRecessMm: 20 },
      back: { mode: 'overlay', materialId: 'back-3', thicknessMm: 3, recessMm: 0 },
    } }],
  } as TurnPlan);
  const loop = createWorkerLoop({ pool, planner, protocol: 5 });
  await loop.start();

  const app = await buildApp({ cfg: {} as never, pool, onTurnAccepted: async () => {} });
  await app.listen({ port: 8787, host: '127.0.0.1' });
  const base = 'http://127.0.0.1:8787';
  console.log('[2] API+worker: http://127.0.0.1:8787');

  const headers = { authorization: `Bearer ${st.token}`, 'content-type': 'application/json' };
  const agent = loadAgent();
  const host = makeFakeHost();

  // Сессия → ход.
  await (await fetch(base + '/api/session', { method: 'POST', headers, body: '{}' })).json();
  const turn = await (await fetch(base + '/api/turn', {
    method: 'POST', headers,
    body: JSON.stringify({ text: 'Создай открытый шкаф 600×720×400, материал 16 мм, одна полка посередине, задняя стенка накладная 3 мм' }),
  })).json();
  console.log('[3] просьба принята:', turn.turnId, turn.status);

  // Агент: long-poll цикл как настоящий клиент v5/v6.
  let done = false, lastBot = '', jobs = 0;
  const deadline = Date.now() + 60_000;
  while (!done && Date.now() < deadline) {
    const res = await fetch(base + '/poll', { headers });
    if (res.status === 204) continue;
    const job = await res.json() as Record<string, unknown>;
    if (job['method'] === 'ui') {
      if (job['kind'] === 'bot') lastBot = String(job['text']);
      if (job['kind'] === 'done') done = true;
      continue;
    }
    if (job['method'] === 'apply') {
      jobs++;
      const result = agent.applyJob(job, host);
      await fetch(base + '/result', {
        method: 'POST', headers, body: JSON.stringify({ jobId: job['jobId'], ...result }),
      });
    }
  }

  const row = await pool.query('SELECT status, result_text FROM turns WHERE id=$1', [turn.turnId]);
  const panels = host.__objects.filter((o) => o.kind === 'panel');
  const block = host.__objects.find((o) => o.kind === 'block') as { userProps: Record<string, string> };

  console.log('[4] ход завершён:', row.rows[0].status);
  console.log('[5] ответ пользователю:', lastBot);
  console.log('[6] панелей в модели:', panels.length, '| managed root:', block?.userProps?.['rootKey']);

  const ok = row.rows[0].status === 'SUCCEEDED' && panels.length === 6 && /6 панелей/.test(lastBot);
  console.log(ok ? '\nSMOKE: ПОЛНЫЙ ЦИКЛ РАБОТАЕТ' : '\nSMOKE: ПРОВАЛ');
  await app.close();
  await pool.end();
  loop.stop();
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error('[smoke] провал:', e); process.exit(1); });
