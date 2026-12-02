import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { changeWebMaterial, compileWebModel, demoWebSpec, designWebFurniture, materialOptions } from '@bazis/web-model';
import { storageCompositionSchema } from '../../packages/web-model/src/storage-composition.js';
import { wardrobeSketch } from '../../scripts/acceptance/fixtures.mjs';
import { buildApp } from '../../apps/api/src/app.js';
import { digest, WebStore } from '../../apps/api/src/web/storage.js';
import type { Job } from '../../apps/api/src/web/types.js';

const connectionString = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const nativeModel = 'receipt-vision-fixture';
const modelId = 'opencode/' + nativeModel;
const fastNativeModel = 'receipt-fast-vision-fixture';
const fastModelId = 'opencode/' + fastNativeModel;
const goModelId = 'opencode-go/glm-5.3-flash';
const sensitive = 'PROVIDER-RECEIPT-TEST-CONTENT';
const nativePassword = 'receipt-loopback-fixture';
const fixturePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAHgAAAB4CAIAAAC2BqGFAAAACXBIWXMAAAPoAAAD6AG1e1JrAAABmElEQVR4nO3UUY0DARTDwHI2i/JZfiXQ316eTiMFgeX49byz5/cQXig/f6Ia0AHdf3obowO6uYaMbg5OOro5jQ7o5hoyujk46ejmNDqgm2vI6ObgpKOb0+iAbq4ho5uDk45uTqMDurmGjG4OTjq6OY0O6OYaMro5OOno5jQ6oJtryOjm4KSjm9PogG6uIaObg5OObk6jA7q5hoxuDk46ujmNDujmGjK6OTjp6OY0OqCba8jo5uCko5vT6IBuriGjm4OTjm5OowO6uYaMbg5OOro5jQ7o5hoyujk46ejmNDqgm2vI6ObgpKOb0+iAbq4ho5uDk45uTqMDurmGjG4OTjq6OY0O6OYaMro5OOno5jQ6oJtryOjm4KSjm9PogG6uIaObg5OObk6jA7q5hoxuDk46ujmNDujmGjK6OTjp6OY0OqCba8jo5uCko5vT6IBuriGjm4OTjm5OowO6uYaMbg5OOro5jQ7o5hoyujk46ejmNDqgm2vI6ObgpKOb0+iAbq4ho5uDk45uTqMDurmGjG4OTjqaM/26D2c6YhKpBcRRAAAAAElFTkSuQmCC', 'base64');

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
  let waits = 0;
  let rejectedStatus: number | undefined;
  let gate: Promise<void> | undefined;
  let planningError: unknown;
  let goFixture: { rejected: string; finish?: 'length'; requests: { effort: unknown; format: unknown; tool: unknown }[] } | undefined;
  const injectedPlanningErrors = new Map<string, Error>();

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString, options: `-c search_path=${schema},pg_catalog` });
    for (const name of ['004_web_projects.sql', '005_shared_web_demo.sql', '006_web_viewer_cache.sql', '007_web_model_receipts.sql', '008_web_release_gate.sql', '009_web_receipt_telemetry.sql', '010_web_dimension_reviews.sql', '011_web_turn_checkpoints.sql', '012_web_receipt_diagnostics.sql', '025_web_organizations.sql', '026_web_assemblers.sql'])
      await pool.query(await readFile(new URL(`../../packages/storage/migrations/${name}`, import.meta.url), 'utf8'));

    const sessions = new Map<string, { model: string; admitted: boolean; ready: boolean; rejectedStatus?: number;
      operation?: 'furniture_apply' | 'furniture_perceive_casework' }>();
    let serial = 0;
    native = createServer(async (request, reply) => {
      const address = request.url;
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const json = (value: unknown, status = 200) => {
        reply.writeHead(status, { 'content-type': 'application/json' });
        reply.end(JSON.stringify(value));
      };
      const noContent = () => { reply.writeHead(204); reply.end(); };
      if (request.headers.authorization !== 'Basic ' + Buffer.from('opencode:' + nativePassword).toString('base64'))
        return json({ error: 'unauthorized' }, 401);
      if (address === '/api/model?types=chat') return json({ location: { directory: '/workspace' }, data: [nativeModel, fastNativeModel].map(id => ({
        id, modelID: id, providerID: 'opencode', name: 'Проверочный HTTP',
        type: 'chat', status: 'active', enabled: true, variants: [],
        cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
        capabilities: { input: ['text', 'image'], output: ['text'], tools: true },
      })) });
      if (address === '/api/event') {
        reply.writeHead(200, { 'content-type': 'text/event-stream' });
        reply.end('data: {"type":"server.connected"}\n\n');
        return;
      }
      if (address === '/api/session' && request.method === 'POST') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (![nativeModel, fastNativeModel].includes(body.model?.id) || body.model?.providerID !== 'opencode' ||
            !body.permissions?.some((permission: { action: string; resource: string; effect: string }) =>
              permission.action === 'tool.use' && permission.resource === '*' && permission.effect === 'deny'))
          return json({ error: 'unexpected model or permissions' }, 400);
        const id = 'ses_receipt_' + ++serial;
        sessions.set(id, { model: body.model.id, admitted: false, ready: false });
        return json({ data: { id } });
      }
      const match = /^\/api\/(experimental\/)?session\/(ses_receipt_\d+)(.*)$/u.exec(address ?? '');
      if (!match) return json({ error: 'not found' }, 404);
      const [, experimental, sessionID, operation] = match;
      const session = sessions.get(sessionID);
      if (!session) return json({ error: 'no session' }, 404);
      if (!experimental && operation === '/prompt' && request.method === 'POST') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (session.admitted || typeof body.text !== 'string' || !body.text.includes('PEROCAD_TOOL_CONTRACT: '))
          return json({ error: 'unexpected CAD prompt' }, 400);
        prompts++;
        session.admitted = true;
        session.rejectedStatus = rejectedStatus;
        session.operation = body.text.includes('furniture_perceive_casework') ? 'furniture_perceive_casework' : 'furniture_apply';
        return json({ data: { id: 'msg_receipt_' + serial, sessionID, type: 'user', delivery: 'queue' } });
      }
      if (experimental && operation === '/wait' && request.method === 'POST') {
        if (!session.admitted) return noContent();
        waits++;
        await gate;
        session.ready = true;
        return noContent();
      }
      if (!experimental && operation === '/message?limit=1&order=desc&type=assistant') {
        if (!session.ready) return json({ data: [], cursor: {} });
        const assistant = {
          id: 'msg_assistant_' + sessionID, type: 'assistant', model: { providerID: 'opencode', id: session.model },
          time: { completed: Date.now() },
        };
        const operation = session.operation === 'furniture_perceive_casework' ? {
          name: session.operation, arguments: { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], accessories: [],
            blocks: [{ id: 'casework', name: 'Шкаф', kind: 'cabinet', bbox: [8, 6, 112, 115],
              dimensions: { widthMm: 660, heightMm: 760, depthMm: 420 },
              faces: [{ kind: 'door', bbox: [8, 6, 112, 115], count: 2, repeat: 'x' }],
            }],
          },
        } : { name: 'furniture_apply', arguments: { text: 'Построил шкаф.', modules: [
          { id: 'fixture', name: 'Шкаф', width: 600, height: 720, depth: 400, shelves: 1 },
        ] } };
        return json({ data: [session.rejectedStatus ? { ...assistant, finish: 'error', content: [],
          error: { type: 'provider.free-limit', status: session.rejectedStatus, message: sensitive },
        } : { ...assistant, finish: 'stop', content: [{ type: 'text', text: JSON.stringify(operation) }] }], cursor: {} });
      }
      if (!experimental && operation === '' && request.method === 'DELETE') {
        sessions.delete(sessionID);
        return noContent();
      }
      if (!experimental && operation === '/interrupt' && request.method === 'POST') return json({ interrupted: true });
      return json({ error: 'not found' }, 404);
    });
    await new Promise<void>((resolve, reject) => { native.once('error', reject).listen(0, '127.0.0.1', resolve); });
    const address = native.address();
    if (!address || typeof address === 'string') throw Error('Loopback fixture has no TCP address.');
    const origin = 'http://127.0.0.1:' + address.port;
    const localFetch = globalThis.fetch;
    vi.stubEnv('PERO_OPENCODE_URL', origin);
    vi.stubEnv('PERO_OPENCODE_PASSWORD', nativePassword);
    vi.stubEnv('PERO_OPENCODE_PROTOCOL', undefined);
    vi.stubEnv('OPENCODE_GO_API_KEY', 'offline-fixture');
    vi.stubEnv('OPENCODE_GO_REASONING_EFFORT', 'high');
    vi.stubEnv('PERO_CAD_VISION_POLICY', 'adaptive');
    vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://opencode.ai/inference/v1/models' || url === 'https://opencode.ai/inference/go/v1/models')
        return Promise.resolve(Response.json({ data: [] }));
      if (url === 'https://opencode.ai/inference/go/openai/v1/chat/completions' && goFixture) {
        const request = JSON.parse(String(init?.body));
        goFixture.requests.push({ effort: request.reasoning_effort, format: request.response_format?.type, tool: request.tool_choice });
        const first = goFixture.requests.length === 1;
        if (!first && goFixture.requests.length !== 2) throw new Error('Unexpected extra Go request.');
        const message = first ? { content: goFixture.rejected } : { tool_calls: [{ id: 'recovery', type: 'function',
          function: { name: 'furniture_perceive_casework', arguments: '{"doors":3}' } }] };
        return Promise.resolve(Response.json({ model: 'glm-5.3-flash', choices: [{ finish_reason: first ? goFixture.finish ?? 'stop' : 'tool_calls',
          message: { role: 'assistant', ...message, reasoning_content: sensitive } }],
          usage: { prompt_tokens: first ? 451 : 652, completion_tokens: first ? 35 : 49 } }));
      }
      if (!url.startsWith(origin + '/')) throw new Error('Unexpected call outside the loopback provider fixture.');
      return localFetch(input, init);
    });

    app = await buildApp({ cfg: {
      postgres: { host: '', port: 0, database: '', user: '', password: '' },
      apiHost: '127.0.0.1', apiPort: 0, publicApiUrl: 'http://localhost', masterKey: 'receipt-integration', opencodeUrl: '',
    }, pool, web: { demoEnabled: false, demoRecipeVersion: 1, staticRoot: 'apps/web/dist', secureCookies: false, invites,
      systemAdministratorOwners: new Set(invites.keys()),
      runtime: {
        plan: async (input) => {
          const injected = injectedPlanningErrors.get(input.text);
          if (injected) throw injected;
          try { return await designWebFurniture(input); }
          catch (error) { planningError = error; throw error; }
        },
        compile: (spec) => compileWebModel(spec), materials: materialOptions, changeMaterial: changeWebMaterial, demo: demoWebSpec,
        listModels: async () => ({ defaultId: modelId, models: [
          ...[modelId, fastModelId].map(id => ({ id, name: 'Проверочный HTTP', provider: 'opencode' as const, free: true, vision: true, available: true })),
          { id: goModelId, name: 'Проверочный Go', provider: 'opencode-go', free: false, vision: true, available: true },
        ] }),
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
      throw Error(`Receipt did not reach the expected state (native requests: ${prompts} prompts, ${waits} waits).`);
    }
    expect((await get('/healthz')).json()).toEqual({ ok: true, service: 'bazis-ai-api' });
    expect(prompts).toBe(0);
    const held = deferred();
    gate = held.pending;
    let completedTurn: string;
    try {
      completedTurn = await submit('Собери шкаф 600 × 720 × 400 мм. ' + sensitive);
      const pending = await waitReceipt(completedTurn, receipt => receipt.calls.length > 0 && waits === 1);
      expect(pending).toMatchObject({ status: 'running', calls: [{ status: 'running', providerId: 'opencode', modelId: nativeModel }] });
      expect((await get(`${project}/turns/${completedTurn}/receipt`)).statusCode).toBe(401);
      expect((await get(`${project}/turns/${completedTurn}/receipt`, foreign)).statusCode).toBe(404);
    } finally {
      held.release();
      gate = undefined;
    }
    const accepted = await waitReceipt(completedTurn!, receipt => receipt.status === 'ready');
    expect(prompts).toBe(1);
    expect(accepted).toMatchObject({ turnId: completedTurn, calls: [{ providerId: 'opencode', modelId: nativeModel, operation: 'furniture_apply',
      stage: 'planning', status: 'completed', validation: 'command-validated', startedAt: expect.any(String), finishedAt: expect.any(String) }] });
    const { revisions } = (await get(project, owner)).json().project;
    expect(revisions).toHaveLength(1);
    const archivePath = `${project}/revisions/${revisions[0].id}/bazis`;
    const archive = await get(archivePath, owner);
    expect(archive.statusCode).toBe(200);
    expect(archive.rawPayload).toEqual(Buffer.from('BZ85local-receipt-fixture'));

    rejectedStatus = 429;
    const failed = await waitReceipt(await submit('Измени отделку корпуса на белый матовый цвет.'), receipt => receipt.status === 'failed');
    expect(failed.calls).toMatchObject([{ status: 'failed', errorCode: 'PROVIDER_RATE_LIMIT' }]);
    expect(prompts).toBe(2);
    expect((await get(project, owner)).json().project.revisions.map((revision: { id: string }) => revision.id))
      .toEqual([revisions[0].id]);
    const archivedAgain = await get(archivePath, owner);
    expect(archivedAgain.statusCode).toBe(200);
    expect(archivedAgain.rawPayload).toEqual(archive.rawPayload);
    const persisted = await pool.query(
      'SELECT turn_id, status, validation, error_code FROM web_model_receipts WHERE turn_id = ANY($1::uuid[]) ORDER BY started_at',
      [[completedTurn, failed.turnId]],
    );
    expect(persisted.rows).toEqual([
      { turn_id: completedTurn, status: 'completed', validation: 'command-validated', error_code: null },
      { turn_id: failed.turnId, status: 'failed', validation: null, error_code: 'PROVIDER_RATE_LIMIT' },
    ]);
    const outcomes = (await get(status, owner)).json();
    expect(outcomes).toMatchObject({ lastSuccess: { turnId: completedTurn, validation: 'command-validated' },
      lastError: { turnId: failed.turnId, errorCode: 'PROVIDER_RATE_LIMIT' } });
    expect((await get(status, foreign)).json()).toEqual({ lastSuccess: null, lastError: null });
    expect((await get(status)).statusCode).toBe(401);
    expect(JSON.stringify([accepted, failed, outcomes])).not.toContain(sensitive);

    const edit = await submit('Увеличь ширину до 800 мм и добавь вторую полку.');
    const executed = await waitReceipt(edit, receipt => receipt.status === 'ready');
    expect(executed).toEqual({ turnId: edit, status: 'ready', execution: 'local-parameters', calls: [] });
    expect(prompts).toBe(2);
    expect((await get(`${project}/turns/${edit}/receipt`, foreign)).statusCode).toBe(404);
    const updated = (await get(project, owner)).json().project;
    expect(updated.revisions).toHaveLength(2);
    const latest = updated.messages.find((message: {id: string}) => message.id === edit + '-reply');
    expect(latest).toMatchObject({ execution: 'local-parameters', text: expect.stringContaining('800 мм') });
    expect(latest).not.toHaveProperty('modelName');
    expect(latest).not.toHaveProperty('modelId');
    const current = await pool.query('SELECT spec FROM web_revisions WHERE id=$1', [latest.revisionId]);
    expect(current.rows[0].spec.modules[0]).toMatchObject({ width: 800, shelves: 2 });
    expect((await get(archivePath, owner)).rawPayload).toEqual(archive.rawPayload);
  });

  it('публикует быстрый корпус по PNG через реально вызванный инструмент V2', async () => {
    rejectedStatus = undefined;
    planningError = undefined;
    const before = prompts;
    const login = await app.inject({ method: 'POST', url: '/api/web/session', payload: { token: 'owner-fixture' } });
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const opened = await app.inject({ method: 'POST', url: '/api/web/projects', headers: { cookie }, payload: { name: 'Быстрый корпус' } });
    const project = '/api/web/projects/' + opened.json().project.id;
    const boundary = 'receipt-fast-' + randomUUID();
    const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="text"\r\n\r\n` +
      'Спроектируй шкаф 660 × 760 × 420 мм по приложенному изображению. Всего 1 внутренняя полка.\r\n' +
      `--${boundary}\r\nContent-Disposition: form-data; name="modelId"\r\n\r\n${fastModelId}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="images"; filename="view-render.png"\r\nContent-Type: image/png\r\n\r\n`),
      fixturePng, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    const submitted = await app.inject({ method: 'POST', url: project + '/messages', payload, headers: { cookie,
      'idempotency-key': randomUUID(), 'content-type': `multipart/form-data; boundary=${boundary}` } });
    expect(submitted.statusCode).toBe(202);
    const turnId = submitted.json().turn.id;
    const url = `${project}/turns/${turnId}/receipt`;
    const receipt = await vi.waitFor(async () => {
      const value = (await app.inject({ method: 'GET', url, headers: { cookie } })).json();
      if (value.status === 'failed') return value;
      expect(value.status).toBe('ready');
      return value;
    }, { timeout: 8000, interval: 25 });
    if (receipt.status === 'failed') {
      const failed = (await app.inject({ method: 'GET', url: project, headers: { cookie } })).json().project.error;
      throw Error(`Быстрый тестовый ход завершился ошибкой: ${failed}. Квитанция: ${JSON.stringify(receipt)}.`, { cause: planningError });
    }
    expect(receipt).toMatchObject({ turnId, execution: 'fast-casework', calls: [{ status: 'completed', validation: 'command-validated',
      operation: 'furniture_perceive_casework', stage: 'reference', providerId: 'opencode', modelId: fastNativeModel }] });
    expect(receipt.calls).toHaveLength(1);
    expect(prompts - before).toBe(1);
    const saved = await pool.query('SELECT spec,glb,b3d FROM web_revisions WHERE turn_id=$1', [turnId]);
    expect(saved.rows[0].spec.modules[0]).toMatchObject({ width: 660, height: 760, depth: 420, doors: 2, shelves: 1 });
    expect(saved.rows[0].glb.subarray(0, 4).toString('ascii')).toBe('glTF');
    expect(saved.rows[0].b3d.toString('ascii')).toBe('BZ85local-receipt-fixture');
  });

  it('записывает только числовую телеметрию и валидированное имя операции в квитанцию Go', async () => {
    const store = new WebStore(pool);
    const ownerKey = 'employee:receipt-owner';
    const projectId = await store.createProject(ownerKey, 'Числовая квитанция');
    const createdAt = new Date();
    const leaseUntil = new Date(createdAt.valueOf() + 60_000);
    const job: Job = { id: randomUUID(), project_id: projectId, lease_token: randomUUID(), lease_until: leaseUntil,
      created_at: createdAt, attempts: 1,
      request: { kind: 'chat', text: sensitive, modelId: 'opencode-go/glm-5.3-flash', referenceMode: 'with-references' },
    };
    await pool.query(`INSERT INTO web_turns (id,project_id,request_key,request_hash,request,status,lease_token,lease_until)
      VALUES ($1,$2,$3,$4,$5,'running',$6,$7)`, [job.id, projectId, randomUUID(), digest(sensitive), job.request, job.lease_token, leaseUntil]);
    const call = { id: randomUUID(), providerId: 'opencode-go' as const, modelId: 'glm-5.3-flash', stage: 'reference' as const,
      status: 'running' as const, startedAt: createdAt.toISOString() };
    await store.writeProviderReceipt(job, call);
    const metrics = { operation: 'furniture_perceive_casework', durationMs: 7906,
      usage: { promptTokens: 4852, completionTokens: 938, reasoningTokens: 223, cachedTokens: 0 } };
    const finishedAt = new Date(createdAt.valueOf() + metrics.durationMs).toISOString();
    await expect(store.writeProviderReceipt(job, { ...call, ...metrics, status: 'completed', validation: 'response-completed', finishedAt }))
      .rejects.toMatchObject({ code: '23514' });
    await expect(store.writeProviderReceipt(job, { ...call, status: 'failed', errorCode: 'PROVIDER_AUTH', finishedAt,
      attemptedOperation: metrics.operation, rejectionKind: 'invalid-observation' })).rejects.toMatchObject({ code: '23514' });
    await store.writeProviderReceipt(job, { ...call, ...metrics, status: 'completed', validation: 'command-validated', finishedAt });
    const login = await app.inject({ method: 'POST', url: '/api/web/session', payload: { token: 'owner-fixture' } });
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const response = await app.inject({ method: 'GET', url: `/api/web/projects/${projectId}/turns/${job.id}/receipt`, headers: { cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ turnId: job.id, status: 'running', calls: [
      { ...call, ...metrics, status: 'completed', validation: 'command-validated', finishedAt },
    ] });
    expect(response.body).not.toContain(sensitive);
  });

  it.each([
    { label: 'ошибка числа', rejected: '{"doors":2}', rejectionKind: 'count-mismatch', schemaPath: 'doors' },
    { label: 'битый JSON', rejected: '{"doors":' + sensitive, rejectionKind: 'invalid-json', schemaPath: undefined },
    { label: 'обрыв по длине', rejected: '{"doors":' + sensitive, finish: 'length' as const, rejectionKind: undefined, schemaPath: undefined },
  ])('сохраняет max и диагностику после восстановленного хода Go ($label)', async ({ rejected, finish, rejectionKind, schemaPath }) => {
    const fixture = { rejected, finish, requests: [] };
    goFixture = fixture;
    try {
      const login = await app.inject({ method: 'POST', url: '/api/web/session', payload: { token: 'owner-fixture' } });
      const cookie = String(login.headers['set-cookie']).split(';')[0];
      const opened = await app.inject({ method: 'POST', url: '/api/web/projects', headers: { cookie }, payload: { name: 'Квитанция по эскизу' } });
      const project = '/api/web/projects/' + opened.json().project.id;
      const boundary = 'receipt-compact-' + randomUUID();
      const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="text"\r\n\r\n` +
        'Спроектируй один шкаф с распашными створками по фасадному чертежу. Ширина 600, высота 720 и глубина 400 мм.\r\n' +
        `--${boundary}\r\nContent-Disposition: form-data; name="modelId"\r\n\r\n${goModelId}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="images"; filename="facade-sketch.png"\r\nContent-Type: image/png\r\n\r\n`),
      wardrobeSketch(3), Buffer.from(`\r\n--${boundary}--\r\n`)]);
      const headers = { cookie, 'idempotency-key': randomUUID(), 'content-type': `multipart/form-data; boundary=${boundary}` };
      const submit = () => app.inject({ method: 'POST', url: project + '/messages', payload, headers });
      const submitted = await submit();
      expect(submitted.statusCode).toBe(202);
      const turnId = submitted.json().turn.id;
      const url = `${project}/turns/${turnId}/receipt`;
      const get = () => app.inject({ method: 'GET', url, headers: { cookie } });
      const response = await vi.waitFor(async () => {
        const response = await get();
        expect(response.statusCode).toBe(200);
        expect(['ready', 'failed', 'clarify']).toContain(response.json().status);
        return response;
      }, { timeout: 8000, interval: 25 });
      const operation = 'furniture_perceive_casework';
      const errorCode = finish === 'length' ? 'PROVIDER_OUTPUT_LIMIT' : 'MODEL_INVALID';
      expect(response.json()).toMatchObject({ turnId, status: 'ready', calls: [
        { status: 'failed', errorCode, stage: 'reference', ...(rejectionKind && { attemptedOperation: operation, rejectionKind }),
          reasoningEffort: 'max', startedAt: expect.any(String), finishedAt: expect.any(String), durationMs: expect.any(Number),
          usage: { promptTokens: 451, completionTokens: 35 } },
        { status: 'completed', validation: 'command-validated', stage: 'reference', operation, reasoningEffort: 'max',
          startedAt: expect.any(String), finishedAt: expect.any(String), durationMs: expect.any(Number),
          usage: { promptTokens: 652, completionTokens: 49 } },
      ] });
      const [failed, accepted] = response.json().calls;
      expect(failed.schemaPath).toBe(schemaPath);
      expect(failed).not.toHaveProperty('operation');
      expect(accepted).not.toHaveProperty('attemptedOperation');
      expect(response.body).not.toContain(sensitive);
      const stored = await pool.query('SELECT * FROM web_model_receipts WHERE turn_id=$1 ORDER BY started_at,id', [turnId]);
      expect(stored.rows).toMatchObject([
        { id: failed.id, reasoning_effort: 'max', attempted_operation: rejectionKind ? operation : null, rejection_kind: rejectionKind ?? null, schema_path: schemaPath ?? null },
        { id: accepted.id, reasoning_effort: 'max', operation, attempted_operation: null, rejection_kind: null, schema_path: null },
      ]);
      const revision = await pool.query('SELECT spec FROM web_revisions WHERE turn_id=$1', [turnId]);
      expect(revision.rows).toHaveLength(1);
      expect(revision.rows[0].spec.modules[0]).toMatchObject({ doors: 3 });
      expect((await submit()).json().turn.id).toBe(turnId);
      expect((await get()).json().calls).toEqual(response.json().calls);
      expect(fixture.requests).toEqual([{ effort: 'max', format: 'json_object', tool: 'auto' },
        { effort: 'max', format: undefined, tool: { type: 'function', function: { name: operation } } }]);
    } finally { goFixture = undefined; }
  });

  it('принимает для повтора только квитанцию GLM с проверенной операцией после начала текущей генерации', async () => {
    const store=new WebStore(pool);
    const projectId=await store.createProject('employee:receipt-owner','Квитанция повторного построения');
    const createdAt=new Date(), leaseUntil=new Date(createdAt.valueOf()+60_000);
    const request={kind:'chat' as const,text:'Сверьте исходный эскиз.',retryGeneration:4,releaseVerification:'e'.repeat(64)};
    const job:Job={id:randomUUID(),project_id:projectId,lease_token:randomUUID(),lease_until:leaseUntil,created_at:createdAt,
      attempts:1,request};
    await pool.query(`INSERT INTO web_turns (id,project_id,request_key,request_hash,request,status,lease_token,lease_until)
      VALUES ($1,$2,$3,$4,$5,'running',$6,$7)`,[job.id,projectId,randomUUID(),digest(job.request.text),
      {...job.request,retryStartedAt:createdAt.toISOString()},job.lease_token,leaseUntil]);
    async function record(startedAt:Date, providerId:'opencode-go'|'opencode', modelId:string,
      validation:'response-completed'|'command-validated', operation?:string) {
      const call={id:randomUUID(),providerId,modelId,stage:'reference' as const,startedAt:startedAt.toISOString()};
      await store.writeProviderReceipt(job,{...call,status:'running'});
      await store.writeProviderReceipt(job,{...call,status:'completed',validation,operation,finishedAt:new Date().toISOString()});
    }
    await record(new Date(createdAt.valueOf()-1000),'opencode-go','glm-5.3-flash','command-validated','furniture_perceive_casework');
    await record(createdAt,'opencode','glm-5.3-flash','command-validated','furniture_perceive_casework');
    await record(createdAt,'opencode-go','another-model','command-validated','furniture_perceive_casework');
    await record(createdAt,'opencode-go','glm-5.3-flash','response-completed');
    await record(createdAt,'opencode-go','glm-5.3-flash','command-validated');
    expect(await store.hasReleaseGlmReceipt(job)).toBe(false);
    await record(createdAt,'opencode-go','glm-5.3-flash','command-validated','furniture_perceive_casework');
    expect(await store.hasReleaseGlmReceipt(job)).toBe(true);
    expect(await store.hasReleaseGlmReceipt({...job,lease_token:randomUUID()})).toBe(false);
    expect(await store.hasReleaseGlmReceipt({...job,request:{...request,retryGeneration:3}})).toBe(false);
    expect(await store.hasReleaseGlmReceipt({...job,request:{...request,releaseVerification:'f'.repeat(64)}})).toBe(false);
  });

  it('сохраняет категорию и известное CAD-поле ошибки схемы без сообщения, значений и трассировки', async () => {
    const secret = 'CAD-PRIVATE-TEST-VALUE';
    const privatePath = 'C:\\private\\fixture\\casework.ts';
    const options = { errorMap: () => ({ message: secret + ' ' + privatePath }) };
    const cad = { name: 'Корпус', blocks: [{ id: 'cabinet', name: 'Корпус', width: 600, height: 240, depth: 350,
      bays: Array.from({ length: 3 }, (_, bay) => ({ id: `b${bay + 1}`, name: 'Отсек', width: 200,
        zones: Array.from({ length: 3 }, (_, zone) => ({ id: `z${zone + 1}`, name: 'Ярус', height: 80 })) })) }] };
    const bay = cad.blocks[0].bays[2];
    const invalidRow = storageCompositionSchema.safeParse({ ...cad, blocks: [{ ...cad.blocks[0],
      bays: [...cad.blocks[0].bays.slice(0, 2), { ...bay,
        zones: [...bay.zones.slice(0, 2), { ...bay.zones[2], front: { kind: 'fixed', fixedHeights: [80, 0] } }],
      }],
    }] }, options);
    const invalidWidth = storageCompositionSchema.safeParse({ ...cad, blocks: [{ ...cad.blocks[0], width: 73 }] }, options);
    const dynamicKey = 'PRIVATE-CAD-TEST-KEY';
    const unknownField = z.object({ blocks: z.array(z.record(z.number())) })
      .safeParse({ blocks: [{ [dynamicKey]: secret }] }, options);
    if (invalidRow.success || invalidWidth.success || unknownField.success) throw Error('Invalid fixture passed.');
    expect(invalidRow.error.issues[0]).toMatchObject({ code: 'too_small', path: ['blocks', 0, 'bays', 2, 'zones', 2, 'front', 'fixedHeights', 1] });
    expect(invalidRow.error.message).toContain(secret);

    const login = await app.inject({ method: 'POST', url: '/api/web/session', payload: { token: 'owner-fixture' } });
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const opened = await app.inject({ method: 'POST', url: '/api/web/projects', headers: { cookie }, payload: { name: 'Проверка диагностики CAD' } });
    const project = '/api/web/projects/' + opened.json().project.id;
    const fallback = 'Построение остановилось при разборе задания. Исходные данные сохранены.';
    const before = prompts;
    for (const example of [
      { name: 'Фасадный ряд', error: invalidRow.error, issue: 'schema-too-small', field: 'blocks.0.bays.2.zones.2.front.fixedHeights.1',
        message: 'Не удалось согласовать высоты фасадного ряда. Проверьте высоту отсека и отметки стыков фасадов.' },
      { name: 'Размерная цепочка', error: invalidWidth.error, issue: 'schema-too-small', field: 'blocks.0.width',
        message: 'Не удалось согласовать размерную цепочку. Проверьте габариты корпуса и размеры его секций.' },
      { name: 'Неизвестный ключ', error: unknownField.error, issue: 'schema-invalid-type', message: fallback },
      { name: 'Неизвестный сбой', error: new Error(secret + ' ' + privatePath), message: fallback },
    ]) {
      const text = 'Проверьте проект. ' + example.name;
      injectedPlanningErrors.set(text, example.error);
      try {
        const submitted = await app.inject({ method: 'POST', url: project + '/messages',
          headers: { cookie, 'idempotency-key': randomUUID() }, payload: { text, modelId } });
        expect(submitted.statusCode).toBe(202);
        const turnId = submitted.json().turn.id;
        const persisted = await vi.waitFor(async () => {
          const { rows: [row] } = await pool.query('SELECT status, request, error, reply_text FROM web_turns WHERE id=$1', [turnId]);
          expect(row?.status).toBe('failed');
          return row;
        }, { timeout: 5000, interval: 25 });
        expect(persisted.error).toBe(example.message);
        expect(persisted.reply_text).toBeNull();
        expect(persisted.request.failure).toEqual({ code: 'PLANNING_FAILED', stage: 'planning', retryable: true, completedStages: ['context'],
          ...(example.issue && { issue: example.issue }), ...(example.field && { field: example.field }) });
        const response = await app.inject({ method: 'GET', url: project, headers: { cookie } });
        expect(response.statusCode).toBe(200);
        expect(response.json().project.error).toBe(example.message);
        expect(response.json().project.revisions).toEqual([]);
        for (const evidence of [secret, dynamicKey, privatePath].map(value => JSON.stringify(value).slice(1, -1))) {
          expect(JSON.stringify(persisted)).not.toContain(evidence);
          expect(response.body).not.toContain(evidence);
        }
      } finally {
        injectedPlanningErrors.delete(text);
      }
    }
    expect(prompts).toBe(before);
  });
});
