/* Fault-тесты (ТЗ 23.1): сбои доставки.
 *  - потеря result после commit: агент собрал, но результат не дошёл;
 *    повторная выдача job НЕ собирает мебель дважды (идемпотентность по jobId
 *    маркеру на top-объектах), ход завершается после повторного результата;
 *  - повторный result с тем же ok — безопасен;
 *  - результат с чужим payloadHash — отвергается;
 *  - краш между begin и commit: revert, в модели нет половины кухни.
 */

import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import Fastify from 'fastify';
import { migrate, IdentityRepo, JobRepo } from '@bazis/storage';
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
  const mw = { exports: {} as Record<string, unknown> };
  vm.runInContext(src, vm.createContext({
    module: mw, exports: mw.exports,
    require: (n: string) => {
      if (n === 'fs') return { mkdirSync: () => {}, writeFileSync: () => {}, readFileSync: () => 'null', appendFileSync: () => {} };
      throw new Error('require ' + n);
    },
    console: { log: () => {} }, setTimeout, clearTimeout, Date, Math, JSON, Object, String, Number, Array, Error, Buffer,
    process: { env: {} },
  }), { filename: 'teril-agent.js' });
  return mw.exports as unknown as { applyJob: (j: unknown, h: unknown) => { ok: boolean; duplicate: boolean; stats?: { panels: number } } };
}

function module600(): FurnitureModule {
  return {
    id: 'm-1' as never, name: 'Шкаф', category: 'cabinet', template: 'cabinet',
    placement: { translation: [0, 0, 0], yaw: 0 },
    dimensions: { widthMm: 600, heightMm: 720, depthMm: 400 },
    carcass: { materialId: 'board-16', thicknessMm: 16 },
    shelves: { layout: 'even', count: 1, bottomsMm: [], frontRecessMm: 20 },
    back: { mode: 'overlay', materialId: 'back-3', thicknessMm: 3, recessMm: 0 },
  };
}

function planAdd(m: FurnitureModule): TurnPlan {
  return { kind: 'propose', baseRevision: 0, summary: 's', assumptions: [], operations: [{ op: 'addModule', module: m }] };
}

async function nextApplyJob(): Promise<Record<string, unknown> | null> {
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const res = await fetch(baseUrl + '/poll', { headers });
    if (res.status === 204) continue;
    const job = await res.json() as Record<string, unknown>;
    if (job['method'] === 'apply') return job;
  }
  return null;
}

beforeAll(async () => {
  pool = new pg.Pool(PG);
  await migrate(pool, join(ROOT, 'packages/storage/migrations'));
  await pool.query(`TRUNCATE outbox_events, job_results, jobs, approvals, plans, turns, messages,
    project_revisions, projects, scene_snapshots, opencode_sessions, agent_sessions,
    workstation_tokens, workstations, workspaces CASCADE`);
  const identity = new IdentityRepo(pool);
  const ws = await identity.createWorkspace('fault-' + Date.now());
  token = (await identity.createWorkstation(ws, 'Стенд')).token;

  planner = new ScriptedPlanner();
  const loop = createWorkerLoop({ pool, planner, protocol: 5 });
  await loop.start();
  app = await buildApp({ cfg: { postgres: PG } as never, pool, onTurnAccepted: async () => {} });
  await app.listen({ port: 0, host: '127.0.0.1' });
  baseUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('fault: потеря result после commit', () => {
  it('A10: повторная выдача job не строит мебель дважды; outcome восстановлен', async () => {
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    await fetch(baseUrl + '/api/session', { method: 'POST', headers, body: '{}' });
    planner.enqueue(planAdd(module600()));

    const t = await (await fetch(baseUrl + '/api/turn', {
      method: 'POST', headers, body: JSON.stringify({ text: 'шкаф' }),
    })).json();

    const host = makeFakeHost();
    const job = await nextApplyJob();
    expect(job).toBeTruthy();
    // Первое исполнение: commit прошёл...
    const r1 = teril.applyJob(job, host);
    expect(r1.ok).toBe(true);
    // ...но result ПОТЕРЯН (не отправляем).
    // Симулируем рестарт цикла: переоткрываем job (recovery) и получаем снова.
    await pool.query(`UPDATE jobs SET status='QUEUED' WHERE id=$1`, [job!['jobId']]);
    const jobs = new JobRepo(pool);
    const reopened = await pool.query(
      `UPDATE outbox_events SET ack_state='PENDING' WHERE kind='job' AND payload->>'jobId'=$1`,
      [String(job!['jobId'])]);
    expect(reopened.rowCount).toBe(1);
    void jobs;

    const job2 = await nextApplyJob();
    expect(job2).toBeTruthy();
    expect(job2!['jobId']).toBe(job!['jobId']); // тот же job
    // Повторное исполнение тем же «перезапущенным» агентом: duplicate.
    const r2 = teril.applyJob(job2, host);
    expect(r2.ok).toBe(true);
    expect(r2.duplicate).toBe(true); // ИДЕМПОТЕНТНОСТЬ: кухню не собрали дважды
    expect(host.__objects.filter((o) => o.kind === 'panel')).toHaveLength(6);

    // Теперь результат дошёл (с duplicate=true) — сервер должен принять
    // и завершить ход без второй мебели.
    const rr = await fetch(baseUrl + '/result', {
      method: 'POST', headers, body: JSON.stringify({ jobId: job!['jobId'], ...r2 }),
    });
    expect(rr.status).toBe(200);
    // Ход завершился: ждём done.
    const deadline = Date.now() + 30_000;
    let done = false;
    while (!done && Date.now() < deadline) {
      const res = await fetch(baseUrl + '/poll', { headers });
      if (res.status === 204) continue;
      const e = await res.json() as Record<string, unknown>;
      if (e['kind'] === 'done') done = true;
    }
    expect(done).toBe(true);
    const st = await pool.query('SELECT status FROM turns WHERE id=$1', [t.turnId]);
    expect(['SUCCEEDED', 'OUTCOME_UNKNOWN']).toContain(st.rows[0].status);
  });

  it('повторный result идемпотентен', async () => {
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const jobId = (await pool.query('SELECT id FROM jobs ORDER BY created_at DESC LIMIT 1')).rows[0].id;
    const first = await fetch(baseUrl + '/result', {
      method: 'POST', headers, body: JSON.stringify({ jobId, ok: true, duplicate: false, stats: { panels: 6 } }),
    });
    const second = await fetch(baseUrl + '/result', {
      method: 'POST', headers, body: JSON.stringify({ jobId, ok: true, duplicate: false, stats: { panels: 6 } }),
    });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const n = await pool.query('SELECT COUNT(*)::int AS n FROM job_results WHERE job_id=$1', [jobId]);
    expect(n.rows[0].n).toBe(1);
  });

  it('result с чужим payloadHash отвергается (v6-гейт)', async () => {
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const jobId = (await pool.query('SELECT id FROM jobs ORDER BY created_at DESC LIMIT 1')).rows[0].id;
    const res = await fetch(baseUrl + '/api/v1/agent/result', {
      method: 'POST', headers, body: JSON.stringify({ jobId, payloadHash: 'fake-hash', ok: true }),
    });
    expect(res.status).toBe(409);
  });
});

describe('fault: краш между begin и commit', () => {
  it('revert: в модели нет половины кухни', () => {
    const host = makeFakeHost();
    const broken = teril.applyJob({
      v: 5, jobId: 'job-crash' as never, method: 'apply', cmds: [
        { c: 'material', name: 'ДСП 16', t: 16 },
        { c: 'panel', plane: 'vert', a1: 0, b1: 0, a2: 720, b2: 400, pos: 0, name: 'Боковина' },
        { c: 'blockEnd' }, // дисбаланс блоков → ошибка интерпретатора → revert
      ],
    }, host);
    expect(broken.ok).toBe(false);
    expect(host.__objects.filter((o) => o.kind === 'panel')).toHaveLength(0);
  });
});
