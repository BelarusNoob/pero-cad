import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useCadWebFixture } from './cad-web-fixture.js';

const importRecipe = {
  kind: 'case', name: 'Учебная тумба', size: [670, 790, 520], handle: 'knob',
  bands: [{ columns: [{ type: 'drawers', count: 2 }] }],
};
const box = { bottom: 'insetRear' as const, wallMm: 14, bottomMm: 13, gapMm: 9, depthMm: 380, travelMm: 345, riseMm: 10 };
const template = {
  maker: 'Пример', article: 'Demo/390', nominalMm: 390, physicalDepthMm: 405, box,
  minWidthExclusiveMm: 205, supportThicknessMm: [16, 18], facadeThicknessMm: 18, facadeOffsetZMm: 2,
  clipAdjustmentZMm: 2, baseOffsetYMm: 19, meshMinY: -15, meshMaxY: 41, meshMinZ: -392, reservedAboveWallMm: 1,
};
const command = { version: 1 };

describe.skipIf(!process.env.BAZIS_WEB_TEST_DATABASE_URL)('Примерка направляющих через HTTP и PostgreSQL', () => {
  const allowed = vi.fn((owner: string) => owner === 'employee:alice');
  const recheck = vi.fn(async () => {});
  const read = vi.fn(async () => ({ templates: [template], recheck }));
  const { resources, callPlannerModel, nativeExportCount } = useCadWebFixture(
    { allowed, read: async () => undefined }, undefined, { read });
  beforeEach(() => {
    allowed.mockReset();
    recheck.mockReset();
    read.mockReset();
  });

  async function fixture() {
    const { httpOrigin, alice } = resources();
    const root = httpOrigin + '/api/web/approval3d';
    const post = (url: string, value: string | object, cookie = alice) => fetch(url, {
      method: 'POST', headers: { cookie, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: typeof value === 'string' ? value : JSON.stringify(value),
    });
    const creation = await post(root + '/turn', { importRecipe });
    expect(creation.status).toBe(200);
    const { project } = await creation.json();
    const projectUrl = root + '/projects/' + project.id;
    const url = projectUrl + '/revisions/' + project.currentId + '/production/runners';
    const snapshot = () => fetch(projectUrl, { headers: { cookie: alice } }).then(r => r.json());
    const send = (body: object | string = command, cookie = alice, suffix = '') => post(url + suffix, body, cookie);
    return { send, project, snapshot };
  }

  async function reject(response: Response, status: number) {
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.has('content-disposition')).toBe(false);
    const body = await response.json();
    expect(body).toEqual({ error: expect.any(String) });
    expect(body.error).not.toMatch(/employee|private|manifest|Demo|Пример|Учебн|390|sha256|\.b3d/iu);
  }

  it('показывает только замеры своей редакции без решения, экспорта и изменения проекта', async () => {
    const { project, send, snapshot } = await fixture();
    const before = await snapshot();
    const exports = nativeExportCount();
    const response = await send();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.json()).toEqual({
      version: 1, kind: 'drawer-runner-options', projectId: project.id, revisionId: project.currentId, number: 1,
      installed: false, releaseAllowed: false, count: 2,
      items: [{ maker: template.maker, article: template.article, nominalMm: 390, physicalDepthMm: 405, box,
        measured: 2, status: 'change', issues: [], minimumGap: {
          depthMm: expect.any(Number), widthMm: expect.any(Number), wallHeightMm: expect.any(Number),
        } }],
    });
    expect(recheck).toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
    expect(nativeExportCount()).toBe(exports);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('отказывает без приглашения, допуска и владения до чтения библиотеки', async () => {
    const { send } = await fixture();
    await reject(await send(command, ''), 401);
    await reject(await send(command, resources().bob), 403);
    allowed.mockReturnValue(true);
    await reject(await send(command, resources().bob), 404);
    expect(read).not.toHaveBeenCalled();
  });

  it('отклоняет пути, параметры, подмену версии и дубли полей', async () => {
    const { send } = await fixture();
    for (const body of [{ ...command, path: 'private' }, { ...command, article: 'Demo' },
      '{"version":0,"version":1}', '{"version":1.0}', { version: 2 }]) {
      await reject(await send(body), 422);
    }
    await reject(await send(command, resources().alice, '?x=1'), 400);
    expect(read).not.toHaveBeenCalled();
  });

  it('не раскрывает сбои проверки, снятый доступ и устаревшие данные', async () => {
    const { send, project } = await fixture();
    read.mockRejectedValueOnce(new Error('private/manifest.json'));
    await reject(await send(), 422);
    recheck.mockRejectedValueOnce(new Error('private/example.b3d'));
    await reject(await send(), 422);
    read.mockImplementationOnce(async () => {
      allowed.mockReturnValue(false);
      return { templates: [template], recheck };
    });
    await reject(await send(), 403);
    allowed.mockReturnValue(true);
    read.mockImplementationOnce(async () => {
      await resources().pool.query('UPDATE cad_approval3d_revisions SET number=number+1 WHERE id=$1', [project.currentId]);
      return { templates: [template], recheck };
    });
    await reject(await send(), 409);
  });
});
