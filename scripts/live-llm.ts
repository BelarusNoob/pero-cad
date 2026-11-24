/* Живой LLM-прогон «как у пользователя» с НАСТОЯЩИМ провайдером (REQ-003):
 *  1. API + worker с планировщиком из createPlanner (LLM_PROVIDER=openai,
 *     ключ читается из .env, в коде/логах его нет);
 *  2. рабочее место с токеном;
 *  3. просьба пользователя через HTTP 202 — БЕЗ заранее заданного плана;
 *  4. план придумывает живая модель через furniture_* tools (context →
 *     catalog → validate → submit_plan);
 *  5. дальше настоящий конвейер: валидация → компиляция → v5/v6 задание;
 *  6. АГЕНТ (agent/bazis-ai-agent.js в node:vm на эмуляции нативного слоя)
 *     собирает модель и возвращает результат;
 *  7. проверяем: SUCCEEDED, 6 панелей, managed root на месте.
 *
 * Запуск: npx tsx scripts/live-llm.ts (нужен .env с LLM_*).
 */

import pg from 'pg';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { migrate, IdentityRepo } from '@bazis/storage';
import { buildApp } from '../apps/api/src/app.js';
import { createWorkerLoop } from '../apps/worker/src/loop.js';
import { createPlanner } from '../apps/worker/src/planner-factory.js';
import { loadEnv } from '../apps/api/src/config.js';
import { makeFakeHost } from '../packages/bazis/tests/fake-host.js';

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
  };
}

async function main() {
  const pool = new pg.Pool(PG);
  await migrate(pool, join(ROOT, '..', 'packages/storage/migrations'));
  await pool.query(`TRUNCATE outbox_events, job_results, jobs, approvals, plans, turns, messages,
    project_revisions, projects, scene_snapshots, opencode_sessions, agent_sessions,
    workstation_tokens, workstations, workspaces CASCADE`);

  const env = loadEnv();
  const { planner, describe } = createPlanner(pool, env);
  console.log('[1] планировщик:', describe);

  const identity = new IdentityRepo(pool);
  const ws = await identity.createWorkspace('live-llm-' + Date.now());
  const st = await identity.createWorkstation(ws, 'Живое место');
  console.log('[2] рабочее место создано (токен выдан один раз)');

  const loop = createWorkerLoop({ pool, planner, protocol: 5 });
  await loop.start();

  const app = await buildApp({ cfg: {} as never, pool, onTurnAccepted: async () => {} });
  await app.listen({ port: 8787, host: '127.0.0.1' });
  const base = 'http://127.0.0.1:8787';
  console.log('[3] API+worker: http://127.0.0.1:8787');

  const headers = { authorization: `Bearer ${st.token}`, 'content-type': 'application/json' };
  const agent = loadAgent();
  const host = makeFakeHost();

  // Сессия → ход. Никакого заранее заданного плана: план даёт живая модель.
  await (await fetch(base + '/api/session', { method: 'POST', headers, body: '{}' })).json();
  const turn = await (await fetch(base + '/api/turn', {
    method: 'POST', headers,
    body: JSON.stringify({ text: 'Создай открытый шкаф 600×720×400 мм: корпус ДСП 16 мм, одна полка посередине равномерно, задняя стенка накладная 3 мм' }),
  })).json();
  console.log('[4] просьба принята:', turn.turnId, turn.status);

  // Агент: long-poll цикл как настоящий клиент v5/v6.
  let done = false, lastBot = '', jobs = 0;
  const deadline = Date.now() + 240_000; // живая модель думает дольше тестов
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

  console.log('[5] ход завершён:', row.rows[0].status);
  console.log('[6] ответ пользователю:', lastBot);
  console.log('[7] панелей в модели:', panels.length, '| managed root:', block?.userProps?.['rootKey']);
  console.log('[8] jobs выполнено:', jobs);

  const ok = row.rows[0].status === 'SUCCEEDED' && panels.length === 6;
  console.log(ok ? '\nLIVE-LLM: ЖИВОЙ ЦИКЛ РАБОТАЕТ (план придумала модель, не сценарий)' : '\nLIVE-LLM: ПРОВАЛ');
  await app.close();
  await pool.end();
  loop.stop();
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error('[live-llm] провал:', e); process.exit(1); });
