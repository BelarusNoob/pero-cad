import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runnerConfig, type RunnerProvider } from '../../apps/api/src/web/approval3d-runner-catalog.js';
import { envelopeSample, makeEnvelopeFixture, manualEnvelope } from '../../packages/web-model/tests/approval-b3d-assembly-envelope-fixture.js';
import { readApproval } from '../../packages/web-model/src/approval-b3d-model.js';
import { hash, samples, items, manifest } from '../unit/approval3d-runner-assembly-fixture.js';
import { cadWebEnabled, useCadWebFixture } from './cad-web-fixture.js';

// В HTTP заменяем только нативную установку. Сцену, комплект направляющих и
// корпусной B3D с крепежом получаем через штатные проверки и экспортёр Rust.
const install = vi.hoisted(() => vi.fn());
vi.mock('../../packages/web-model/src/approval-b3d-runner.js', () => ({ installRunnerAssembly: install }));
const closed = Buffer.from('Закрытые ящики'), open = Buffer.from('Выдвинутые ящики');
const output = { closed, open, drawers: 2, meshes: 36, runnerAxes: 12, carcassAxes: 16 };
const recipe = {
  kind: 'case', name: 'Учебная тумба', size: [670, 790, 520], handle: 'knob',
  bands: [{ columns: [{ type: 'drawers', count: 2 }] }],
};
const drawerBox = { bottom: 'insetRear', wallMm: 14, bottomMm: 13, gapMm: 9, depthMm: 360, travelMm: 330, riseMm: 10 };
const reference = makeEnvelopeFixture(18);
const kit = {
  id: 'example-18', label: 'Учебный узел', indexSha256: hash('kit'), thicknessMm: 18,
  reference, referenceSha256: hash(reference), sample: envelopeSample,
  offsets: { startMm: 55, endMm: 45 }, envelope: manualEnvelope,
};
async function ok(r: Response) {
  const data = await r.json();
  expect(r.status, data.error).toBe(200);
  return data;
}

describe.skipIf(!cadWebEnabled)('Контрольные позы со всеми направляющими через HTTP и PostgreSQL', () => {
  const allowed = vi.fn((owner: string) => owner === 'employee:alice');
  const read = vi.fn(async () => kit);
  let dir: string;
  let library: RunnerProvider;
  const recheck = vi.fn(async () => {});
  const runners = vi.fn(async (owner: string) => {
    const bundle = await library.read(owner);
    return { ...bundle, async recheck() { await bundle.recheck(); await recheck(); } };
  });
  const { resources, callPlannerModel, nativeExportCount } = useCadWebFixture({ allowed, read }, undefined, { read: runners });
  beforeAll(async () => {
    const root = resolve('.tmp/qa');
    await mkdir(root, { recursive: true });
    dir = await mkdtemp(join(root, 'runner-http-'));
    const data = JSON.stringify(manifest);
    const index = JSON.stringify({ version: 1, kind: 'drawer-runner-templates', releaseAllowed: false,
      manifestSha256: hash(data), items });
    await writeFile(join(dir, 'index.json'), index);
    await writeFile(join(dir, 'manifest.json'), data);
    for (const { record, data } of samples) await writeFile(join(dir, record.file), data);
    library = runnerConfig({ PERO_APPROVAL3D_RUNNERS_DIR: dir, PERO_APPROVAL3D_RUNNERS_SHA256: hash(index) },
      new Map([['employee:alice', 'example']]), { staticRoot: resolve('apps/web/dist') }, { allowed, read })!;
  });
  afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });
  beforeEach(() => {
    for (const fn of [allowed, read, recheck, runners, install]) fn.mockReset();
    install.mockReturnValue(output);
  });

  async function fixture() {
    const { httpOrigin, alice } = resources();
    const root = httpOrigin + '/api/web/approval3d';
    function post(url: string, value: object | string, headers: Record<string, string> = { cookie: alice }) {
      return fetch(url, { method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
        body: typeof value === 'string' ? value : JSON.stringify(value) });
    }
    const { project: first } = await ok(await post(root + '/turn', { importRecipe: recipe }));
    const { project } = await ok(await post(root + '/turn', {
      projectId: first.id, baseRevisionId: first.currentId, requirements: { drawerBox },
    }));
    const projectUrl = root + '/projects/' + project.id;
    const path = projectUrl + '/revisions/' + project.currentId;
    const send = (route: string, body: object | string, headers?: Record<string, string>) =>
      post(path + '/production/runners/' + route, body, headers);
    const report = await ok(await post(path + '/production/prepare', { version: 1 }));
    expect(report.status, report.blocking.join(' ')).toBe('review');
    const base = { version: 1, planSha256: report.planSha256, candidateSha256: report.candidateSha256,
      kitId: report.kit.id, confirmed: true, materialConfirmed: true };
    const command = { version: 1, ...items[0], base };
    const preview = () => send('preview', command).then(ok);
    const copy = (planSha256: string, pose = 'closed') => ({ ...command, pose, planSha256,
      candidateSha256: hash(pose === 'closed' ? closed : open), clipOffsetZMm: 2, trialConfirmed: true });
    return { path, projectUrl, project, post, send, base, command, preview, copy };
  }

  it('передаёт все ящики выбранного корпуса, связывает обе позы и сохраняет старую выдачу', async () => {
    const { path, projectUrl, project, post, send, base, preview, copy } = await fixture();
    const info = await preview();
    expect(info).toEqual({ version: 1, kind: 'drawer-runner-check', projectId: project.id, revisionId: project.currentId,
      number: 2, releaseAllowed: false, physicalDrillingVerified: false, singleClickMotion: false, ...items[0],
      boxDepthMm: 360, travelMm: 330, middleMm: 190, clipOffsetZMm: 2, drawers: 2, meshes: 36, runnerAxes: 12,
      carcassAxes: 16, basePlanSha256: base.planSha256, baseSha256: base.candidateSha256,
      planSha256: expect.stringMatching(/^[a-f0-9]{64}$/u), closedSha256: hash(closed), openSha256: hash(open) });
    const [input] = install.mock.calls[0];
    expect(hash(input.base)).toBe(base.candidateSha256);
    expect(readApproval(input.base, 'projection').summary).toMatchObject({ placements: 8, worldAxes: 16, issues: 0 });
    expect(input.measurements).toHaveLength(2);
    expect(input.manifest).toEqual(manifest);
    expect(input.ref).toEqual(samples[0].record);
    expect(input.sample).toEqual(samples[0].data);
    for (const pose of ['closed', 'open']) {
      const body = copy(info.planSha256, pose);
      const response = await send('copy.b3d', body);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(response.headers.get('content-type')).toBe('application/octet-stream');
      expect(response.headers.get('x-pero-runner-pose')).toBe(pose);
      const name = 'ПРОВЕРКА-с-направляющими-ящики-' + (pose === 'closed' ? 'закрыты' : 'выдвинуты') + '-редакция-2.b3d';
      expect(response.headers.get('content-disposition')).toBe(
        `attachment; filename="RUNNER-CHECK-${pose}-rev-2.b3d"; filename*=UTF-8''${encodeURIComponent(name)}`);
      for (const [key, value] of Object.entries({ Kind: info.kind, Revision: project.currentId, Sha256: body.candidateSha256,
        Plan: info.planSha256, Release: 'blocked' })) expect(response.headers.get('x-pero-production-' + key)).toBe(value);
      const bytes = Buffer.from(await response.arrayBuffer());
      expect(response.headers.get('content-length')).toBe(String(bytes.length));
      expect(hash(bytes)).toBe(body.candidateSha256);
    }
    const original = await post(path + '/production/copy.b3d', base);
    expect(hash(Buffer.from(await original.arrayBuffer()))).toBe(base.candidateSha256);
    expect((await ok(await fetch(projectUrl, { headers: { cookie: resources().alice } }))).project).toEqual(project);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  async function reject(response: Response, status: number) {
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.has('content-disposition')).toBe(false);
    expect(response.headers.has('x-pero-production-sha256')).toBe(false);
    const data = await response.json();
    expect(data).toEqual({ error: expect.any(String) });
    expect(data.error).not.toMatch(/employee|private|manifest|Demo|Пример|Учебн|380|sha256|\.b3d/iu);
  }

  it('требует допуск, точный выбор и действующие подтверждения до экспорта', async () => {
    const { send, post, projectUrl, project, base, command, copy } = await fixture();
    const { token } = await ok(await post(projectUrl + '/share', { revisionId: project.currentId }));
    const baseline = nativeExportCount();
    const trial = copy(hash('plan'));
    for (const [route, value] of [['preview', command], ['copy.b3d', trial]] as const) {
      await reject(await send(route, value, { 'X-Pero-Approval-Token': token }), 401);
      await reject(await send(route, value, { cookie: resources().bob }), 403);
      await reject(await send(route + '?query=1', value), 400);
      await reject(await send(route, ' '.repeat(4096) + JSON.stringify(value)), 413);
      for (const patch of [{ unknown: true }, { article: '../demo' }, { nominalMm: '380' },
        { base: { ...base, materialConfirmed: false } }, { base: { ...base, confirmed: false } },
        { base: { ...base, extra: true } }, { base: undefined }]) {
        await reject(await send(route, { ...value, ...patch }), 422);
      }
      const raw = JSON.stringify(value);
      for (const invalid of [raw.replace('"confirmed":true', '"confirm\\u0065d":false,"confirmed":true'),
        raw.replace('"version":1', '"version":1.0'), raw.replace('380,', '380.00000000000001,'),
        raw.replace('"article":', '"article":"extra","article":')]) {
        expect(invalid).not.toBe(raw);
        await reject(await send(route, invalid), 422);
      }
    }
    await reject(await send('preview', trial), 422);
    for (const patch of [{ trialConfirmed: false }, { clipOffsetZMm: undefined }, { pose: 'both' }])
      await reject(await send('copy.b3d', { ...trial, ...patch }), 422);
    allowed.mockReturnValue(true);
    await reject(await send('preview', command, { cookie: resources().bob }), 404);
    expect(runners).not.toHaveBeenCalled();
    for (const mismatch of [{ article: 'Demo/999' }, { maker: 'Иной' }, { nominalMm: 460 }, items[1]])
      await reject(await send('preview', { ...command, ...mismatch }), 409);
    expect(nativeExportCount()).toBe(baseline);
    expect(install).not.toHaveBeenCalled();
  });

  it('отказывает при подмене основы, любой позы или гипотезы и перепроверяет даже невыбранный результат', async () => {
    const { send, preview, copy, command, base } = await fixture();
    const { planSha256 } = await preview();
    const trial = copy(planSha256);
    for (const patch of [{ kitId: 'other' }, { planSha256: hash('other') }, { candidateSha256: hash('other') }])
      await reject(await send('preview', { ...command, base: { ...base, ...patch } }), 409);
    expect(install).toHaveBeenCalledOnce();
    for (const patch of [{ pose: 'open' }, { clipOffsetZMm: 3 }, { candidateSha256: hash('other') },
      { planSha256: hash('other') }]) await reject(await send('copy.b3d', { ...trial, ...patch }), 409);
    install.mockReturnValueOnce({ ...output, open: Buffer.from('Другое положение') });
    await reject(await send('copy.b3d', trial), 409);
    install.mockReturnValueOnce({ ...output, drawers: 1 });
    await reject(await send('preview', command), 422);
    install.mockImplementationOnce(() => { throw new Error('private/manifest'); });
    await reject(await send('preview', command), 422);
    expect(await preview()).toMatchObject({ planSha256 });
  });

  it('не выдаёт копию после замены комплектов, отзыва прав, смены решения или исходной редакции', async () => {
    const { preview, send, path, post, project, copy } = await fixture();
    const trial = copy((await preview()).planSha256);
    const download = () => send('copy.b3d', trial);
    runners.mockRejectedValueOnce(new Error('private/manifest'));
    await reject(await download(), 422);
    read.mockResolvedValueOnce(kit).mockResolvedValueOnce({ ...kit, indexSha256: hash('changed') });
    await reject(await download(), 409);
    read.mockResolvedValueOnce(kit).mockResolvedValueOnce({ ...kit, reference: Buffer.from('changed') });
    await reject(await download(), 409);
    recheck.mockRejectedValueOnce(new Error('private/manifest'));
    await reject(await download(), 409);
    recheck.mockImplementationOnce(async () => { allowed.mockReturnValue(false); });
    await reject(await download(), 403);
    allowed.mockReturnValue(true);
    const { pool, app } = resources();
    const session = await app.inject({ method: 'POST', url: '/api/web/session', payload: { token: 'test-invite-alice' } });
    const headers = { cookie: session.cookies.map(({ name, value }) => name + '=' + value).join('; ') };
    recheck.mockImplementationOnce(async () => { await app.inject({ method: 'DELETE', url: '/api/web/session', headers }); });
    await reject(await send('copy.b3d', trial, headers), 401);
    recheck.mockImplementationOnce(async () => {
      await ok(await post(path + '/engineering', {
        expectedDecisionId: null, confirmed: false, order: 'Учебная проверка', mode: 'parameters',
        measurements: project.revision.actual,
        details: { panels: 'Плиты', hardware: 'Крепёж по образцу', connections: 'Боковины', drilling: 'Две оси' },
      }));
    });
    await reject(await download(), 409);
    await reject(await download(), 409);
    const next = await fixture();
    recheck.mockImplementationOnce(async () => {
      await pool.query('UPDATE cad_approval3d_revisions SET number=number+1 WHERE id=$1', [next.project.currentId]);
    });
    await reject(await next.send('preview', next.command), 409);
  });
});
