import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { cadWebEnabled, useCadWebFixture } from './cad-web-fixture.js';
import { assemblySample, makeAssemblyFixture } from '../../scripts/acceptance/fixtures/approval-assembly.mjs';
import type { AssemblyReport } from '../../apps/api/src/web/approval3d-assembly.js';

const desk = {
  kind: 'desk', name: 'Стол с тумбой', size: [1360, 770, 620], top: 'flush', handle: 'none',
  desk: { pedestal: 'left', support: 'none', pedestalWidth: 430 },
  bands: [{ columns: [{ type: 'drawers', count: 2 }] }],
};
const measurements = { width: 1360, height: 770, depth: 620, carcassThicknessMm: 18 };
const legs = { kind: 'legs', side: 'right' };
const base = (project: { id: string; currentId: string }) => ({ projectId: project.id, baseRevisionId: project.currentId });

describe.skipIf(!process.env.BAZIS_WEB_TEST_DATABASE_URL)('Опирание стола через HTTP и PostgreSQL', () => {
  const { resources, callPlannerModel, nativeExportCount } = useCadWebFixture();
  let images: object[];
  beforeAll(async () => {
    vi.stubEnv('PERO_CONSTRUCTION_INDEX', '');
    const png = await sharp({ create: { width: 42, height: 38, channels: 3, background: '#8b7662' } }).png().toBuffer();
    images = [{ name: 'Стол.png', mime: 'image/png', data: png.toString('base64') }];
  });
  afterAll(() => { vi.unstubAllEnvs(); });

  function request(path: string, body?: object, key = randomUUID(), headers: Record<string, string> = { cookie: resources().alice }) {
    return fetch(resources().httpOrigin + '/api/web/approval3d/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { ...headers, ...(body && { 'Content-Type': 'application/json', 'Idempotency-Key': key }) },
      body: body && JSON.stringify(body),
    });
  }

  async function project(path: string, body?: object, key = randomUUID()) {
    const response = await request(path, body, key);
    const data = await response.json();
    expect(response.status, data.error).toBe(200);
    return data.project;
  }

  it.each([true, false])('выделяет свободную сторону и принимает решение без новой генерации, quick=%s', async quick => {
    callPlannerModel.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(desk) });
    const first = await project('turn', { images, quick: true });
    const path = 'projects/' + first.id;
    expect(first.revision.deskSupport).toMatchObject({
      status: 'unresolved', side: 'right', pedestal: 'left', question: expect.any(String),
    });
    expect(first.revision.answer).toContain(first.revision.deskSupport.question);
    expect(first.revision.deskSupport).not.toHaveProperty('kind');
    expect(first.revision.requirements).toBeUndefined();
    const key = randomUUID();
    const change = { ...base(first), quick, images, requirements: { deskSupport: legs } };
    const next = await project('turn', change, key);
    expect(next.revision.deskSupport).toEqual({ ...legs, pedestal: 'left', status: 'confirmed' });
    expect(next.revision.answer).not.toContain(first.revision.deskSupport.question);
    expect(next.revision.requirements).toEqual(change.requirements);
    expect(next.revision.actual).toEqual(first.revision.actual);
    expect(next.revision.scene.motions).toEqual(first.revision.scene.motions);
    expect(next.revision.scene.parts).toHaveLength(first.revision.scene.parts.length + 2);
    expect((await project('turn', change, key)).revision).toEqual(next.revision);
    expect((await request('turn', { ...change, requirements: { deskSupport: { kind: 'metal' } } }, key)).status).toBe(409);
    const changed = await project('turn', { ...base(next), instruction: 'Поставь справа опору из плиты', quick });
    expect(changed.revision.requirements).toMatchObject({ deskSupport: { kind: 'panel', side: 'right' } });
    expect(changed.revision.deskSupport).toMatchObject({ status: 'confirmed', kind: 'panel' });
    expect((await project(path + '?revisionId=' + first.currentId)).revision).toEqual(first.revision);
    expect((await project(path + '?revisionId=' + next.currentId)).revision).toEqual(next.revision);
    expect((await project(path)).revisions).toHaveLength(3);
    expect(callPlannerModel).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('выводит сторону до первого фото и сохраняет решение при перекраске и повторе формы, quick=%s', async quick => {
    callPlannerModel.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(desk) });
    const first = await project('turn', { images, quick, requirements: { ...measurements, deskSupport: { kind: 'legs' } } });
    const requirements = { ...measurements, deskSupport: legs };
    expect(first.revision.requirements).toEqual(requirements);
    expect(first.revision.deskSupport).toEqual({ status: 'confirmed', pedestal: 'left', ...legs });
    const painted = await project('turn', {
      ...base(first), quick, requirements, instruction: 'Перекрась фасад верхнего ящика в #26487b',
    });
    expect(painted.revision.changes).toMatchObject({ finish: 1, geometry: 0, added: 0, removed: 0 });
    expect(painted.revision.deskSupport).toEqual(first.revision.deskSupport);
    const resized = await project('turn', { ...base(painted), quick, requirements: { width: 1400 } });
    expect(resized.revision.requirements).toEqual({ ...requirements, width: 1400 });
    expect(resized.revision.deskSupport).toEqual(first.revision.deskSupport);
    expect(resized.revision.changes.finish).toBe(0);
    expect(callPlannerModel).toHaveBeenCalledTimes(1);
  });

  it('не удваивает число ножек и учитывает ответ о стороне тумбы в сохранённой редакции', async () => {
    const free = await project('turn', { importRecipe: {
      ...desk, bands: [], desk: { pedestal: 'none', support: 'metal' },
    } });
    expect((await request('turn', { ...base(free), instruction: 'Сделай две ножки' })).status).toBe(422);
    const four = await project('turn', { ...base(free), instruction: 'Слева и справа по две ножки' });
    expect(four.revision.deskSupport).toEqual({ kind: 'legs', status: 'confirmed', pedestal: 'none', side: 'both' });
    const first = await project('turn', { importRecipe: desk });
    const confirmed = await project('turn', { ...base(first), instruction: 'Тумба слева, ножки справа' });
    expect(confirmed.revision.requirements).toEqual({ deskSupport: legs });
    expect((await request('turn', { ...base(confirmed), instruction: 'Тумба справа, ножки слева' })).status).toBe(422);
    expect(await project('projects/' + first.id)).toEqual(confirmed);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it.each([true, false])('явно меняет местами тумбу и подтверждённые ножки без повторного вызова ИИ, quick=%s', async quick => {
    const importRecipe = { ...desk, desk: { ...desk.desk, support: 'legs' } };
    const requirements = { ...measurements, deskSupport: legs };
    const first = await project('turn', { importRecipe, requirements });
    const move = 'Перенеси тумбу направо';
    const turn = { ...base(first), quick, requirements };
    const incomplete = await request('turn', { ...turn, instruction: move });
    expect(incomplete.status).toBe(422);
    expect((await incomplete.json()).error).toMatch(/ножки слева/iu);
    const instruction = move + (quick ? ', ножки слева' : ' и ножки налево');
    const conflict = { ...requirements, deskSupport: { kind: 'panel', side: 'left' } };
    expect((await request('turn', { ...turn, instruction, requirements: conflict })).status).toBe(422);
    expect((await request('turn', { ...turn, instruction, requirements: { ...requirements, width: 1400 } })).status).toBe(422);
    expect(await project('projects/' + first.id)).toEqual(first);
    const next = await project('turn', { ...turn, instruction });
    expect(next.revision.deskSupport).toEqual({ kind: 'legs', side: 'left', status: 'confirmed', pedestal: 'right' });
    expect(next.revision.requirements).toEqual({ ...measurements, deskSupport: { ...legs, side: 'left' } });
    expect(next.revision.actual).toEqual(first.revision.actual);
    expect(next.revision.scene.motions).toHaveLength(2);
    const back = await project('turn', {
      ...base(next), quick, requirements: next.revision.requirements,
      instruction: 'Перенеси тумбу налево, ножки справа и смени цвет только столешницы на #123456',
    });
    expect(back.revision.deskSupport).toEqual(first.revision.deskSupport);
    expect(back.revision.requirements).toEqual(requirements);
    const top = back.revision.scene.parts.find((part: { id: string }) => part.id === 'top');
    expect(back.revision.scene.materials[top.material].color).toBe('#123456');
    expect((await project('projects/' + first.id + '?revisionId=' + first.currentId)).revision).toEqual(first.revision);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('не подписывает догадку из соседнего предложения даже при совпадении с фото', async () => {
    const observation = { ...desk, desk: { ...desk.desk, support: 'legs' } };
    for (const instruction of ['Не уверен, справа две ножки', 'Справа две ножки. Пока не подтверждаю', 'Как вариант, справа две ножки']) {
      const turn = { images, quick: true, instruction };
      const rejected = await request('turn', { ...turn, requirements: { deskSupport: legs } });
      expect(rejected.status).toBe(422);
      callPlannerModel.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(observation) });
      const first = await project('turn', turn);
      expect(first.revision.deskSupport).toMatchObject({ status: 'proposed', ...legs });
      expect(first.revision.requirements).toBeUndefined();
    }
    expect(callPlannerModel).toHaveBeenCalledTimes(3);
  });

  it('не подтверждает число ножек и стоек, несовместимое с выбором по фото', async () => {
    for (const [kind, instruction] of [
      ['legs', 'Поставь одну прямую ножку справа'], ['legs', 'Поставь одну деревянную ножку справа'],
      ['legs', 'Справа установи три тонких металлических ножки'], ['legs', 'Установи 5 ножек справа'],
      ['legs', 'Справа поставь только одну прямую деревянную ножку'], ['splayed', 'Поставь одну наклонную стойку справа'],
    ]) {
      const requirements = { ...measurements, deskSupport: { kind, side: 'right' } };
      const rejected = await request('turn', { images, quick: false, instruction, requirements });
      expect(rejected.status, instruction).toBe(422);
    }
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('отказывает при отрицании плиты и одной стойке, подтверждает совпадение полного задания', async () => {
    const requirements = { ...measurements, deskSupport: { kind: 'panel', side: 'right' } };
    const turn = { images, quick: true, requirements };
    for (const instruction of ['Боковая панель справа не нужна', 'Убери боковую панель справа',
      'Стол с тумбой слева, справа не ставь плиту', 'Справа одна стойка']) {
      const rejected = await request('turn', { ...turn, instruction });
      expect(rejected.status, instruction).toBe(422);
    }
    expect(callPlannerModel).not.toHaveBeenCalled();
    callPlannerModel.mockResolvedValueOnce({ role: 'assistant', content: JSON.stringify(desk) });
    const first = await project('turn', { ...turn, instruction: 'Боковая панель справа' });
    expect(first.revision.requirements).toEqual(requirements);
    expect(first.revision.deskSupport).toEqual({ status: 'confirmed', kind: 'panel', side: 'right', pedestal: 'left' });
    expect(callPlannerModel).toHaveBeenCalledTimes(1);
  });

  it('не подтверждает опору из рецепта без решения сотрудника и не раскрывает его гостю', async () => {
    const importRecipe = { ...desk, desk: { ...desk.desk, support: 'legs' } };
    const first = await project('turn', { importRecipe, requirements: measurements });
    expect(first.revision.deskSupport).toMatchObject({ ...legs, status: 'proposed' });
    const next = await project('turn', { ...base(first), requirements: { ...measurements, deskSupport: legs } });
    expect(next.revision.deskSupport).toMatchObject({ ...legs, status: 'confirmed' });
    expect(next.revision.scene.parts).toEqual(first.revision.scene.parts);
    const path = 'projects/' + first.id;
    const share = await request(path + '/share', { revisionId: next.currentId });
    const guest = { 'x-pero-approval-token': (await share.json()).token };
    const response = await request('guest', undefined, undefined, guest);
    expect(response.status).toBe(200);
    expect(await response.text()).not.toMatch(/deskSupport|_approval|requirements|pedestalWidth/iu);
    expect((await request(path, undefined, undefined, { cookie: resources().bob })).status).toBe(404);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('отклоняет чужие поля, противоречия и неподходящую сторону до обращения к модели', async () => {
    const first = await project('turn', { importRecipe: desk });
    const requirements = { deskSupport: legs };
    for (const deskSupport of [null, true, 'legs', {}, { ...legs, confirmed: true }, { ...legs, side: 'free' }])
      expect((await request('turn', { images, requirements: { deskSupport } })).status).toBe(400);
    for (const body of [
      { images, instruction: 'Справа поставь металлическую раму', requirements },
      { ...base(first), requirements: { deskSupport: { kind: 'panel', side: 'left' } } },
      { ...base(first), instruction: 'Поставь справа одну ножку' },
      { importRecipe: { ...desk, deskSupport: { ...legs, confirmed: true } } },
    ]) expect((await request('turn', body)).status).toBe(422);
    expect(await project('projects/' + first.id)).toEqual(first);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  const sample = makeAssemblyFixture();
  const referenceSha256 = createHash('sha256').update(sample).digest('hex');
  function assembly(path: string, command: object) {
    const body = new FormData();
    body.append('command', JSON.stringify(command));
    body.append('reference', new Blob([new Uint8Array(sample)]), 'sample.b3d');
    return fetch(resources().httpOrigin + '/api/web/approval3d/' + path, {
      method: 'POST', headers: { cookie: resources().alice }, body,
    });
  }

  it.each([1200, 530])('сверяет допуск к сборке в ответе владельцу для плиты шириной %s без рецепта', async width => {
    const importSpec = {
      name: 'Пробный корпус', size: [width, 730, 500],
      cabinets: [{ id: 'cab', thickness: 18, size: [520, 710, 500], origin: [0, 0, 0],
        sections: [{ rows: [{ kind: 'open' }] }] }],
      parts: [{ id: 'lid', name: 'Плита', material: 'oak', size: [width, 20, 500], min: [0, 710, 0] }],
    };
    const requirements = { width, height: 730, depth: 500, carcassThicknessMm: 18 };
    const first = await project('turn', { importSpec, requirements });
    const path = 'projects/' + first.id;
    const engineering = path + '/revisions/' + first.currentId + '/engineering';
    const decision = await request(engineering, {
      expectedDecisionId: null, confirmed: true, mode: 'reference', order: 'Проверка',
      measurements: first.revision.actual, referenceSha256: 'a'.repeat(64),
    });
    const data = await decision.json();
    expect(decision.status, data.error).toBe(200);
    const { revision } = await project(path);
    expect(revision).toEqual(first.revision);
    expect(revision).not.toHaveProperty('deskSupport');
    expect(revision.carcass).toEqual({ thicknessMm: 18, panelCount: 4 });
    if (width === 1200) {
      expect(revision.deskSupportBlocked).toBe(true);
      const before = nativeExportCount();
      const response = await assembly(engineering + '/' + data.current.id + '/assembly/preview',
        { version: 1, revisionId: first.currentId, decisionId: data.current.id, referenceSha256 });
      expect(response.status).toBe(422);
      expect(nativeExportCount()).toBe(before);
    } else {
      expect(revision).not.toHaveProperty('deskSupportBlocked');
      if (cadWebEnabled) {
        const response = await assembly(engineering + '/' + data.current.id + '/assembly/preview',
          { version: 1, revisionId: first.currentId, decisionId: data.current.id, referenceSha256 });
        expect(response.status).toBe(200);
      }
    }
    const share = await request(path + '/share', { revisionId: first.currentId });
    const guest = await request('guest', undefined, undefined, { 'x-pero-approval-token': (await share.json()).token });
    expect(guest.status).toBe(200);
    expect(await guest.text()).not.toContain('deskSupport');
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it.each(['left', 'right'])('заменяет опору на наклонные стойки по названию из формы, тумба %s', async pedestal => {
    const first = await project('turn', { importRecipe: { ...desk, desk: { ...desk.desk, pedestal } } });
    const side = pedestal === 'left' ? 'right' : 'left';
    const instruction = side === 'right' ? 'Наклонные стойки справа' : 'Поставь наклонные стойки слева';
    const changed = await project('turn', { ...base(first), instruction });
    expect(changed.revision.deskSupport).toEqual({ status: 'confirmed', kind: 'splayed', side, pedestal });
    expect(changed.revision.requirements.deskSupport).toEqual({ kind: 'splayed', side });
    expect(changed.revision.actual).toEqual(first.revision.actual);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it.each(['none', 'legs', 'wall'])('закрывает обе фазы сборки до проверки опоры %s, оставляет сравнение файлов', async variant => {
    const importRecipe = { ...desk, desk: { ...desk.desk, support: variant === 'legs' ? variant : 'none' } };
    const requirements = { ...measurements, ...(variant === 'wall' && { deskSupport: { kind: 'wall' } }) };
    const first = await project('turn', { importRecipe, requirements });
    const path = 'projects/' + first.id + '/revisions/' + first.currentId;
    const decision = await request(path + '/engineering', {
      expectedDecisionId: null, confirmed: true, mode: 'reference', order: 'Стол',
      measurements: first.revision.actual, referenceSha256: 'a'.repeat(64),
    });
    const data = await decision.json();
    expect(decision.status, data.error).toBe(200);
    const approved = path + '/engineering/' + data.current.id;
    expect((await request(approved + '/job')).status).toBe(200);
    const before = nativeExportCount();
    for (const route of ['preview', 'copy.b3d']) {
      const response = await assembly(approved + '/assembly/' + route,
        { version: 1, revisionId: first.currentId, decisionId: data.current.id, referenceSha256 });
      expect(response.status).toBe(422);
      expect((await response.json()).error).toMatch(/опор|опирани|стен/iu);
      expect(response.headers.has('content-disposition')).toBe(false);
    }
    expect(nativeExportCount()).toBe(before);
  });

  it.skipIf(!cadWebEnabled)('разрешает сборку после выбора опоры и сверяет её с решением при повторе', async () => {
    // Для головки образца нужен боковой свес над тумбой.
    const first = await project('turn', { importRecipe: { ...desk, top: 'overhang' }, requirements: measurements });
    const updated = await project('turn', { ...base(first), requirements: { deskSupport: { kind: 'legs' } } });
    expect(updated.revision.requirements.deskSupport).toEqual(legs);
    const path = 'projects/' + first.id + '/revisions/' + updated.currentId + '/engineering';
    const decision = await request(path, {
      expectedDecisionId: null, confirmed: true, mode: 'reference', order: 'Стол',
      measurements: updated.revision.actual, referenceSha256: 'a'.repeat(64),
    });
    const data = await decision.json();
    expect(decision.status, data.error).toBe(200);
    const url = path + '/' + data.current.id + '/assembly/';
    const command = { version: 1, revisionId: updated.currentId, decisionId: data.current.id, referenceSha256 };
    const response = await assembly(url + 'preview', command);
    const report = await response.json() as AssemblyReport;
    expect(response.status, JSON.stringify(report)).toBe(200);
    const targets = report.pairs.filter(p => p.edgeRole === 'base')
      .map(({ cabinetId, faceId, edgeId }) => ({ cabinetId, faceId, edgeId }));
    expect(targets).toHaveLength(2);
    const query = { ...command, sample: assemblySample, sketchSha256: report.sketchSha256, targets, offsets: { startMm: 84 } };
    const planned = await assembly(url + 'preview', query);
    const plan = await planned.json();
    expect(plan.issues).toEqual([]);
    expect(plan).toMatchObject({ status: 'review', releaseAllowed: false, planSha256: expect.any(String) });
    const confirmation = { ...query, planSha256: plan.planSha256, confirmed: true, materialConfirmed: true };
    const file = await assembly(url + 'copy.b3d', confirmation);
    expect(file.status).toBe(200);
    expect(file.headers.get('x-pero-assembly-release')).toBe('blocked');
    await file.arrayBuffer();
    const before = nativeExportCount();
    await resources().pool.query(`
      UPDATE cad_approval3d_revisions SET spec = spec #- '{_approvalRequirements,deskSupport}' WHERE id=$1
    `, [updated.currentId]);
    for (const route of ['preview', 'copy.b3d']) {
      const retried = await assembly(url + route, route === 'preview' ? query : confirmation);
      expect([409, 422]).toContain(retried.status);
      expect(retried.headers.has('content-disposition')).toBe(false);
    }
    expect(nativeExportCount()).toBe(before);
  });

  it('не переносит подтверждение инженера на другую геометрию с теми же размерами', async () => {
    const first = await project('turn', {
      importRecipe: { ...desk, desk: { ...desk.desk, support: 'legs' } },
      requirements: { ...measurements, deskSupport: legs },
    });
    const path = 'projects/' + first.id + '/revisions/' + first.currentId + '/engineering';
    const decision = await request(path, {
      expectedDecisionId: null, confirmed: true, mode: 'reference', order: 'Стол',
      measurements: first.revision.actual, referenceSha256: 'a'.repeat(64),
    });
    const data = await decision.json();
    expect(decision.status, data.error).toBe(200);
    const changed = await project('turn', { ...base(first), requirements: { deskSupport: { kind: 'panel' } } });
    expect(changed.revision.actual).toEqual(first.revision.actual);
    const { rowCount } = await resources().pool.query(`
      UPDATE cad_approval3d_revisions r SET spec=c.spec, scene=c.scene
      FROM cad_approval3d_revisions c WHERE r.id=$1 AND c.id=$2
    `, [first.currentId, changed.currentId]);
    expect(rowCount).toBe(1);
    const before = nativeExportCount();
    const response = await assembly(path + '/' + data.current.id + '/assembly/preview',
      { version: 1, revisionId: first.currentId, decisionId: data.current.id, referenceSha256 });
    expect(response.status).toBe(409);
    expect(nativeExportCount()).toBe(before);
  });

  it.skipIf(!cadWebEnabled)('сохраняет доступ к эскизу при неизвестном опирании', async () => {
    const first = await project('turn', { importRecipe: desk });
    const response = await request('projects/' + first.id + '/revisions/' + first.currentId + '/sketch.b3d');
    expect(response.status).toBe(200);
    expect(response.headers.get('x-pero-sketch-desk-support')).toBe('unresolved');
    expect(response.headers.has('content-disposition')).toBe(true);
  });
});
