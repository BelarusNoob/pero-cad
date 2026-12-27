import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { cadWebEnabled, useCadWebFixture } from './cad-web-fixture.js';

const chest = {
  name: 'Комод', size: [800, 720, 440],
  cabinets: [{ id: 'unit', sections: [{ rows: [{ kind: 'drawer', count: 2 }] }] }],
};
const bottom = 'unit.s1.r1.face', top = 'unit.s1.r2.face';
const seam = { seam: [bottom, top] };
const lower = {
  id: 'lower', label: 'Личная отметка до шва', source: 'drawing', axis: 'y',
  from: { part: bottom, edge: 'min' }, to: seam, mm: 358.5,
};
const upper = {
  id: 'upper', label: 'Личная отметка выше шва', source: 'calculated', axis: 'y',
  from: seam, to: { part: top, edge: 'max' }, mm: 358.5,
};
const spec = { ...chest, controlDimensions: [lower, upper] };
const recipe = {
  kind: 'case', name: 'Комод', size: chest.size, bands: [{ columns: [{ type: 'drawers', count: 2 }] }],
  controlDimensions: [{
    id: 'cover', label: 'Замер крышки сотрудником', source: 'confirmed', axis: 'x',
    from: { part: 'top', edge: 'min' }, to: { part: 'top', edge: 'max' }, mm: 800,
  }],
};

describe.skipIf(!process.env.BAZIS_WEB_TEST_DATABASE_URL)('Контрольные размеры редакций через HTTP и PostgreSQL', () => {
  const { resources, callPlannerModel, nativeExportCount } = useCadWebFixture();
  beforeAll(() => { vi.stubEnv('PERO_CONSTRUCTION_INDEX', ''); });
  afterAll(() => { vi.unstubAllEnvs(); });

  function request(path: string, body?: object, token?: string) {
    const { httpOrigin, alice } = resources();
    return fetch(httpOrigin + '/api/web/approval3d/' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(token ? { 'x-pero-approval-token': token } : { cookie: alice }),
        ...(body && { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }),
      },
      body: body && JSON.stringify(body),
    });
  }

  async function turn(body: object) {
    const response = await request('turn', body);
    const data = await response.json();
    expect(response.status, data.error).toBe(200);
    return data.project;
  }

  it('сохраняет цепочку по исходной редакции, запрещает потерю размера и скрывает подписи от гостя', async () => {
    const first = await turn({ importSpec: spec });
    const base = { projectId: first.id, baseRevisionId: first.currentId };
    const path = 'projects/' + first.id;
    const width = { ...lower, axis: 'x', id: 'width', to: { part: bottom, edge: 'max' }, mm: 797 };
    const added = await turn({ ...base, importSpec: { ...chest, controlDimensions: [upper, lower, width] } });
    expect(added.revision.scene.controlDimensions).toEqual([upper, lower, width]);
    for (const change of [
      { importSpec: chest, instruction: 'Другой вариант' },
      { importSpec: { ...chest, controlDimensions: [lower] } },
      { importSpec: { ...chest, controlDimensions: [lower, { ...upper, mm: 361.5 }] } },
      { importSpec: { ...chest, controlDimensions: [lower, { ...upper, source: 'confirmed' }] } },
      { importSpec: spec, baseRevisionId: added.currentId },
    ]) expect((await request('turn', { ...base, ...change })).status).toBe(422);
    const branch = await turn({ ...base, instruction: 'Перекрась фасад верхнего ящика в #abcdef' });
    expect(branch.revisions).toHaveLength(3);
    expect(branch.revision.scene.controlDimensions).toEqual([lower, upper]);
    const history = await (await request(path + '?revisionId=' + added.currentId)).json();
    expect(history.project.revision.scene.controlDimensions).toEqual([upper, lower, width]);
    const share = await request(path + '/share', { revisionId: branch.currentId });
    expect(share.status).toBe(200);
    const guest = await request('guest', undefined, (await share.json()).token);
    expect(guest.status).toBe(200);
    expect(await guest.text()).not.toMatch(/controlDimensions|Личная отметка|"seam"/u);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('проверяет ответ ИИ до записи и наследует замеры на сервере', async () => {
    const first = await turn({ importSpec: spec });
    const base = { projectId: first.id, baseRevisionId: first.currentId, quick: false };
    const answer = (value: object) => ({ role: 'assistant' as const, content: JSON.stringify({ spec: value }) });
    callPlannerModel.mockResolvedValue(answer({ ...chest, size: [800, 726, 440] }));
    const failed = await request('turn', { ...base, instruction: 'Измени высоту до 726 мм' });
    expect(failed.status).toBe(422);
    expect((await failed.json()).error).toContain(lower.label);
    callPlannerModel.mockResolvedValue(answer({ ...chest, size: [820, 720, 440] }));
    const next = await turn({ ...base, instruction: 'Измени ширину до 820 мм' });
    expect(next.revisions).toHaveLength(2);
    expect(next.revision.scene.controlDimensions).toEqual([lower, upper]);
    for (const [call] of callPlannerModel.mock.calls)
      expect(JSON.stringify(call.messages)).not.toMatch(/controlDimensions|Личная отметка|"seam"/u);
  });

  it('сверяет размеры до и после локальной правки по рецепту', async () => {
    const first = await turn({ importRecipe: recipe });
    const base = { projectId: first.id, baseRevisionId: first.currentId };
    expect((await request('turn', { ...base, requirements: { width: 820 } })).status).toBe(422);
    const resized = await turn({ ...base, requirements: { height: 780 } });
    expect(resized.revision).toMatchObject({ number: 2, canResize: true, scene: { controlDimensions: recipe.controlDimensions } });
    expect(callPlannerModel).not.toHaveBeenCalled();
    if (cadWebEnabled) {
      const file = await request('projects/' + first.id + '/revisions/' + resized.currentId + '/sketch.b3d');
      expect(file.status).toBe(200);
      expect(Buffer.from(await file.arrayBuffer()).subarray(0, 4).toString()).toBe('BZ85');
    }
  });

  it.each(['recipe', 'scene', 'spec', 'recipeOnly'])('повреждённые размеры в %s блокируют правку и скачивание до внешнего вызова', async field => {
    const first = await turn({ importRecipe: recipe });
    const base = { projectId: first.id, baseRevisionId: first.currentId };
    const exports = nativeExportCount();
    await resources().pool.query(`
      UPDATE cad_approval3d_revisions SET
        spec = CASE WHEN $2='recipe' THEN spec #- '{_approvalRecipe,controlDimensions}'
                    WHEN $2 IN ('spec','recipeOnly') THEN spec - 'controlDimensions' ELSE spec END,
        scene = CASE WHEN $2 IN ('scene','recipeOnly') THEN scene - 'controlDimensions' ELSE scene END
      WHERE id=$1
    `, [first.currentId, field]);
    const path = 'projects/' + first.id;
    const download = await request(path + '/revisions/' + first.currentId + '/sketch.b3d');
    expect(download.status).toBe(422);
    expect(download.headers.has('content-disposition')).toBe(false);
    expect(nativeExportCount()).toBe(exports);
    expect((await request('turn', { ...base, instruction: 'Другой вариант', importSpec: chest })).status).toBe(422);
    expect((await request('turn', { ...base, instruction: 'Покажи корпус' })).status).toBe(422);
    expect(callPlannerModel).not.toHaveBeenCalled();
    expect((await (await request(path)).json()).project.revisions).toHaveLength(1);
  });
});
