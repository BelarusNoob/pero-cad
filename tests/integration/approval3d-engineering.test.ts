import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '@bazis/storage';
import { changeWebMaterial, compileWebModel, demoWebSpec, materialOptions } from '@bazis/web-model';
import { buildApp } from '../../apps/api/src/app.js';
import { b3dExport } from '../../apps/api/src/web/export.js';
import { digest } from '../../apps/api/src/web/storage.js';
import type { WebRuntime } from '../../apps/api/src/web/types.js';
import type { callModel } from '../../packages/web-model/src/go.js';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const executable = process.env.BAZIS_B3D_EXPORTER;
const spec = {
  name: 'Тумба', size: [600, 750, 450],
  cabinets: [{ id: 'unit', sections: [{ rows: [{ kind: 'drawer', count: 2 }] }] }],
};

describe.skipIf(!database)('Инженерные решения редакции через HTTP и PostgreSQL', () => {
  const schema = 'approval3d_engineering_' + randomUUID().replaceAll('-', '');
  const invites = new Map<string, string>();
  const inbox = new Map<string, string>();
  const invoke = vi.fn<typeof callModel>();
  const exportB3d = vi.fn<WebRuntime['exportB3d']>();
  let created = false;
  let admin: pg.Pool;
  let pool: pg.Pool;
  let app: FastifyInstance;
  let origin: string;

  beforeEach(() => {
    exportB3d.mockReset().mockRejectedValue(new Error('private exporter stderr'));
    vi.stubEnv('PERO_APPROVAL3D_COMPACT', '');
    invoke.mockReset().mockResolvedValue({ role: 'assistant', content: JSON.stringify({ spec }) });
  });

  beforeAll(async () => {
    vi.stubEnv('PERO_CONSTRUCTION_INDEX', '');
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},pg_catalog` });
    expect((await pool.query('SELECT current_schema() AS name')).rows[0].name).toBe(schema);
    await migrate(pool, fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url)));
    app = await buildApp({
      pool,
      cfg: {
        postgres: { host: '', port: 0, database: '', user: '', password: '' },
        apiHost: '127.0.0.1', apiPort: 0, masterKey: 'integration', opencodeUrl: '', publicApiUrl: 'https://cad.example.test',
      },
      web: {
        demoEnabled: true, demoRecipeVersion: 1, staticRoot: 'apps/web/dist', secureCookies: true,
        invites, callPlannerModel: invoke,
        publicOrigin: 'https://cad.example.test',
        sendConfirmation: async (email, link) => { inbox.set(email, link); },
        runtime: {
          demo: demoWebSpec, compile: compileWebModel, materials: materialOptions, changeMaterial: changeWebMaterial,
          listModels: async () => ({ defaultId: '', models: [] }),
          applyPartDecor: () => { throw new Error('Согласование не меняет декоры архива.'); },
          plan: async () => { throw new Error('Согласование не требует планировщика архива.'); },
          exportB3d,
        },
      },
    });
    origin = await app.listen({ host: '127.0.0.1', port: 0 });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    try {
      await app?.close();
    } finally {
      try {
        await pool?.end();
      } finally {
        if (created) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
        await admin?.end();
      }
    }
  });

  function request(path: string, cookie?: string, body?: object, key?: string) {
    return fetch(`${origin}/api/web/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(cookie && { cookie }),
        ...(body && { 'Content-Type': 'application/json' }),
        ...(key && { 'Idempotency-Key': key }),
      },
      body: body && JSON.stringify(body),
    });
  }

  async function session(credentials: object) {
    const response = await request('session', undefined, credentials);
    expect(response.status).toBe(200);
    return response.headers.getSetCookie()[0]!.split(';')[0]!;
  }

  async function login() {
    const token = randomUUID();
    invites.set('employee:' + token, digest(token));
    return session({ token });
  }

  async function fixture(cookie?: string) {
    cookie ??= await login();
    const response = await request('approval3d/turn', cookie, { importSpec: spec }, randomUUID());
    expect(response.status).toBe(200);
    const { project } = await response.json();
    const projectPath = 'approval3d/projects/' + project.id;
    const revisionId = project.currentId;
    const path = projectPath + '/revisions/' + revisionId + '/engineering';
    return { cookie, project, projectPath, revisionId, path, measurements: project.revision.actual };
  }

  const empty = { current: null, history: [], releaseAllowed: false };
  const draft = { expectedDecisionId: null, mode: 'parameters', confirmed: false, order: '' };
  const sketch = (path: string) => path.replace(/engineering$/u, 'sketch.b3d');

  it('не отдаёт эскиз B3D при ошибке обратной проверки и не повторяет сборку', async () => {
    const { cookie, projectPath, revisionId } = await fixture();
    expect((await request(projectPath, cookie)).status).toBe(200);
    exportB3d.mockResolvedValueOnce(Buffer.from('BZ85broken'));
    const response = await request(projectPath + '/revisions/' + revisionId + '/sketch.b3d', cookie);
    expect(response.status).toBe(422);
    expect(response.headers.has('content-disposition')).toBe(false);
    expect(await response.json()).toEqual({ error: expect.stringContaining('обратную проверку') });
    expect(exportB3d).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('не строит эскиз B3D по параметрам браузера, повреждённой сцене или чужому заданию', async () => {
    const { cookie, path, revisionId } = await fixture();
    for (const query of ['spec={}', 'recipe={}', 'path=file', 'revisionId=' + randomUUID()]) {
      expect((await request(sketch(path) + '?' + query, cookie)).status).toBe(400);
    }
    await pool.query(`UPDATE cad_approval3d_revisions SET spec = spec || '{"_approvalRequirements":{"width":700}}'
                      WHERE id=$1`, [revisionId]);
    expect((await request(sketch(path), cookie)).status).toBe(422);
    await pool.query(`UPDATE cad_approval3d_revisions SET spec = spec - '_approvalRequirements', scene = '{}'
                      WHERE id=$1`, [revisionId]);
    const response = await request(sketch(path), cookie);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: expect.stringContaining('Сохранённая сцена') });
    expect(exportB3d).not.toHaveBeenCalled();
  });

  it('не выдаёт эскиз B3D сверх лимита и скрывает диагностику недоступного экспортёра', async () => {
    const { cookie, path } = await fixture();
    exportB3d.mockResolvedValueOnce(Buffer.alloc(32 * 1024 * 1024 + 1));
    const tooBig = await request(sketch(path), cookie);
    expect(tooBig.status).toBe(413);
    expect(await tooBig.json()).toEqual({ error: expect.stringContaining('32 МиБ') });
    const unavailable = await request(sketch(path), cookie);
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ error: 'Экспортёр B3D временно недоступен. Повторите скачивание позже.' });
    expect(exportB3d).toHaveBeenCalledTimes(2);
  });

  it.skipIf(!executable)('скачивает эскиз B3D редакции с рамками и ручками до и после быстрого пересчёта', async () => {
    exportB3d.mockImplementation(b3dExport(executable!));
    const cookie = await login();
    const turn = async (body: object) => {
      const response = await request('approval3d/turn', cookie, body, randomUUID());
      expect(response.status).toBe(200);
      return (await response.json()).project;
    };
    const imported = await turn({ importRecipe: {
      kind: 'case', name: 'Тумба', size: [900, 850, 490], handle: 'knob', frame: true, depthToFront: true, top: 'overhang',
      bands: [{ weight: 1, columns: [{ weight: 1, type: 'drawers', count: 3 }] }],
    } });
    const resized = await turn({
      projectId: imported.id, baseRevisionId: imported.currentId, quick: true,
      requirements: { width: 1020, height: 860, depth: 550, drawers: 3, handles: 3, drawerRows: [1, 1, 1] },
    });
    expect(resized.revision).toMatchObject({ quick: true, actual: { width: 1020, depth: 550 } });
    expect(imported.revision.actual).toMatchObject({ width: 900, depth: 518 });
    const projectPath = 'approval3d/projects/' + imported.id;
    const base = projectPath + '/revisions/';
    const saved = await (await request(base + imported.currentId + '/engineering', cookie, draft, randomUUID())).json();
    const download = async (revisionId: string, number: number) => {
      const response = await request(base + revisionId + '/sketch.b3d', cookie);
      expect(response.status).toBe(200);
      const bytes = Buffer.from(await response.arrayBuffer());
      const header = (name: string) => response.headers.get(name);
      expect(bytes.subarray(0, 4).toString()).toBe('BZ85');
      expect(header('Content-Type')).toBe('application/octet-stream');
      expect(header('Cache-Control')).toBe('no-store');
      expect(header('Content-Disposition')).toBe(`attachment; filename="SKETCH-rev-${number}.b3d"; filename*=UTF-8''` +
        encodeURIComponent(`ЭСКИЗ-редакция-${number}.b3d`));
      expect(header('X-Pero-Sketch-Kind')).toBe('approval-sketch');
      expect(header('X-Pero-Sketch-Revision')).toBe(revisionId);
      expect(header('X-Pero-Sketch-Parts')).toBe('42');
      expect(header('X-Pero-Sketch-Motions')).toBe('3');
      expect(header('X-Pero-Sketch-Warnings')).toBe('incomplete=0,radii=0,extruded=0,turned=3');
      expect(header('X-Pero-Sketch-Sha256')).toBe(createHash('sha256').update(bytes).digest('hex'));
      return bytes;
    };
    const latest = await download(resized.currentId, 2);
    const original = await download(imported.currentId, 1);
    expect(latest.equals(original)).toBe(false);
    exportB3d.mockResolvedValueOnce(latest);
    expect((await request(base + imported.currentId + '/sketch.b3d', cookie)).status).toBe(422);
    expect(exportB3d).toHaveBeenCalledTimes(3);
    expect((await (await request(projectPath, cookie)).json()).project).toEqual(resized);
    expect(await (await request(base + imported.currentId + '/engineering', cookie)).json()).toEqual(saved);
    expect(invoke).not.toHaveBeenCalled();
  });

  it.skipIf(!executable)('не собирает эскиз B3D одновременно повторно и не выдаёт его после выхода из кабинета', async () => {
    const { cookie, path } = await fixture();
    let duplicate: Response | undefined;
    let logout: Response | undefined;
    exportB3d.mockImplementationOnce(async scene => {
      duplicate = await request(sketch(path), cookie);
      logout = await fetch(origin + '/api/web/session', { method: 'DELETE', headers: { cookie } });
      return b3dExport(executable!)(scene);
    });
    const response = await request(sketch(path), cookie);
    expect(duplicate?.status).toBe(409);
    expect(logout?.status).toBe(200);
    expect(response.status).toBe(401);
    expect(response.headers.has('content-disposition')).toBe(false);
    expect(exportB3d).toHaveBeenCalledTimes(1);
  });

  it('начинает с пустой истории и сохраняет незаполненные параметры одним списком вопросов', async () => {
    const { path, cookie, revisionId } = await fixture();
    const start = await request(path, cookie);
    expect(start.status).toBe(200);
    expect(await start.json()).toEqual(empty);
    const response = await request(path, cookie, { ...draft, details: { panels: '  ' } }, randomUUID());
    expect(response.status).toBe(200);
    const saved = await response.json();
    expect(saved.current).toEqual({
      id: expect.any(String), createdAt: expect.any(String), number: 1, revisionId,
      mode: 'parameters', confirmed: false, order: '', details: { panels: '' },
      questions: expect.any(Array),
    });
    expect(saved.current.questions).toHaveLength(7);
    expect(saved).toEqual({ current: saved.current, history: [saved.current], releaseAllowed: false });
    expect(await (await request(path, cookie)).json()).toEqual(saved);
    expect(invoke).not.toHaveBeenCalled();
  });

  const details = {
    panels: 'Боковины 16 мм, кромка 1 мм', hardware: 'Направляющие 400 мм',
    connections: 'Конфирматы 7×50', drilling: 'Два ряда по схеме А',
  };
  const parameters = { ...draft, order: 'Тест А', confirmed: true, details };

  it('подтверждает все четыре группы параметров только с точными замерами закрытого изделия', async () => {
    const { path, cookie, measurements } = await fixture();
    const save = (extra: object) => request(path, cookie, { ...parameters, measurements, ...extra }, randomUUID());
    expect(measurements).toMatchObject({ drawers: 2, doors: 0, drawerDirection: 'front' });
    for (const patch of [
      { width: measurements.width + 0.001 }, { height: 1 }, { depth: 1 }, { drawers: 1 }, { doors: 1 },
      { drawerDirection: 'left' }, { drawerDirection: undefined },
    ]) {
      expect((await save({ measurements: { ...measurements, ...patch } })).status).toBe(422);
    }
    for (const field of Object.keys(details)) {
      expect((await save({ details: { ...details, [field]: '  ' } })).status).toBe(422);
    }
    for (const patch of [{ order: '  ' }, { measurements: undefined }, { details: undefined }]) {
      expect((await save(patch)).status).toBe(422);
    }
    const response = await save({ order: ' Тест А ', comment: '  Проверено  ' });
    expect(response.status).toBe(200);
    const { current, releaseAllowed } = await response.json();
    expect(releaseAllowed).toBe(false);
    expect(current).toMatchObject({
      number: 1, order: 'Тест А', comment: 'Проверено', confirmed: true, measurements, details, questions: [],
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  const referenceSha256 = 'ab'.repeat(32);
  const reference = { ...draft, order: 'Эталон А', confirmed: true, mode: 'reference', referenceSha256 };
  const material = { uid: 23, expected: 'Ясень' };

  it('выдаёт только текущее задание по эталону и не восстанавливает его при повторе запроса после отмены', async () => {
    const { path, cookie, revisionId, measurements } = await fixture();
    const key = randomUUID();
    const approved = { ...reference, measurements, material, comment: 'Сверить фасад' };
    const response = await request(path, cookie, approved, key);
    expect(response.status).toBe(200);
    const { current } = await response.json();
    const job = path + '/' + current.id + '/job';
    const download = await request(job, cookie);
    expect(download.headers.get('cache-control')).toContain('no-store');
    expect(await download.json()).toEqual({
      version: 1, revisionId, decisionId: current.id, confirmed: true, referenceSha256, material,
      dimensions: { width: measurements.width, height: measurements.height, depth: measurements.depth },
    });
    const revoke = { ...reference, confirmed: false, expectedDecisionId: current.id };
    const revoked = await (await request(path, cookie, revoke, randomUUID())).json();
    expect(revoked.current).toMatchObject({ number: 2, confirmed: false, questions: expect.any(Array) });
    expect(revoked.current.questions).toHaveLength(2);
    expect(revoked.history).toEqual([revoked.current, current]);
    expect((await request(job, cookie)).status).toBe(409);
    expect((await request(path + '/' + revoked.current.id + '/job', cookie)).status).toBe(409);
    expect(await (await request(path, cookie, approved, key)).json()).toEqual(revoked);
    expect((await request(job, cookie)).status).toBe(409);
    const next = { ...parameters, measurements, expectedDecisionId: revoked.current.id };
    const changed = await (await request(path, cookie, next, randomUUID())).json();
    expect(changed.history).toEqual([changed.current, revoked.current, current]);
    expect((await request(path + '/' + changed.current.id + '/job', cookie)).status).toBe(409);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('отклоняет чужие поля, файл, отчёт, некорректные типы, хеш и недопустимый UID без сохранения', async () => {
    const { path, cookie, measurements } = await fixture();
    const good = { ...reference, measurements, material };
    expect((await request(path, cookie, good)).status).toBe(400);
    for (const patch of [
      { expectedDecisionId: undefined }, { expectedDecisionId: 'пусто' }, { confirmed: 'true' },
      { order: null }, { order: 'x'.repeat(101) }, { comment: 'x'.repeat(1001) }, { comment: '\0' },
      { mode: 'parameters' }, { details: {} }, { questions: [] }, { releaseAllowed: true },
      { filename: 'test.b3d' }, { bytes: 'AAAA' }, { report: {} }, { candidateSha256: referenceSha256 },
      { material: null }, { material: { ...material, expected: ' ' } }, { material: { ...material, extra: true } },
      { material: { ...material, expected: 'y'.repeat(241) } }, { measurements: null },
      { measurements: { ...measurements, note: 'лишнее' } }, { measurements: { ...measurements, doors: '0' } },
      ...[0, -1, 1.5, '7', 2 ** 53].map(uid => ({ material: { ...material, uid } })),
      ...[null, 'a', 'G'.repeat(64), referenceSha256.toUpperCase()].map(hash => ({ referenceSha256: hash })),
    ]) {
      expect((await request(path, cookie, { ...good, ...patch }, randomUUID())).status).toBe(400);
    }
    for (const extra of [{ referenceSha256 }, { material }, { details: { panels: 'x'.repeat(1201) } },
      { details: { unknown: 'лишнее' } }, { details: { panels: null } }]) {
      expect((await request(path, cookie, { ...draft, ...extra }, randomUUID())).status).toBe(400);
    }
    expect((await request(path, cookie, { ...good, referenceSha256: undefined }, randomUUID())).status).toBe(422);
    expect((await request(path, cookie, { ...draft, measurements: { ...measurements, doors: 1 } }, randomUUID())).status).toBe(422);
    expect(await (await request(path, cookie)).json()).toEqual(empty);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('отклоняет повторные ключи JSON и дробный UID, округляемый в целое при разборе JSON', async () => {
    const { path, cookie, measurements } = await fixture();
    const body = JSON.stringify({ ...reference, measurements, material });
    for (const raw of [
      body.replace('"confirmed":true', '"confirmed":false,"confirmed":true'),
      body.replace('"uid":23', '"uid":1,"uid":23'),
      body.replace('"uid":23', '"uid":23.0000000000000000001'),
    ]) {
      const response = await fetch(origin + '/api/web/' + path, {
        method: 'POST', headers: { cookie, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }, body: raw,
      });
      expect(response.status).toBe(400);
    }
    expect(await (await request(path, cookie)).json()).toEqual(empty);
  });

  it('проверяет владельца, проект, редакцию и решение для всей истории и задания', async () => {
    const email = 'master@engineering.example.test';
    const password = 'Подтверждение редакции мастером';
    expect((await request('registration', undefined, { email, organizationName: 'Мебель' })).status).toBe(202);
    const token = new URLSearchParams(new URL(inbox.get(email)!).hash.slice(1)).get('confirm-email');
    expect((await request('registration/confirm', undefined, { token, password })).status).toBe(200);
    const master = await session({ email, password });
    const worker = 'assembler@engineering.example.test';
    const temporaryPassword = 'Временный пароль сборщика';
    expect((await request('assemblers', master, { email: worker, temporaryPassword })).status).toBe(201);
    const assembler = await session({ email: worker, password: temporaryPassword });
    const { path, project, revisionId, measurements } = await fixture(master);
    const second = await fixture(master);
    const approved = { ...reference, measurements };
    const saved = await (await request(path, master, approved, randomUUID())).json();
    const job = '/' + saved.current.id + '/job';
    for (const [url, cookie, status] of [
      [path, undefined, 401], [path, 'pero_web_demo=1', 403], [path, assembler, 403], [path, await login(), 404],
      [path.replace(project.id, second.project.id), master, 404], [path.replace(revisionId, second.revisionId), master, 404],
      [path.replace(project.id, 'abc'), master, 404], [path.replace(revisionId, 'abc'), master, 404],
    ] as const) {
      expect((await request(url, cookie)).status).toBe(status);
      expect((await request(url, cookie, approved, randomUUID())).status).toBe(status);
      expect((await request(url + job, cookie)).status).toBe(status);
      expect((await request(sketch(url), cookie)).status).toBe(status);
    }
    expect(exportB3d).not.toHaveBeenCalled();
    expect((await request(path + '/abc/job', master)).status).toBe(404);
    expect((await request(path + '/' + randomUUID() + '/job', master)).status).toBe(409);
    expect((await request(second.path + job, master)).status).toBe(409);
    expect(await (await request(path, master)).json()).toEqual(saved);
  });

  it('оставляет инженерные данные вне гостевой ссылки, правки ИИ и следующей редакции', async () => {
    const { cookie, project, projectPath, path, revisionId, measurements } = await fixture();
    const publish = await request(projectPath + '/share', cookie, { revisionId });
    const { token } = await publish.json();
    const headers = { 'X-Pero-Approval-Token': token };
    const guest = () => fetch(origin + '/api/web/approval3d/guest', { headers });
    const before = await guest();
    expect(before.status).toBe(200);
    const snapshot = await before.json();
    const approved = { ...reference, measurements, comment: 'Служебное решение', material };
    const saved = await (await request(path, cookie, approved, randomUUID())).json();
    const job = path + '/' + saved.current.id + '/job';
    expect(invoke).not.toHaveBeenCalled();
    for (const url of [path, job, sketch(path)]) {
      expect((await fetch(origin + '/api/web/' + url, { headers })).status).toBe(401);
    }
    const unauthorized = await fetch(origin + '/api/web/' + path, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify(approved),
    });
    expect(unauthorized.status).toBe(401);
    const partId = project.revision.scene.parts[0].id;
    invoke.mockResolvedValueOnce({
      role: 'assistant', content: JSON.stringify({ overrides: { [partId]: { material: 'black' } } }),
    });
    const edit = await request('approval3d/turn', cookie, {
      projectId: project.id, baseRevisionId: revisionId, instruction: 'Измени отделку первой детали',
    }, randomUUID());
    expect(edit.status).toBe(200);
    const { project: next } = await edit.json();
    expect(invoke).toHaveBeenCalledTimes(1);
    const after = await (await guest()).json();
    expect(after).toEqual(snapshot);
    for (const json of [after, next, invoke.mock.calls[0][0].messages]) {
      for (const secret of [reference.order, referenceSha256, approved.comment, saved.current.id])
        expect(JSON.stringify(json)).not.toContain(secret);
    }
    expect(await (await request(path.replace(revisionId, next.currentId), cookie)).json()).toEqual(empty);
    expect(await (await request(path, cookie)).json()).toEqual(saved);
    expect((await request(job, cookie)).status).toBe(200);
  });

  it('различает повтор запроса, смену данных под тем же ключом и конкурентную запись', async () => {
    const { path, cookie } = await fixture();
    const key = randomUUID();
    const [a, b] = await Promise.all([
      request(path, cookie, { ...draft, order: ' А ', details }, key),
      request(path, cookie, { order: 'А', details: Object.fromEntries(Object.entries(details).reverse()),
        mode: draft.mode, confirmed: false, expectedDecisionId: null }, key),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const first = await a.json();
    expect(await b.json()).toEqual(first);
    expect(first.history).toHaveLength(1);
    expect((await request(path, cookie, { ...draft, order: 'Б', details }, key)).status).toBe(409);
    expect((await request((await fixture(cookie)).path, cookie, { ...draft, order: 'А', details }, key)).status).toBe(409);
    const save = (order: string) => request(path, cookie, { ...draft, order, expectedDecisionId: first.current.id }, randomUUID());
    const results = await Promise.all([save('Б'), save('В')]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const state = await (await request(path, cookie)).json();
    expect(state.history).toEqual([state.current, first.current]);
    expect(state.current.number).toBe(2);
    expect(await results.find(r => r.status === 200)!.json()).toEqual(state);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('не сохраняет при приостановке записи и разрешает повтор после снятия запрета', async () => {
    const { path, cookie } = await fixture();
    const key = randomUUID();
    await pool.query('UPDATE web_release_gate SET paused=true WHERE singleton');
    try {
      expect((await request(path, cookie, draft, key)).status).toBe(503);
    } finally {
      await pool.query('UPDATE web_release_gate SET paused=false WHERE singleton');
    }
    expect(await (await request(path, cookie)).json()).toEqual(empty);
    expect((await request(path, cookie, draft, key)).status).toBe(200);
  });

  it('не принимает направление при нуле ящиков и не подставляет замену материала при её отсутствии', async () => {
    const cookie = await login();
    const importSpec = {
      ...spec, size: [600.125, 750.25, 450.5], cabinets: [{ id: 'unit', sections: [{ rows: [{ kind: 'door', hinge: 'pair' }] }] }],
    };
    const response = await request('approval3d/turn', cookie, { importSpec }, randomUUID());
    expect(response.status).toBe(200);
    const { project } = await response.json();
    const revisionId = project.currentId;
    const path = 'approval3d/projects/' + project.id + '/revisions/' + revisionId + '/engineering';
    const measurements = project.revision.actual;
    expect(measurements).toMatchObject({ drawers: 0, doors: 2 });
    expect(measurements).not.toHaveProperty('drawerDirection');
    const invalid = { ...reference, measurements: { ...measurements, drawerDirection: 'front' } };
    expect((await request(path, cookie, invalid, randomUUID())).status).toBe(422);
    const { current } = await (await request(path, cookie, { ...reference, measurements }, randomUUID())).json();
    expect(await (await request(path + '/' + current.id + '/job', cookie)).json()).toEqual({
      version: 1, revisionId, decisionId: current.id, confirmed: true, referenceSha256,
      dimensions: { width: 600.125, height: 750.25, depth: 450.5 },
    });
  });
});
