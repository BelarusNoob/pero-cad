import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicalHash } from '@bazis/contracts';
import { migrate } from '@bazis/storage';
import { changeWebMaterial, compileWebModel, demoWebSpec, materialOptions } from '@bazis/web-model';
import { buildApp } from '../../apps/api/src/app.js';
import { b3dExport } from '../../apps/api/src/web/export.js';
import { digest } from '../../apps/api/src/web/storage.js';
import type { WebRuntime } from '../../apps/api/src/web/types.js';
import type { callModel } from '../../packages/web-model/src/go.js';

import { makeAssemblyFixture, assemblySample } from '../../scripts/acceptance/fixtures/approval-assembly.mjs';
import type { AssemblyReport } from '../../apps/api/src/web/approval3d-assembly.js';
import { readJointModel, sameJointEntries } from '../../packages/web-model/src/approval-b3d-joint-model.js';
import { readApproval } from '../../packages/web-model/src/approval-b3d-model.js';
import { nativeChild, nativeValue, nativeProperties } from '../../packages/web-model/src/native-artifact.js';

const database = process.env.BAZIS_WEB_TEST_DATABASE_URL;
const executable = process.env.BAZIS_B3D_EXPORTER;
describe.skipIf(!database)('Проверочная сборка через HTTP и PostgreSQL', () => {
  const schema = 'approval3d_assembly_' + randomUUID().replaceAll('-', '');
  const invites = new Map<string, string>();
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
    invoke.mockReset();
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

  const dimensions = { width: 680, height: 810, depth: 470 };
  const requirements = { ...dimensions, carcassThicknessMm: 18 };
  const importSpec = {
    name: 'Пробный корпус', size: [680, 810, 470],
    cabinets: [{ id: 'cab', thickness: 18, size: [668, 790, 470], origin: [6, 0, 0],
      sections: [{ rows: [{ kind: 'open' }] }] }],
    parts: [{ id: 'lid', name: 'Столешница', material: 'oak', size: [680, 20, 470], min: [0, 790, 0] }],
  };
  const details = {
    panels: 'Плиты 18 мм', hardware: 'Крепёж по образцу',
    connections: 'Боковины и дно', drilling: 'Два отверстия по образцу',
  };
  const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const bytes = makeAssemblyFixture();
  const whole = { mode: 'reference', referenceSha256: hash(Buffer.from('Эталон всего изделия')) };

  async function save(path: string, cookie: string, decision: object) {
    const response = await request(path, cookie, decision, randomUUID());
    const data = await response.json();
    expect(response.status, data.error).toBe(200);
    return data.current.id as string;
  }

  async function fixture(patch: object = {}, fields: object = requirements, source: object = { importSpec }) {
    const cookie = await login();
    const response = await request('approval3d/turn', cookie, { ...source, requirements: fields }, randomUUID());
    const { project, error } = await response.json();
    expect(response.status, error).toBe(200);
    const revisionId: string = project.currentId;
    const projectPath = 'approval3d/projects/' + project.id;
    const path = projectPath + '/revisions/' + revisionId + '/engineering';
    const decision = {
      expectedDecisionId: null, confirmed: true, order: 'Пробный заказ', measurements: project.revision.actual,
      ...('mode' in patch ? {} : { mode: 'parameters', details }), ...patch,
    };
    const decisionId = await save(path, cookie, decision);
    const command = { version: 1, revisionId, decisionId, referenceSha256: hash(bytes) };
    const url = origin + '/api/web/' + path + '/' + decisionId + '/assembly/';
    return { cookie, url, project, projectPath, path, command, decision };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  function form(command: object | string, file: Buffer = bytes) {
    const body = new FormData();
    body.append('command', typeof command === 'string' ? command : JSON.stringify(command));
    body.append('reference', new Blob([new Uint8Array(file)]), 'sample.b3d');
    return body;
  }

  function post(f: Fixture, route = 'preview', body = form(f.command), headers: Record<string, string> = { cookie: f.cookie }) {
    return fetch(f.url + route, { method: 'POST', headers, body });
  }

  async function refused(response: Response, ...codes: number[]) {
    expect(codes).toContain(response.status);
    expect(response.headers.has('content-disposition')).toBe(false);
    expect(response.headers.has('x-pero-assembly-sha256')).toBe(false);
    const data = await response.json();
    expect(data).toEqual({ error: expect.any(String) });
    expect(data.error).not.toMatch(/private|sample\.b3d|Пробный заказ/iu);
  }

  it('проверяет доступ до чтения образца и не показывает гостю решение или параметры сборки', async () => {
    const f = await fixture();
    const { revisionId, decisionId, referenceSha256 } = f.command;
    const publish = await request(f.projectPath + '/share', f.cookie, { revisionId });
    const { token } = await publish.json();
    const guest = { 'X-Pero-Approval-Token': token };
    const snapshot = await fetch(origin + '/api/web/approval3d/guest', { headers: guest });
    expect(snapshot.status).toBe(200);
    const json = await snapshot.text();
    for (const secret of [decisionId, referenceSha256, f.decision.order, details.hardware]) expect(json).not.toContain(secret);
    const other = await login();
    for (const route of ['preview', 'copy.b3d']) {
      await refused(await post(f, route, new FormData(), guest), 401);
      await refused(await post(f, route, new FormData(), { cookie: 'pero_web_demo=1' }), 403);
      await refused(await post(f, route, new FormData(), { cookie: other }), 404);
      await refused(await post({ ...f, url: f.url.replace(revisionId, randomUUID()) }, route), 404);
      await refused(await post({ ...f, url: f.url.replace(f.project.id, randomUUID()) }, route), 404);
    }
    expect(exportB3d).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('отказывает для черновика, отозванного решения, неподтверждённой толщины и замены материала', async () => {
    const f = await fixture();
    const draftId = await save(f.path, f.cookie, { ...f.decision, expectedDecisionId: f.command.decisionId, confirmed: false });
    const draft = { ...f, url: f.url.replace(f.command.decisionId, draftId), command: { ...f.command, decisionId: draftId } };
    for (const source of [f, draft]) await refused(await post(source), 409);
    await refused(await post(await fixture({}, dimensions)), 422);
    await refused(await post(await fixture({ ...whole, material: { uid: 45, expected: 'Дуб' } })), 409, 422);
    expect(exportB3d).not.toHaveBeenCalled();
  });

  it('отклоняет чужой файл, дубли, превышение лимита команды и попытку передать готовый отчёт', async () => {
    const f = await fixture();
    const wrongFile = makeAssemblyFixture({ originZ: 1 });
    await refused(await post(f, 'preview', form(f.command, wrongFile)), 422);
    const broken = Buffer.from('BZ85private');
    await refused(await post(f, 'preview', form({ ...f.command, referenceSha256: hash(broken) }, broken)), 422);
    const duplicate = form(f.command);
    duplicate.append('command', JSON.stringify(f.command));
    await refused(await post(f, 'preview', duplicate), 400);
    await refused(await post(f, 'preview', form(' '.repeat(256 * 1024) + JSON.stringify(f.command))), 413);
    await refused(await post(f, 'preview?file=private'), 400);
    for (const patch of [{ decisionId: randomUUID() }, { revisionId: randomUUID() }, { decisionId: undefined },
      { report: { status: 'review' } }, { localRevisionSha256: hash(bytes) }, { releaseAllowed: true }]) {
      await refused(await post(f, 'preview', form({ ...f.command, ...patch })), 400, 422);
    }
    expect(exportB3d).not.toHaveBeenCalled();
    await refused(await post(f), 503);
    expect(exportB3d).toHaveBeenCalledOnce();
  });

  async function preview(f: Fixture, command: object) {
    const response = await post(f, 'preview', form(command));
    const data = await response.json();
    expect(response.status, data.error).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(data).toMatchObject({
      ...f.command, kind: 'approval-assembly', dimensions, carcassThicknessMm: 18,
      releaseAllowed: false, physicalDrillingVerified: false, connectionsVerified: false,
      materialCompatibilityVerified: false,
    });
    expect(data).not.toHaveProperty('bytes');
    expect(JSON.stringify(data)).not.toContain(f.decision.order);
    return data as AssemblyReport;
  }

  async function plan(f: Fixture) {
    const first = await preview(f, f.command);
    expect(first.status).toBe('incomplete');
    expect(first.samples).toMatchObject([{ ...assemblySample, hasMesh: true, secondaryStart: 'edge' }]);
    expect(first.planSha256).toBeUndefined();
    const targets = first.pairs.filter(p => p.edgeRole === 'base')
      .map(({ cabinetId, faceId, edgeId }) => ({ cabinetId, faceId, edgeId }));
    expect(targets).toHaveLength(2);
    const query = { ...f.command, sample: assemblySample, sketchSha256: first.sketchSha256,
      targets, offsets: { startMm: 79, endMm: 82 } };
    const report = await preview(f, query);
    expect(report).toMatchObject({
      status: 'review', planSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      candidateSha256: expect.stringMatching(/^[a-f0-9]{64}$/u), sketchSha256: first.sketchSha256,
      issues: [], joints: { status: 'matched', checked: 4 },
    });
    expect(report.placements).toHaveLength(4);
    return { report, confirmation: { ...query, planSha256: report.planSha256, confirmed: true, materialConfirmed: true } };
  }

  function verifyDownload(sketch: Buffer, copy: Buffer, report: AssemblyReport) {
    const source = readApproval(sketch, 'projection');
    const result = readApproval(copy, 'projection');
    expect(source.summary).toMatchObject({ placements: 0, holes: 0 });
    expect(result.summary).toMatchObject({
      profile: '10.13', issues: 0, objects: source.members.size + 4, placements: 4, holes: 8, worldAxes: 8,
    });
    const panelIds = new Set<string>();
    for (const [uid, original] of source.members) {
      const current = result.members.get(uid)!;
      if (nativeValue(original.node, 'Type') === 4001) {
        expect(nativeValue(current.node, 'Type')).toBe(1005);
        expect(nativeValue(current.node, 'JointLength')).toBe(0);
        expect(current.parent).toBe(original.parent);
        expect(current.world).toEqual(original.world);
        expect(nativeProperties(current.node)).toEqual(nativeProperties(original.node));
      } else {
        expect(current).toEqual(original);
        panelIds.add(nativeProperties(current.node).get('PERO_PANEL_ID')!);
      }
    }
    expect(panelIds).toEqual(new Set(['cab.left', 'cab.right', 'cab.base', 'cab.top', 'cab.back', 'lid']));
    const model = readJointModel(copy, 4);
    const reference = readJointModel(bytes, 1);
    const fastId = reference.links.get(assemblySample.ownerUid)!;
    expect(sameJointEntries(reference, model)).toEqual(new Set([fastId]));
    expect(model.catalog.size).toBe(1);
    expect(model.links.size).toBe(4);
    const mm = (value: number) => Math.round(value * 1_000_000) / 1_000_000;
    const entries = [];
    for (const p of report.placements) {
      const mount = result.members.get(p.ownerUid)!;
      expect(model.links.get(p.ownerUid)).toBe(fastId);
      expect(mount.axes).toHaveLength(2);
      const [x, y, z] = p.entry.map(mm);
      entries.push([x, y, z]);
      const wall = x === 6 ? 'cab.left' : 'cab.right';
      expect(nativeProperties(result.members.get(p.faceUid)!.node).get('PERO_PANEL_ID')).toBe(wall);
      expect(nativeProperties(result.members.get(p.edgeUid)!.node).get('PERO_PANEL_ID')).toBe('cab.base');
      const sign = x === 6 ? 1 : -1;
      expect(mount.axes.map(axis => [axis.start.map(mm), axis.end.map(mm)])).toEqual([
        [[x, y, z], [x + sign * 18, y, z]],
        [[x + sign * 18, y, z], [x + sign * 40, y, z]],
      ]);
    }
    expect(entries.sort()).toEqual([[6, 9, 83], [6, 9, 388], [674, 9, 83], [674, 9, 388]].sort());
  }

  const rust = it.skipIf(!executable);
  rust('собирает комод по синтетическому фото с сохранённым ходом обоих ящиков без новых вызовов ИИ', async () => {
    const png = await sharp({ create: { width: 52, height: 48, channels: 3, background: '#cda456' } }).png().toBuffer();
    const images = [{ name: 'Комод.png', mime: 'image/png', data: png.toString('base64') }];
    const recipe = { kind: 'case', name: 'Комод', size: importSpec.size, top: 'overhang', handle: 'none',
      bands: [{ columns: [{ type: 'drawers', count: 2 }] }] };
    invoke.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(recipe) });
    exportB3d.mockImplementation(b3dExport(executable!));
    const f = await fixture({}, requirements, { images, quick: true });
    expect(f.decision.measurements).toMatchObject({ drawers: 2, doors: 0, drawerDirection: 'front' });
    expect(invoke).toHaveBeenCalledOnce();
    invoke.mockClear();
    const { report, confirmation } = await plan(f);
    expect(report.motions).toBe(2);
    const sketch = await request(f.path.replace(/engineering$/u, 'sketch.b3d'), f.cookie);
    expect(sketch.status).toBe(200);
    const sketchBytes = Buffer.from(await sketch.arrayBuffer());
    expect(hash(sketchBytes)).toBe(report.sketchSha256);
    const original = readApproval(sketchBytes, 'projection');
    const res = await post(f, 'copy.b3d', form(confirmation));
    expect(res.status).toBe(200);
    const file = Buffer.from(await res.arrayBuffer());
    expect(hash(file)).toBe(report.candidateSha256);
    const model = readApproval(file, 'projection');
    expect(model.summary).toMatchObject({ panels: 18, placements: 4, holes: 8, issues: 0 });
    const moving = [...model.members].filter(([, m]) => nativeChild(m.node, 'Anim'));
    expect(moving).toHaveLength(2);
    for (const [uid, { node }] of moving) {
      const animation = nativeChild(node, 'Anim');
      expect(nativeValue(animation, 'AnimType')).toBe(2);
      expect(animation).toEqual(nativeChild(original.members.get(uid)?.node, 'Anim'));
    }
    const moves = [...model.members.values()].map(({ node }) => nativeProperties(node).get('PHOTO_MOTION_JSON'))
      .filter((motion): motion is string => !!motion).map(motion => JSON.parse(motion));
    expect(moves).toHaveLength(2);
    for (const motion of f.project.revision.scene.motions) {
      expect(moves).toContainEqual({ id: motion.id, kind: 'slide', delta: motion.delta });
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  rust('пересчитывает четыре установки для старой редакции, повторяет выдачу и сохраняет эскиз и решение', async () => {
    exportB3d.mockImplementation(b3dExport(executable!));
    const f = await fixture();
    const { revisionId, decisionId } = f.command;
    const saved = await (await request(f.path, f.cookie)).json();
    const next = await request('approval3d/turn', f.cookie, {
      projectId: f.project.id, baseRevisionId: revisionId, importSpec: { ...importSpec, parts: [{ ...importSpec.parts[0], material: 'black' }] },
    }, randomUUID());
    const changed = await next.json();
    expect(next.status, changed.error).toBe(200);
    expect(changed.project.currentId).not.toBe(revisionId);
    const sketchPath = f.path.replace(/engineering$/u, 'sketch.b3d');
    const sketch = Buffer.from(await (await request(sketchPath, f.cookie)).arrayBuffer());
    const { report, confirmation } = await plan(f);
    expect(report.sketchSha256).toBe(hash(sketch));
    const get = async () => {
      const res = await post(f, 'copy.b3d', form(confirmation));
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toContain('no-store');
      expect(res.headers.get('content-type')).toBe('application/octet-stream');
      expect(decodeURIComponent(res.headers.get('content-disposition')!))
        .toBe('attachment; filename="ASSEMBLY-CHECK-rev-1.b3d"; filename*=UTF-8\'\'ПРОВЕРКА-редакция-1.b3d');
      const file = Buffer.from(await res.arrayBuffer());
      expect(hash(file)).toBe(report.candidateSha256);
      for (const [field, value] of Object.entries({
        Kind: 'approval-assembly', Revision: revisionId, Decision: decisionId, Sha256: hash(file),
        Plan: report.planSha256, Count: '4', Release: 'blocked',
      })) expect(res.headers.get('x-pero-assembly-' + field)).toBe(value);
      return file;
    };
    const first = await get();
    verifyDownload(sketch, first, report);
    expect(first.equals(await get())).toBe(true);
    expect(sketch.equals(Buffer.from(await (await request(sketchPath, f.cookie)).arrayBuffer()))).toBe(true);
    expect(exportB3d).toHaveBeenCalledTimes(6);
    expect(await (await request(f.path, f.cookie)).json()).toEqual(saved);
    expect(invoke).not.toHaveBeenCalled();
  });

  rust('отделяет эталон изделия от образца узла и требует действительный план именно этого решения', async () => {
    exportB3d.mockImplementation(b3dExport(executable!));
    const f = await fixture(whole);
    const { confirmation } = await plan(f);
    expect((await post(f, 'copy.b3d', form(confirmation))).status).toBe(200);
    const different = makeAssemblyFixture({ originZ: 1 });
    await refused(await post(f, 'copy.b3d', form(confirmation, different)), 422);
    for (const patch of [
      { referenceSha256: whole.referenceSha256 }, { sketchSha256: hash(bytes) }, { planSha256: hash(bytes) },
      { confirmed: false }, { materialConfirmed: false }, { offsets: { startMm: 81, endMm: 82 } },
    ]) await refused(await post(f, 'copy.b3d', form({ ...confirmation, ...patch })), 422);
    const decisionId = await save(f.path, f.cookie, { ...f.decision, expectedDecisionId: f.command.decisionId });
    await refused(await post(f, 'copy.b3d', form(confirmation)), 409);
    const fresh = { ...f, url: f.url.replace(f.command.decisionId, decisionId) };
    await refused(await post(fresh, 'copy.b3d', form({ ...confirmation, decisionId })), 422);
    expect(invoke).not.toHaveBeenCalled();
  });

  rust('отклоняет старый план при изменении заказа и его отпечатка между расчётом и выдачей под тем же ID', async () => {
    exportB3d.mockImplementation(b3dExport(executable!));
    const f = await fixture();
    const before = await plan(f);
    const input = { ...f.decision, order: 'Изменённый заказ' };
    const { revisionId, decisionId } = f.command;
    const requestHash = canonicalHash({ projectId: f.project.id, revisionId, input });
    const changed = await pool.query(`
      UPDATE cad_approval3d_engineering
      SET decision=jsonb_set(decision, '{order}', to_jsonb($2::text)), request_hash=$3
      WHERE id=$1
    `, [decisionId, input.order, requestHash]);
    expect(changed.rowCount).toBe(1);
    await refused(await post(f, 'copy.b3d', form(before.confirmation)), 422);
    const after = await plan(f);
    expect(after.report.planSha256).not.toBe(before.report.planSha256);
    expect(after.report.candidateSha256).toBe(before.report.candidateSha256);
    expect(JSON.stringify(after.report)).not.toContain(requestHash);
    expect(JSON.stringify(after.report)).not.toContain(input.order);
    await refused(await post(f, 'copy.b3d', form({ ...after.confirmation, requestHash })), 422);
    expect((await post(f, 'copy.b3d', form(after.confirmation))).status).toBe(200);
  });

  rust('делит два места между эскизами и сборками и освобождает их после выдачи', async () => {
    const first = await fixture(), second = await fixture(), third = await fixture();
    const sketch = (f: Fixture) => request(f.path.replace(/engineering$/u, 'sketch.b3d'), f.cookie);
    const rustExport = b3dExport(executable!);
    let sameOwner: Response | undefined, independent: Response | undefined, excess: Response | undefined;
    exportB3d.mockImplementation(rustExport).mockImplementationOnce(async scene => {
      sameOwner = await sketch(first);
      exportB3d.mockImplementationOnce(async otherScene => {
        excess = await post(third);
        return rustExport(otherScene);
      });
      independent = await sketch(second);
      return rustExport(scene);
    });
    expect((await post(first)).status).toBe(200);
    expect(sameOwner?.status).toBe(409);
    expect(independent?.status).toBe(200);
    expect(excess?.status).toBe(409);
    expect(exportB3d).toHaveBeenCalledTimes(2);
    expect((await post(third)).status).toBe(200);
    expect((await sketch(first)).status).toBe(200);
  });

  rust('останавливает выдачу при отзыве решения или выходе из кабинета в процессе экспорта', async () => {
    const rustExport = b3dExport(executable!);
    exportB3d.mockImplementation(rustExport);
    const f = await fixture();
    const { confirmation } = await plan(f);
    let duplicate: Response | undefined;
    let revoked: string | undefined;
    exportB3d.mockImplementationOnce(async scene => {
      duplicate = await post(f);
      revoked = await save(f.path, f.cookie, { ...f.decision, expectedDecisionId: f.command.decisionId, confirmed: false });
      return rustExport(scene);
    });
    const copy = await post(f, 'copy.b3d', form(confirmation));
    expect(duplicate?.status).toBe(409);
    expect(revoked).toBeTruthy();
    await refused(copy, 409);
    const other = await fixture();
    let logout: Response | undefined;
    exportB3d.mockImplementationOnce(async scene => {
      logout = await fetch(origin + '/api/web/session', { method: 'DELETE', headers: { cookie: other.cookie } });
      return rustExport(scene);
    });
    const report = await post(other);
    expect(logout?.status).toBe(200);
    await refused(report, 401);
  });

  rust('проверяет изменения решения и редакции под тем же идентификатором в ходе расчёта', async () => {
    const f = await fixture();
    const rustExport = b3dExport(executable!);
    exportB3d.mockImplementationOnce(async scene => {
      await pool.query(`UPDATE cad_approval3d_engineering SET decision=decision || '{"order":"Другой заказ"}'
        WHERE id=$1`, [f.command.decisionId]);
      return rustExport(scene);
    });
    await refused(await post(f), 409);
    const other = await fixture();
    exportB3d.mockImplementationOnce(async scene => {
      await pool.query("UPDATE cad_approval3d_revisions SET scene='{}' WHERE id=$1", [other.command.revisionId]);
      return rustExport(scene);
    });
    await refused(await post(other), 409, 422);
    expect(exportB3d).toHaveBeenCalledTimes(2);
  });

  it('после превышения размера и ошибки обратной проверки освобождает очередь', async () => {
    const f = await fixture();
    const large = Buffer.alloc(32 * 1024 * 1024 + 1);
    await refused(await post(f, 'preview', form(f.command, large)), 413);
    expect(exportB3d).not.toHaveBeenCalled();
    exportB3d.mockResolvedValueOnce(Buffer.from('BZ85private')).mockResolvedValueOnce(large);
    await refused(await post(f), 422);
    await refused(await post(f), 413);
    await refused(await post(f), 503);
    expect(exportB3d).toHaveBeenCalledTimes(3);
  });
});
