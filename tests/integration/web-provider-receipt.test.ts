import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { changeWebMaterial, compileWebModel, demoWebSpec, materialOptions, planWebTurn } from '@bazis/web-model';
import { buildApp } from '../../apps/api/src/app.js';
import { digest } from '../../apps/api/src/web/storage.js';

const connectionString = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const nativeModel = 'receipt-vision-fixture';
const modelId = 'opencode/' + nativeModel;
const sensitive = 'PROVIDER-RECEIPT-TEST-CONTENT';

function deferred() {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { release, pending };
}

describe.skipIf(!connectionString)('доказательство HTTP-вызова модели в проекте', () => {
  const schema = `web_receipt_test_${randomUUID().replaceAll('-', '')}`;
  const invites = new Map([['employee:receipt-owner', digest('owner-fixture')], ['employee:other-owner', digest('foreign-fixture')]]);
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance;
  let native: Server;
  let prompts = 0;
  let rejectedStatus: number | undefined;
  let gate: Promise<void> | undefined;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString, options: `-c search_path=${schema},pg_catalog` });
    for (const name of ['004_web_projects.sql', '005_shared_web_demo.sql', '006_web_viewer_cache.sql', '007_web_model_receipts.sql', '008_web_release_gate.sql'])
      await pool.query(await readFile(new URL(`../../packages/storage/migrations/${name}`, import.meta.url), 'utf8'));

    const prepared = new Set<string>();
    let serial = 0;
    native = createServer(async (request, reply) => {
      const address = request.url;
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const json = (value: unknown, status = 200) => {
        reply.writeHead(status, { 'content-type': 'application/json' });
        reply.end(JSON.stringify(value));
      };
      if (address === '/config/providers') return json({ providers: [{ id: 'opencode', models: {
        [nativeModel]: { id: nativeModel, name: 'Проверочный HTTP', cost: { input: 0, output: 0 }, capabilities: { input: { image: true } } },
      } }] });
      if (address === '/event') { reply.writeHead(204); reply.end(); return; }
      if (address === '/session/status') return json({});
      if (address === '/session' && request.method === 'POST') return json({ id: 'ses_receipt_' + ++serial });
      const match = /^\/session\/(ses_receipt_\d+)(.*)$/u.exec(address ?? '');
      if (!match) return json({ error: 'not found' }, 404);
      const [, sessionID, operation] = match;
      if (operation === '/prompt_async' && request.method === 'POST') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (body.model?.modelID !== nativeModel || body.model?.providerID !== 'opencode' || body.format?.type !== 'json_schema')
          return json({ error: 'unexpected model contract' }, 400);
        prompts++;
        if (rejectedStatus) return json({ error: sensitive }, rejectedStatus);
        await gate;
        prepared.add(sessionID);
        reply.writeHead(204);
        reply.end();
        return;
      }
      if (operation === '/message?limit=1') return json(prepared.has(sessionID) ? [{ info: {
        role: 'assistant', sessionID, providerID: 'opencode', modelID: nativeModel, time: { completed: Date.now() },
        finish: 'stop', structured: { name: 'furniture_apply', arguments: { text: 'Построил шкаф.', modules: [
          { id: 'fixture', name: 'Шкаф', width: 600, height: 720, depth: 400, shelves: 1 },
        ] } },
      } }] : []);
      if (operation === '' && request.method === 'DELETE') {
        prepared.delete(sessionID);
        return json(true);
      }
      if (operation === '/abort') return json(true);
      return json({ error: 'not found' }, 404);
    });
    await new Promise<void>((resolve, reject) => { native.once('error', reject).listen(0, '127.0.0.1', resolve); });
    const address = native.address();
    if (!address || typeof address === 'string') throw Error('Loopback fixture has no TCP address.');
    const origin = 'http://127.0.0.1:' + address.port;
    const localFetch = globalThis.fetch;
    vi.stubEnv('PERO_OPENCODE_URL', origin);
    vi.stubEnv('PERO_OPENCODE_PASSWORD', undefined);
    vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://opencode.ai/inference/v1/models') return Promise.resolve(Response.json({ data: [] }));
      if (!url.startsWith(origin + '/')) throw new Error('Unexpected call outside the loopback provider fixture.');
      return localFetch(input, init);
    });

    app = await buildApp({ cfg: {
      postgres: { host: '', port: 0, database: '', user: '', password: '' },
      apiHost: '127.0.0.1', apiPort: 0, publicApiUrl: 'http://localhost', masterKey: 'receipt-integration', opencodeUrl: '',
    }, pool, web: { demoEnabled: false, demoRecipeVersion: 1, staticRoot: 'apps/web/dist', secureCookies: false, invites,
      runtime: {
        plan: planWebTurn, compile: (spec) => compileWebModel(spec), materials: materialOptions, changeMaterial: changeWebMaterial, demo: demoWebSpec,
        listModels: async () => ({ defaultId: modelId, models: [{ id: modelId, name: 'Проверочный HTTP', provider: 'opencode',
          free: true, vision: true, available: true }] }),
        exportB3d: async () => Buffer.from('BZ85local-receipt-fixture'),
      },
    } });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    if (native) {
      native.closeAllConnections();
      await new Promise<void>(resolve => native.close(() => resolve()));
    }
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  it('виден только владельцу, подтверждает принятое действие и отдельно сохраняет квоту', async () => {
    const login = async (token: string) => {
      const result = await app.inject({ method: 'POST', url: '/api/web/session', payload: { token } });
      expect(result.statusCode).toBe(200);
      return String(result.headers['set-cookie']).split(';')[0];
    };
    const owner = await login('owner-fixture');
    const foreign = await login('foreign-fixture');
    const status = '/api/web/provider-status';
    const get = (url: string, cookie?: string) => app.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });
    const opened = await app.inject({ method: 'POST', url: '/api/web/projects', headers: { cookie: owner }, payload: { name: 'Контроль квитанции' } });
    const project = '/api/web/projects/' + opened.json().project.id;
    async function submit(text: string) {
      const response = await app.inject({ method: 'POST', url: project + '/messages',
        payload: { text, modelId }, headers: { cookie: owner, 'idempotency-key': randomUUID() } });
      expect(response.statusCode).toBe(202);
      return response.json().turn.id as string;
    }
    async function waitReceipt(turnId: string, isReady: (value: { status: string; calls: unknown[] }) => boolean) {
      for (let i = 0; i < 200; i++) {
        const response = await get(`${project}/turns/${turnId}/receipt`, owner);
        expect(response.statusCode).toBe(200);
        const receipt = response.json();
        if (isReady(receipt)) return receipt;
        await pause(25);
      }
      throw Error('Receipt did not reach the expected state.');
    }
    expect((await get('/healthz')).json()).toEqual({ ok: true, service: 'bazis-ai-api' });
    expect(prompts).toBe(0);
    const held = deferred();
    gate = held.pending;
    let completedTurn: string;
    try {
      completedTurn = await submit('Собери шкаф. ' + sensitive);
      const pending = await waitReceipt(completedTurn, receipt => receipt.calls.length > 0);
      expect(pending).toMatchObject({ status: 'running', calls: [{ status: 'running', providerId: 'opencode', modelId: nativeModel }] });
      expect((await get(`${project}/turns/${completedTurn}/receipt`)).statusCode).toBe(401);
      expect((await get(`${project}/turns/${completedTurn}/receipt`, foreign)).statusCode).toBe(404);
    } finally {
      held.release();
      gate = undefined;
    }
    const accepted = await waitReceipt(completedTurn!, receipt => receipt.status === 'ready');
    expect(prompts).toBe(1);
    expect(accepted).toMatchObject({ turnId: completedTurn, calls: [{ providerId: 'opencode', modelId: nativeModel,
      stage: 'planning', status: 'completed', validation: 'command-validated', startedAt: expect.any(String), finishedAt: expect.any(String) }] });
    expect((await get(project, owner)).json().project.revisions).toHaveLength(1);

    rejectedStatus = 429;
    const failed = await waitReceipt(await submit('Добавь полку.'), receipt => receipt.status === 'failed');
    expect(failed.calls).toMatchObject([{ status: 'failed', errorCode: 'PROVIDER_RATE_LIMIT' }]);
    expect(prompts).toBe(2);
    expect((await get(project, owner)).json().project.revisions).toHaveLength(1);
    const outcomes = (await get(status, owner)).json();
    expect(outcomes).toMatchObject({ lastSuccess: { turnId: completedTurn, validation: 'command-validated' },
      lastError: { turnId: failed.turnId, errorCode: 'PROVIDER_RATE_LIMIT' } });
    expect((await get(status, foreign)).json()).toEqual({ lastSuccess: null, lastError: null });
    expect((await get(status)).statusCode).toBe(401);
    expect(JSON.stringify([accepted, failed, outcomes])).not.toContain(sensitive);
  });
});
