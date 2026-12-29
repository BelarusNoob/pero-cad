import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProductionKit } from '../../apps/api/src/web/approval3d-production-catalog.js';
import { assemblySample, makeAssemblyFixture } from '../../scripts/acceptance/fixtures/approval-assembly.mjs';
import {
  envelopeSample, makeEnvelopeFixture, manualEnvelope,
} from '../../packages/web-model/tests/approval-b3d-assembly-envelope-fixture.js';
import { readApproval } from '../../packages/web-model/src/approval-b3d-model.js';
import { nativeChild } from '../../packages/web-model/src/native-artifact.js';
import { cadWebEnabled, useCadWebFixture } from './cad-web-fixture.js';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const prepare = { version: 1 };
const sample16 = makeAssemblyFixture({ thickness: 16 });
const sample18 = makeEnvelopeFixture(18);

function kit(thicknessMm: number): ProductionKit | undefined {
  if (thicknessMm !== 16 && thicknessMm !== 18) return;
  const mesh = thicknessMm === 16;
  const reference = Buffer.from(mesh ? sample16 : sample18);
  return {
    id: 'example-' + thicknessMm, label: 'Учебный узел ' + thicknessMm, indexSha256: 'a'.repeat(64), thicknessMm,
    reference, referenceSha256: hash(reference), sample: mesh ? assemblySample : envelopeSample,
    offsets: { startMm: 55, endMm: 45 }, ...(!mesh && { envelope: manualEnvelope }),
  };
}

const spec16 = {
  name: 'Учебная тумба', size: [720, 812, 450],
  cabinets: [{ id: 'box', thickness: 16, size: [710, 792, 450], origin: [5, 0, 0],
    sections: [{ rows: [{ kind: 'open' }] }] }],
  parts: [{ id: 'lid', name: 'Крышка', material: 'oak', size: [720, 20, 450], min: [0, 792, 0] }],
};
const spec18 = {
  name: 'Учебный шкаф', size: [720, 1280, 450], cabinets: [
    { id: 'box', thickness: 18, handle: 'bar', sections: [
      { rows: [{ kind: 'drawer', count: 7 }] }, { rows: [{ kind: 'door', hinge: 'pair', handle: 'none' }] },
    ] },
  ],
};
const measurements = { width: 720, height: 812, depth: 450, carcassThicknessMm: 16 };

function post(url: string, value: object | string, headers: Record<string, string>) {
  return fetch(url, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: typeof value === 'string' ? value : JSON.stringify(value),
  });
}

async function saved(response: Response) {
  const data = await response.json();
  expect(response.status, data.error).toBe(200);
  return data;
}

async function rejected(response: Response, ...statuses: number[]) {
  expect(statuses).toContain(response.status);
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(response.headers.has('content-disposition')).toBe(false);
  expect(response.headers.has('x-pero-production-sha256')).toBe(false);
  const data = await response.json();
  expect(data).toEqual({ error: expect.any(String) });
  expect(data.error).not.toMatch(/employee|private|Учебн|kit\.json/iu);
}

describe.skipIf(!cadWebEnabled)('Подготовка выбранной редакции через HTTP и PostgreSQL', () => {
  const allowed = vi.fn((owner: string) => owner === 'employee:alice');
  const read = vi.fn(async (_owner: string, thickness: number) => kit(thickness));
  const { resources, callPlannerModel, nativeExportCount } = useCadWebFixture({ allowed, read });
  beforeEach(() => {
    allowed.mockReset();
    read.mockReset();
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  async function fixture(thickness = 16, requirements?: object, draft?: object) {
    const { httpOrigin, alice, bob } = resources();
    const root = httpOrigin + '/api/web/approval3d';
    const headers = { cookie: alice };
    const importSpec = thickness === 16 ? spec16 : spec18;
    const { project } = await saved(await post(root + '/turn', draft ?? { importSpec, requirements }, headers));
    const revision = project.revision;
    const projectUrl = root + '/projects/' + project.id;
    const path = projectUrl + '/revisions/' + revision.id;
    const send = (route: string, body: object | string, auth: Record<string, string> = headers) =>
      post(path + '/production/' + route, body, auth);
    const decide = (expectedDecisionId: string | null, confirmed: boolean) => post(path + '/engineering', {
      expectedDecisionId, confirmed, order: 'Учебная проверка', mode: 'parameters', measurements: revision.actual,
      details: { panels: 'Плиты', hardware: 'Крепёж по образцу', connections: 'Боковины', drilling: 'Две оси' },
    }, headers).then(saved);
    async function preview() {
      const report = await saved(await send('prepare', prepare));
      expect(report.status, report.blocking.join(' ')).toBe('review');
      const { planSha256, candidateSha256 } = report;
      const confirmation = { version: 1, planSha256, candidateSha256, kitId: report.kit.id,
        confirmed: true, materialConfirmed: true };
      return { report, confirmation };
    }
    return { send, path, projectUrl, revision, project, bob, headers, decide, preview, root };
  }

  it('показывает недостающие параметры действующего решения до обращения к библиотеке', async () => {
    const { send, decide, revision } = await fixture(16, { width: 720, depth: 450 });
    const { current } = await decide(null, true);
    const before = nativeExportCount();
    const report = await saved(await send('prepare', prepare));
    expect(report).toMatchObject({ status: 'blocked', decisionId: current.id, revisionId: revision.id,
      releaseAllowed: false, dimensionsProposed: true, counts: { pairs: 0, mounts: 0, holes: 0 } });
    expect(report.blocking.join(' ')).toMatch(/высот.*толщин/iu);
    expect(report.blocking.join(' ')).not.toMatch(/ширин|глубин/iu);
    expect(report.planSha256).toBeUndefined();
    expect(report.candidateSha256).toBeUndefined();
    await rejected(await send('copy.b3d', { version: 1, planSha256: 'a'.repeat(64), candidateSha256: 'b'.repeat(64),
      kitId: 'example-16', confirmed: true, materialConfirmed: true }), 409);
    expect(nativeExportCount()).toBe(before);
    expect(read).not.toHaveBeenCalled();
  });

  it('показывает блокировку по неподтверждённой опоре стола даже при полных габаритах и решении', async () => {
    const importRecipe = { kind: 'desk', name: 'Пробный стол', size: [1360, 770, 620], top: 'flush', handle: 'none',
      desk: { pedestal: 'left', support: 'none', pedestalWidth: 430 },
      bands: [{ columns: [{ type: 'drawers', count: 2 }] }] };
    const requirements = { width: 1360, height: 770, depth: 620, carcassThicknessMm: 18 };
    const { send, decide } = await fixture(18, undefined, { importRecipe, requirements });
    const { current } = await decide(null, true);
    const before = nativeExportCount();
    const report = await saved(await send('prepare', prepare));
    expect(report).toMatchObject({ status: 'blocked', decisionId: current.id, releaseAllowed: false,
      dimensionsProposed: false, drawers: 2, counts: { pairs: 0, mounts: 0, holes: 0 } });
    expect(report.blocking.join(' ')).toMatch(/опирани|опор/iu);
    expect(report.planSha256).toBeUndefined();
    expect(report.candidateSha256).toBeUndefined();
    expect(nativeExportCount()).toBe(before);
    expect(read).not.toHaveBeenCalled();
  });

  it('возвращает число проверенных корпусов независимо от полок и перегородок', async () => {
    const importSpec = { name: 'Пробные секции', size: [720, 1400, 450], cabinets:
      [0, 700].map((y, i) => ({ id: 'cab' + i, size: [720, 700, 450], origin: [0, y, 0], thickness: 16,
        sections: [{ rows: [{ kind: 'open' }] }, { rows: [{ kind: 'open' }] }] })) };
    const { revision, projectUrl, headers } = await fixture(16, undefined, { importSpec });
    expect(revision.carcass.panelCount).toBeGreaterThan(8);
    expect(revision.cabinetCount).toBe(2);
    expect((await saved(await fetch(projectUrl, { headers }))).project.revision.cabinetCount).toBe(2);
    expect(read).not.toHaveBeenCalled();
  });

  it('объясняет недоступность библиотеки без выгрузки и изменения эскиза', async () => {
    const { send, revision } = await fixture();
    allowed.mockReturnValue(false);
    const before = nativeExportCount();
    const response = await send('prepare', prepare);
    const report = await saved(response);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(report).toMatchObject({
      kind: 'production-check', status: 'blocked', releaseAllowed: false,
      revisionId: revision.id, decisionId: null, blocking: expect.arrayContaining([expect.any(String)]),
    });
    expect(report.kit).toBeUndefined();
    expect(report.planSha256).toBeUndefined();
    expect(nativeExportCount()).toBe(before);
    expect(read).not.toHaveBeenCalled();
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it.each([16, 18])('проверяет все стыки плит %i мм без записи решения и новых редакций', async thickness => {
    const { send, path, projectUrl, revision, project, headers, preview } = await fixture(thickness);
    expect(read).not.toHaveBeenCalled();
    expect(revision.requirements).toBeUndefined();
    const { report, confirmation } = await preview();
    expect(report).toMatchObject({
      version: 1, projectId: project.id, revisionId: revision.id, revisionNumber: 1, decisionId: null,
      kind: 'production-check', releaseAllowed: false, physicalDrillingVerified: false, connectionsVerified: false,
      kit: { thicknessMm: thickness, hasMesh: thickness === 16, referenceSha256: kit(thickness)!.referenceSha256 },
      counts: { pairs: 4, mounts: 8, holes: 16 },
    });
    expect(JSON.stringify(report)).not.toMatch(/employee|Учебная тумба|Учебный шкаф|sample|ownerUid|indexSha256/iu);
    if (thickness === 18) {
      expect(report).toMatchObject({ dimensions: { width: 720, height: 1280, depth: 480 }, drawers: 7, doors: 2 });
      expect(report.outstanding.join(' ')).toMatch(/7 пар направляющих/iu);
      expect(report.outstanding.join(' ')).toMatch(/петл/iu);
    }
    const response = await send('copy.b3d', confirmation);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="PRODUCTION-CHECK-rev-1.b3d"; filename*=UTF-8\'\'' +
      encodeURIComponent('ПРОВЕРКА-с-крепежом-редакция-1.b3d'));
    for (const [key, value] of Object.entries({
      Kind: 'production-check', Revision: revision.id, Sha256: report.candidateSha256, Plan: report.planSha256,
      Release: 'blocked',
    })) expect(response.headers.get('x-pero-production-' + key)).toBe(value);
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(hash(bytes)).toBe(report.candidateSha256);
    const { summary, members } = readApproval(bytes, 'projection');
    expect(summary).toMatchObject({ placements: 8, holes: 16, worldAxes: 16, issues: 0 });
    expect([...members.values()].filter(m => nativeChild(m.node, 'Anim'))).toHaveLength(report.drawers + report.doors);
    expect(read).toHaveBeenCalledWith('employee:alice', thickness);
    expect(await saved(await fetch(path + '/engineering', { headers }))).toMatchObject({ current: null, history: [] });
    expect((await saved(await fetch(projectUrl, { headers }))).project).toEqual(project);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('проверяет поля, права и объём до чтения образца и запуска экспорта', async () => {
    const { send, revision, projectUrl, bob, headers } = await fixture();
    const { token } = await saved(await post(projectUrl + '/share', { revisionId: revision.id }, headers));
    const confirmation = { version: 1, planSha256: 'a'.repeat(64), candidateSha256: 'b'.repeat(64),
      kitId: 'example-16', confirmed: true, materialConfirmed: true };
    const before = nativeExportCount();
    for (const [route, value] of [['prepare', prepare], ['copy.b3d', confirmation]] as const) {
      await rejected(await send(route, value, { 'X-Pero-Approval-Token': token }), 401);
      await rejected(await send(route, value, { cookie: bob }), 404);
      await rejected(await send(route + '?query=1', value), 400);
      await rejected(await send(route, ' '.repeat(4096) + JSON.stringify(value)), 413);
      for (const invalid of [
        [value], { ...value, reference: 'private' }, { ...value, version: '1' },
        JSON.stringify(value).replace('"version":1', '"version":1.00000000000000001'),
        JSON.stringify(value).replace('"version":1', '"versi\\u006fn":0,"version":1'),
      ]) await rejected(await send(route, invalid), 422);
    }
    for (const patch of [{ materialConfirmed: false }, { confirmed: false }, { kitId: undefined }])
      await rejected(await send('copy.b3d', { ...confirmation, ...patch }), 422);
    expect(nativeExportCount()).toBe(before);
    expect(read).not.toHaveBeenCalled();
  });

  it('связывает план с конкретным решением и отклоняет выдачу после отзыва в ходе расчёта', async () => {
    const { send, decide, preview } = await fixture(16, measurements);
    const before = await preview();
    const { current } = await decide(null, true);
    await rejected(await send('copy.b3d', before.confirmation), 409);
    const { report, confirmation } = await preview();
    expect(report.decisionId).toBe(current.id);
    expect(report.planSha256).not.toBe(before.report.planSha256);
    const success = await send('copy.b3d', confirmation);
    expect(success.status).toBe(200);
    expect(hash(Buffer.from(await success.arrayBuffer()))).toBe(report.candidateSha256);
    read.mockImplementationOnce(async () => {
      await decide(current.id, false);
      return kit(16);
    });
    await rejected(await send('copy.b3d', confirmation), 409);
    const exports = nativeExportCount();
    const blocked = await saved(await send('prepare', prepare));
    expect(blocked.status).toBe('blocked');
    expect(blocked.decisionId).not.toBe(current.id);
    await rejected(await send('copy.b3d', confirmation), 409);
    expect(nativeExportCount()).toBe(exports);
  });

  it('готовит выбранный быстрый эскиз по фото после изменения ширины в следующей редакции', async () => {
    vi.stubEnv('PERO_CONSTRUCTION_INDEX', '');
    const png = await sharp({ create: { width: 40, height: 32, channels: 3, background: '#8b6631' } }).png().toBuffer();
    const images = [{ name: 'Шкаф.png', mime: 'image/png', data: png.toString('base64') }];
    const recipe = { kind: 'case', name: 'Учебный шкаф', size: [720, 1280, 480], top: 'overhang', handle: 'none',
      bands: [{ columns: [{ type: 'drawers', count: 7 }, { type: 'pair', count: 0 }] }] };
    callPlannerModel.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(recipe) });
    const { send, preview, projectUrl, revision, project, headers, root } = await fixture(18, undefined, { quick: true, images });
    expect(revision.quick).toBe(true);
    expect(revision.requirements).toBeUndefined();
    expect(callPlannerModel).toHaveBeenCalledOnce();
    const { project: next } = await saved(await post(root + '/turn', {
      projectId: project.id, baseRevisionId: revision.id, quick: true, requirements: { width: 800 },
    }, headers));
    expect(next.revision.actual.width).toBe(800);
    expect(read).not.toHaveBeenCalled();
    const { confirmation, report } = await preview();
    expect(report).toMatchObject({ revisionNumber: 1, revisionId: revision.id, dimensionsProposed: true,
      drawers: 7, doors: 2, dimensions: { width: 720, height: 1280, depth: 480 } });
    const newer = projectUrl + '/revisions/' + next.revision.id + '/production/copy.b3d';
    await rejected(await post(newer, confirmation, headers), 409);
    const response = await send('copy.b3d', confirmation);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-pero-production-revision')).toBe(revision.id);
    expect(hash(Buffer.from(await response.arrayBuffer()))).toBe(report.candidateSha256);
    expect((await saved(await fetch(projectUrl, { headers }))).project).toEqual(next);
    expect(callPlannerModel).toHaveBeenCalledOnce();
  });

  it('не принимает запись с повреждённым отпечатком или чужим владельцем за отсутствие решения', async () => {
    const { send, decide } = await fixture(16, measurements);
    const { current } = await decide(null, true);
    const { pool } = resources();
    await pool.query("UPDATE cad_approval3d_engineering SET request_hash='other' WHERE id=$1", [current.id]);
    await rejected(await send('prepare', prepare), 409);
    await pool.query("UPDATE cad_approval3d_engineering SET owner_key='employee:bob' WHERE id=$1", [current.id]);
    await rejected(await send('prepare', prepare), 409);
    expect(read).not.toHaveBeenCalled();
  });

  it('перепроверяет образец, индекс и доступ непосредственно перед выдачей', async () => {
    const { send, preview } = await fixture();
    const { confirmation } = await preview();
    const changed = { ...kit(16)!, indexSha256: 'b'.repeat(64) };
    read.mockResolvedValue(changed);
    await rejected(await send('copy.b3d', confirmation), 409);
    read.mockResolvedValueOnce(kit(16)).mockResolvedValueOnce({ ...kit(16)!, reference: sample18 });
    await rejected(await send('copy.b3d', confirmation), 409);
    read.mockResolvedValueOnce(kit(16)).mockRejectedValueOnce(new Error('private kit.json'));
    await rejected(await send('copy.b3d', confirmation), 409);
    read.mockImplementationOnce(async () => {
      allowed.mockReturnValue(false);
      return kit(16);
    });
    await rejected(await send('copy.b3d', confirmation), 409);
  });

  it('отказывает в выдаче после изменения выбранного среза с тем же номером и идентификатором', async () => {
    const { send, preview, revision } = await fixture();
    const { confirmation } = await preview();
    read.mockImplementationOnce(async () => {
      await resources().pool.query(
        'UPDATE cad_approval3d_revisions SET spec=spec || $2::jsonb WHERE id=$1',
        [revision.id, { _approvalRequirements: measurements }]);
      return kit(16);
    });
    await rejected(await send('copy.b3d', confirmation), 409);
    await rejected(await send('copy.b3d', confirmation), 409);
  });

  it('запрещает повторную подготовку и скачивание эскиза на время расчёта', async () => {
    const { send, path, headers } = await fixture();
    let another: Response | undefined;
    let sketch: Response | undefined;
    read.mockImplementationOnce(async () => {
      another = await send('prepare', prepare);
      sketch = await fetch(path + '/sketch.b3d', { headers });
      return kit(16);
    });
    expect((await saved(await send('prepare', prepare))).status).toBe('review');
    expect(another?.headers.get('x-pero-production-busy')).toBe('1');
    await rejected(another!, 409);
    await rejected(sketch!, 409);
    expect((await saved(await send('prepare', prepare))).status).toBe('review');
  });

  it('проверяет сессию сотрудника после расчёта', async () => {
    const { send, preview } = await fixture();
    const { confirmation } = await preview();
    const { app } = resources();
    const session = await app.inject({ method: 'POST', url: '/api/web/session', payload: { token: 'test-invite-alice' } });
    expect(session.statusCode).toBe(200);
    const headers = { cookie: session.cookies.map(({ name, value }) => `${name}=${value}`).join('; ') };
    read.mockImplementationOnce(async () => {
      await app.inject({ method: 'DELETE', url: '/api/web/session', headers });
      return kit(16);
    });
    await rejected(await send('copy.b3d', confirmation, headers), 401);
  });
});
