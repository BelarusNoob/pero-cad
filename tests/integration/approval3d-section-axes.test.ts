import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { makeAssemblyFixture } from '../../scripts/acceptance/fixtures/approval-assembly.mjs';
import { cadWebEnabled, useCadWebFixture } from './cad-web-fixture.js';

const chest = {
  kind: 'case', name: 'Комод', size: [1160, 820, 490], top: 'flush', handle: 'none',
  bands: [2, 3].map(across => ({ columns: [{ type: 'drawers', count: 1, across }] })),
};
const upper = { kind: 'drawers', row: 1, xMm: [440.125] };
const lower = { kind: 'drawers', row: 2, xMm: [325, 748.5] };
const base = (project: { id: string; currentId: string }) => ({ projectId: project.id, baseRevisionId: project.currentId });
const revision = (project: { id: string; currentId: string }) => 'projects/' + project.id + '/revisions/' + project.currentId;

describe.skipIf(!process.env.BAZIS_WEB_TEST_DATABASE_URL)('Проверка осей секций через HTTP и PostgreSQL', () => {
  const { resources, callPlannerModel, nativeExportCount } = useCadWebFixture();

  function request(path: string, body?: object, headers: Record<string, string> = { cookie: resources().alice }) {
    return fetch(resources().httpOrigin + '/api/web/approval3d/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { ...headers, ...(body && { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }) },
      body: body && JSON.stringify(body),
    });
  }

  async function project(body: object | string) {
    const response = await (typeof body === 'string' ? request(body) : request('turn', body));
    const data = await response.json();
    expect(response.status, data.error).toBe(200);
    return data.project;
  }

  it.each([true, false])('различает предложение и подтверждение, пересчитывает по рядам без ИИ, quick=%s', async quick => {
    const first = await project({ importRecipe: chest, requirements: { width: 1160 } });
    expect(first.revision.sectionAxes).toEqual([
      { kind: 'drawers', row: 1, xMm: [580], leftMm: 0, rightMm: 1160, linkedRows: [1], pairSeams: [], status: 'proposed' },
      expect.objectContaining({ kind: 'drawers', row: 2, status: 'proposed' }),
    ]);
    const path = 'projects/' + first.id;
    const second = await project({ ...base(first), quick, requirements: { sectionAxes: [upper] } });
    expect(second.revision.sectionAxes).toMatchObject([{ ...upper, status: 'confirmed' }, { status: 'proposed' }]);
    const third = await project({ ...base(second), quick, instruction: 'Оси ящиков ряда 2 слева в мм 325 748,5' });
    expect(third.revision.requirements).toEqual({ width: 1160, sectionAxes: [upper, lower] });
    const resized = await project({ ...base(third), quick, requirements: { width: 1220, carcassThicknessMm: 16 } });
    expect(resized.revision.sectionAxes).toMatchObject([
      { ...upper, status: 'confirmed', rightMm: 1220 }, { ...lower, status: 'confirmed', rightMm: 1220 },
    ]);
    const changed = await project({ ...base(resized), quick, requirements: { sectionAxes: [{ ...upper, xMm: [523] }] } });
    expect(changed.revision.requirements).toEqual({ width: 1220, carcassThicknessMm: 16,
      sectionAxes: [{ ...upper, xMm: [523] }, lower] });
    const painted = await project({ ...base(changed), quick, requirements: changed.revision.requirements,
      instruction: 'Перекрась правый верхний фасад в #446167' });
    expect(painted.revision.changes).toMatchObject({ finish: 1, geometry: 0 });
    expect(painted.revision.sectionAxes).toEqual(changed.revision.sectionAxes);
    for (const prior of [first, second, third])
      expect((await project(path + '?revisionId=' + prior.currentId)).revision).toEqual(prior.revision);
    const share = await request(path + '/share', { revisionId: painted.currentId });
    const guest = await request('guest', undefined, { 'x-pero-approval-token': (await share.json()).token });
    expect(guest.status).toBe(200);
    expect(await guest.text()).not.toMatch(/sectionAxes|linkedRows|pairSeams|_approval/);
    expect((await request(path, undefined, { cookie: resources().bob })).status).toBe(404);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('не подменяет замер сотрудника отметкой ширины из файла даже после повторного открытия', async () => {
    const importRecipe = { ...chest, dimensionSources: { width: 'confirmed' } };
    const first = await project({ importRecipe });
    expect(first.revision.scene.dimensionSources.width).toBe('confirmed');
    expect(first.revision.requirements?.width).toBeUndefined();
    const response = await request('turn', { ...base(first), requirements: { sectionAxes: [upper] } });
    expect(response.status).toBe(422);
    expect((await response.json()).error).toMatch(/ширин/iu);
    expect(await project('projects/' + first.id)).toEqual(first);
    const next = await project({ ...base(first), requirements: { width: 1160, sectionAxes: [upper] } });
    expect(next.revision.requirements).toEqual({ width: 1160, sectionAxes: [upper] });
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('запоминает ширину из явного задания и применяет её при подтверждении осей', async () => {
    const first = await project({ importRecipe: chest, instruction: 'Ширина 1160 мм' });
    expect(first.revision.requirements?.width).toBe(1160);
    const next = await project({ ...base(first), requirements: { sectionAxes: [upper] } });
    expect(next.revision.requirements).toEqual({ width: 1160, sectionAxes: [upper] });
    const direct = await project({ importRecipe: chest });
    const combined = await project({ ...base(direct), instruction: 'Ширина 1160 мм', requirements: { sectionAxes: [lower] } });
    expect(combined.revision.requirements).toEqual({ width: 1160, sectionAxes: [lower] });
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it.each([true, false])('сохраняет замер из сообщения с фото и принимает новый с повтором прежней формы, quick=%s', async quick => {
    const png = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#849196' } }).png().toBuffer();
    const images = [{ name: 'Комод.png', mime: 'image/png', data: png.toString('base64') }];
    callPlannerModel.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(chest) });
    const first = await project({ images, quick, instruction: 'Комод. Ширина 1600 мм, высота 830 мм. Сделай по фото' });
    expect(first.revision.requirements.width).toBe(1600);
    const measured = await project({ ...base(first), quick, requirements: { sectionAxes: [upper] } });
    const painted = await project({ ...base(measured), quick, instruction: 'Перекрась правый верхний фасад в #446167' });
    expect(painted.revision.requirements).toEqual({ width: 1600, sectionAxes: [upper] });
    const instruction = 'Измени ширину до 1700 мм';
    const wider = await project({ ...base(painted), quick, instruction, requirements: quick ? painted.revision.requirements : undefined });
    expect(wider.revision.requirements).toEqual({ width: 1700, sectionAxes: [upper] });
    expect(wider.revision.actual.width).toBe(1700);
    expect(wider.revision.changes.finish).toBe(0);
    const conflict = await request('turn', { ...base(wider), quick, instruction, requirements: { width: 1500 } });
    expect(conflict.status).toBe(422);
    expect((await request('turn', { ...base(wider), quick, instruction: 'Измени ширину до 400 мм' })).status).toBe(422);
    expect(await project('projects/' + first.id)).toEqual(wider);
    expect(callPlannerModel).toHaveBeenCalledTimes(1);
  });

  it('не принимает условия из файла за подтверждение и требует явную ширину', async () => {
    const first = await project({ importRecipe: { ...chest, sectionAxes: [upper] } });
    expect(first.revision.sectionAxes[0]).toMatchObject({ ...upper, status: 'proposed' });
    expect(first.revision.requirements).toBeUndefined();
    const response = await request('turn', { ...base(first), requirements: { sectionAxes: [upper] } });
    expect(response.status).toBe(422);
    expect((await response.json()).error).toMatch(/ширин/iu);
    const next = await project({ ...base(first), requirements: { width: 1160, sectionAxes: [lower] } });
    expect(next.revision.sectionAxes).toMatchObject([{ ...upper, status: 'proposed' }, { ...lower, status: 'confirmed' }]);
    expect(next.revisions).toHaveLength(2);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('отклоняет подмену статуса, неверный ряд, конфликт формы и координаты за пределами модели до записи', async () => {
    const first = await project({ importRecipe: chest, requirements: { width: 1160 } });
    for (const sectionAxes of [[], [upper, upper], [{ ...upper, status: 'confirmed' }], [{ ...upper, xMm: ['415'] }],
      [{ ...lower, xMm: [720, 340] }]]) {
      expect((await request('turn', { ...base(first), requirements: { sectionAxes } })).status).toBe(400);
    }
    for (const patch of [
      { requirements: { sectionAxes: [{ ...upper, row: 3 }] } },
      { requirements: { sectionAxes: [{ ...upper, xMm: [110, 340] }] } },
      { requirements: { width: 730, sectionAxes: [lower] } },
      { requirements: { sectionAxes: [upper] }, instruction: 'Оси ящиков ряда 1 слева в мм 599' },
      { instruction: 'Оси ящиков ряда 2 слева в мм 325, 740' },
    ]) expect((await request('turn', { ...base(first), ...patch })).status).toBe(422);
    expect(await project('projects/' + first.id)).toEqual(first);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('уточняет неоднозначные команды про швы и перегородки до вызова ИИ', async () => {
    const first = await project({ importRecipe: chest, requirements: { width: 1160 } });
    for (const instruction of ['ось X первого шва 600 мм', 'Сдвинь перегородку на 600 мм от левого края',
      'Установи второй шов на 520 мм', 'Поставь ось перегородки на 50 см']) {
      const response = await request('turn', { ...base(first), instruction });
      expect(response.status).toBe(422);
      expect((await response.json()).error).toMatch(/Оси ящиков ряда 1/iu);
    }
    expect(await project('projects/' + first.id)).toEqual(first);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('проверяет согласие на общие перегородки до расчёта', async () => {
    const importRecipe = { ...chest, bands: [{ columns: [{ type: 'drawers', across: 2, count: 2 }] }] };
    const first = await project({ importRecipe, requirements: { width: 1160 } });
    const second = { ...upper, row: 2 };
    for (const sectionAxes of [[upper], [upper, { ...second, xMm: [540] }]])
      expect((await request('turn', { ...base(first), requirements: { sectionAxes } })).status).toBe(422);
    const changed = await project({ ...base(first), requirements: { sectionAxes: [upper, second] } });
    expect(changed.revision.sectionAxes).toMatchObject([upper, second].map(row => ({
      ...row, linkedRows: [1, 2], status: 'confirmed',
    })));
    expect(changed.revisions).toHaveLength(2);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it.each([{}, { carcassThicknessMm: 18 }])('проверяет выбранную редакцию до правки и скачивания с параметрами %j', async extra => {
    const requirements = { width: 1160, ...extra, sectionAxes: [upper] };
    const mismatch = await request('turn', { importRecipe: chest, requirements });
    expect(mismatch.status).toBe(422);
    expect((await mismatch.json()).error).toMatch(/оси/iu);
    const first = await project({ importRecipe: { ...chest, sectionAxes: [upper] }, requirements });
    const url = revision(first) + '/sketch.b3d';
    if (cadWebEnabled) {
      const file = await request(url);
      expect(file.status).toBe(200);
      expect(file.headers.get('x-pero-sketch-sections')).toBe('1');
      const bytes = Buffer.from(await file.arrayBuffer());
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.headers.get('x-pero-sketch-sha256'));
    }
    const before = nativeExportCount();
    await resources().pool.query(`
      UPDATE cad_approval3d_revisions SET spec=jsonb_set(spec,'{_approvalRequirements,sectionAxes,0,xMm,0}','501')
      WHERE id=$1
    `, [first.currentId]);
    expect((await request('projects/' + first.id)).status).toBe(422);
    expect((await request('turn', { ...base(first), requirements: { width: 1200 } })).status).toBe(422);
    const failed = await request(url);
    expect(failed.status).toBe(422);
    expect(failed.headers.has('content-disposition')).toBe(false);
    expect(nativeExportCount()).toBe(before);
  });

  it('не переносит решение инженера на другие оси при тех же габаритах и движениях', async () => {
    const source = await project({ importRecipe: chest,
      requirements: { width: 1160, height: 820, depth: 490, carcassThicknessMm: 18 } });
    const first = await project({ ...base(source), requirements: { sectionAxes: [upper] } });
    const path = revision(first) + '/engineering';
    const decision = await request(path, {
      expectedDecisionId: null, confirmed: true, mode: 'reference', order: 'Комод',
      measurements: first.revision.actual, referenceSha256: 'a'.repeat(64),
    });
    const data = await decision.json();
    expect(decision.status, data.error).toBe(200);
    const next = await project({ ...base(first), requirements: { sectionAxes: [{ ...upper, xMm: [457] }] } });
    expect(next.revision.actual).toEqual(first.revision.actual);
    await resources().pool.query(`
      UPDATE cad_approval3d_revisions r SET spec=c.spec, scene=c.scene
      FROM cad_approval3d_revisions c WHERE r.id=$1 AND c.id=$2
    `, [first.currentId, next.currentId]);
    const before = nativeExportCount();
    const sample = makeAssemblyFixture();
    const referenceSha256 = createHash('sha256').update(sample).digest('hex');
    const body = new FormData();
    body.append('command', JSON.stringify({ version: 1, revisionId: first.currentId, decisionId: data.current.id, referenceSha256 }));
    body.append('reference', new Blob([new Uint8Array(sample)]), 'sample.b3d');
    const response = await fetch(resources().httpOrigin + '/api/web/approval3d/' + path + '/' + data.current.id + '/assembly/preview',
      { method: 'POST', headers: { cookie: resources().alice }, body });
    expect(response.status).toBe(409);
    expect(nativeExportCount()).toBe(before);
  });
});
