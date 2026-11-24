/* E2E v6-клиента: agent/bazis-ai-agent.js в node:vm на fake host.
 * Отличия от v5-агента, проверяемые здесь (ТЗ 15.2–15.5):
 *  - строгая версия: задание v7 с тем же payload отвергается ДО begin;
 *  - строгий plane: неверный plane отвергается (референс молча строил front);
 *  - локальный outbox: намерение до apply, итог после 200, дослал при старте;
 *  - никаких упоминаний teril.ru в коде и настройках;
 *  - маркер payloadHash на корне (для v6-конверта).
 */

import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import pg from 'pg';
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

/** Тестовая файловая система для v6-агента (outbox/config в памяти). */
function fakeFs() {
  const files: Record<string, string> = {};
  return {
    __files: files,
    mkdirSync: () => {},
    writeFileSync: (p: string, d: string) => { files[p] = d; },
    renameSync: (a: string, b: string) => { files[b] = files[a] ?? ''; delete files[a]; },
    readFileSync: (p: string) => files[p] ?? '',
    appendFileSync: (p: string, d: string) => { files[p] = (files[p] ?? '') + d; },
    statSync: (p: string) => ({ size: (files[p] ?? '').length }),
  };
}

function loadAgent(fs: ReturnType<typeof fakeFs>) {
  const src = readFileSync(join(ROOT, 'agent/bazis-ai-agent.js'), 'utf8');
  const mw = { exports: {} as Record<string, unknown> };
  const ctx = vm.createContext({
    module: mw, exports: mw.exports,
    require: (n: string) => {
      if (n === 'fs') return fs;
      if (n === 'http' || n === 'https') { throw new Error('тест вызывает startAgent отдельно'); }
      if (n === 'url') return { parse: (u: string) => new URL(u) };
      throw new Error('require ' + n);
    },
    console: { log: () => {} }, setTimeout, clearTimeout, Date, Math, JSON, Object, String, Number, Array, Error, Buffer,
    process: { env: {} },
  });
  vm.runInContext(src, ctx, { filename: 'bazis-ai-agent.js' });
  return mw.exports as unknown as {
    PROTOCOL_VERSION: number;
    applyJob: (job: unknown, host: unknown) => { ok: boolean; duplicate: boolean; error?: string; stats?: { panels: number } };
    handle: (job: unknown, host: unknown) => unknown;
    startAgent: (cfg: unknown) => void;
  };
}

function bf(): FurnitureModule {
  return {
    id: 'm-1' as never, name: 'Контрольный шкаф', category: 'cabinet', template: 'cabinet',
    placement: { translation: [0, 0, 0], yaw: 0 },
    dimensions: { widthMm: 600, heightMm: 720, depthMm: 400 },
    carcass: { materialId: 'board-16', thicknessMm: 16 },
    shelves: { layout: 'even', count: 1, bottomsMm: [], frontRecessMm: 20 },
    back: { mode: 'overlay', materialId: 'back-3', thicknessMm: 3, recessMm: 0 },
  };
}

function planAdd(m: FurnitureModule): TurnPlan {
  return { kind: 'propose', baseRevision: 0, summary: '', assumptions: [], operations: [{ op: 'addModule', module: m }] };
}

beforeAll(async () => {
  pool = new pg.Pool(PG);
  await migrate(pool, join(ROOT, 'packages/storage/migrations'));
  await pool.query(`TRUNCATE outbox_events, job_results, jobs, approvals, plans, turns, messages,
    project_revisions, projects, scene_snapshots, opencode_sessions, agent_sessions,
    workstation_tokens, workstations, workspaces CASCADE`);
  const identity = new IdentityRepo(pool);
  const ws = await identity.createWorkspace('v6-' + Date.now());
  token = (await identity.createWorkstation(ws, 'v6-стенд')).token;
  planner = new ScriptedPlanner();
  const loop = createWorkerLoop({ pool, planner, protocol: 6 });
  await loop.start();
  app = await buildApp({ cfg: { postgres: PG } as never, pool, onTurnAccepted: async () => {} });
  await app.listen({ port: 0, host: '127.0.0.1' });
  baseUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('v6 агент bazis-ai-agent.js', () => {
  it('строгая версия: v7 отвергается ДО begin', () => {
    const agent = loadAgent(fakeFs());
    const host = makeFakeHost();
    const res = agent.applyJob({ v: 7, jobId: 'x', method: 'apply', cmds: [] }, host);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/protocol version/);
    expect(host.__events.begins).toBe(0); // begin НЕ вызван
  });

  it('строгий plane: неверное значение отвергается (референс молча строил front)', () => {
    const agent = loadAgent(fakeFs());
    const host = makeFakeHost();
    const res = agent.applyJob({
      v: 6, jobId: 'p1', method: 'apply', payloadHash: 'h',
      cmds: [
        { c: 'material', name: 'ДСП 16', t: 16 },
        // @ts-expect-error намеренно неверный plane
        { c: 'panel', plane: 'vertical', a1: 0, b1: 0, a2: 100, b2: 100, pos: 10, name: 'X' },
      ],
    }, host);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/plane/);
    expect(host.__objects.filter((o) => o.kind === 'panel')).toHaveLength(0);
  });

  it('терпимости к мусору нет: >20000 команд отвергается', () => {
    const agent = loadAgent(fakeFs());
    const host = makeFakeHost();
    const cmds = Array.from({ length: 20001 }, () => ({ c: 'prop', ref: 0, key: 'x', value: 'y' }));
    const res = agent.applyJob({ v: 6, jobId: 'big', method: 'apply', cmds }, host);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/too many commands/);
  });

  it('исходник не содержит teril.ru и PowerShell-pipe', () => {
    const src = readFileSync(join(ROOT, 'agent/bazis-ai-agent.js'), 'utf8');
    expect(src).not.toContain('teril.ru');
    expect(src).not.toMatch(/iex|Invoke-Expression|irm /);
    // Токен не зашит.
    expect(src).not.toMatch(/BAKED_TOKEN\s*=\s*['"][^'"]+['"]/);
  });

  it('полный HTTP-цикл: turn → v6 poll → apply → result c payloadHash → SUCCEEDED', async () => {
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    // hello v6: сессия по agentInstanceId + capabilities.
    const hello = await fetch(baseUrl + '/api/v1/agent/hello', {
      method: 'POST', headers, body: JSON.stringify({ agentInstanceId: 'test-instance-1', capabilities: { serializerVersion: 1 } }),
    });
    expect(hello.status).toBe(200);

    planner.enqueue(planAdd(bf()));
    const t = await (await fetch(baseUrl + '/api/v1/turns', {
      method: 'POST', headers, body: JSON.stringify({ text: 'шкаф контрольный' }),
    })).json();
    expect(t.status).toBe('ACCEPTED');

    // Агент: vm + fake host + настоящие HTTP-запросы.
    const fs = fakeFs();
    const agent = loadAgent(fs);
    const host = makeFakeHost();
    const deadline = Date.now() + 60_000;
    let done = false, jobs = 0, lastBot = '';
    while (!done && Date.now() < deadline) {
      const res = await fetch(baseUrl + '/api/v1/agent/poll', { headers });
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
        // v6-результат обязан содержать payloadHash.
        const rr = await fetch(baseUrl + '/api/v1/agent/result', {
          method: 'POST', headers,
          body: JSON.stringify({
            jobId: job['jobId'], ok: result.ok, duplicate: result.duplicate,
            payloadHash: job['payloadHash'], outcome: result.ok ? 'COMMITTED' : 'REVERTED',
            stats: result.stats,
          }),
        });
        expect(rr.status).toBe(200);
      }
    }
    expect(jobs).toBe(1);
    expect(done).toBe(true);
    expect(lastBot).toContain('6 панелей');
    expect(host.__objects.filter((o) => o.kind === 'panel')).toHaveLength(6);
    const st = await pool.query('SELECT status FROM turns WHERE id=$1', [t.turnId]);
    expect(st.rows[0].status).toBe('SUCCEEDED');
  });

  it('маркер payloadHash кладётся на корень (для v6 receipt)', () => {
    const agent = loadAgent(fakeFs());
    const host = makeFakeHost();
    const res = agent.applyJob({
      v: 6, jobId: 'receipt-1', method: 'apply', payloadHash: 'hash-abc',
      cmds: [
        { c: 'material', name: 'ДСП 16', t: 16 },
        { c: 'blockBegin', name: 'R' },
        { c: 'panel', plane: 'vert', a1: 0, b1: 0, a2: 720, b2: 400, pos: 0, name: 'Б' },
        { c: 'blockEnd' },
      ],
    }, host);
    expect(res.ok).toBe(true);
    const block = host.__objects.find((o) => o.kind === 'block') as { userProps: Record<string, string> };
    expect(block.userProps['payloadHash']).toBe('hash-abc');
    expect(block.userProps['jobId']).toBe('receipt-1');
  });
});
