import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ApprovalScene } from '../../scripts/approval3d/geometry.mjs';
import { useCadWebFixture } from './cad-web-fixture.js';

const requirements = { width: 540, height: 710, drawers: 3, drawerDirection: 'front' };
const observation = {
  kind: 'round', name: 'Тумба', size: [520, 690, 520], drawerCount: 3, base: 'legs', baseHeight: 105,
  handle: 'knob', rim: true, wood: true, frontColor: '#563516', hardwareColor: '#A67641',
};
const plain = {
  name: 'Тумба', size: [540, 710, 415],
  cabinets: [{ id: 'cab', sections: [{ rows: [{ kind: 'drawer', count: 3 }] }] }],
};
const reply = (value: object) => ({ role: 'assistant' as const, content: JSON.stringify(value) });
const base = (project: { id: string; currentId: string }) => ({ projectId: project.id, baseRevisionId: project.currentId });
const edit = 'Сверху это круглая тумба, переделай корпус целиком';
function expectNoDeskSupport(revision: { answer: string }) {
  expect(revision).not.toHaveProperty('deskSupport');
  expect(revision).not.toHaveProperty('deskSupportBlocked');
  expect(revision.answer).not.toMatch(/опирани[ея] столешницы/iu);
}

function fronts(scene: ApprovalScene) {
  return scene.parts.filter(p => p.id.endsWith('.face')).sort((a, b) => b.center[1] - a.center[1])
    .map(p => scene.materials[p.material].color.toUpperCase());
}

describe.skipIf(!process.env.BAZIS_WEB_TEST_DATABASE_URL)('Круговая тумба по наблюдению ИИ через HTTP и PostgreSQL', () => {
  const { resources, callPlannerModel } = useCadWebFixture();
  const images: { name: string; mime: string; data: string }[] = [];
  beforeEach(async () => {
    callPlannerModel.mockReset().mockResolvedValue(reply(observation));
    const data = await sharp({ create: { width: 45, height: 37, channels: 3, background: '#467765' } }).png().toBuffer();
    images[0] = { name: 'synthetic.png', mime: 'image/png', data: data.toString('base64') };
  });

  async function request(body: object | string, status = 200) {
    const { httpOrigin, alice } = resources();
    const response = await fetch(httpOrigin + '/api/web/approval3d/' + (typeof body === 'string' ? body : 'turn'), {
      method: typeof body === 'string' ? 'GET' : 'POST',
      headers: { cookie: alice, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: typeof body === 'string' ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    expect(response.status, data.error).toBe(status);
    return data.project;
  }

  it.each([false, true])('Принимает короткое наблюдение и сохраняет локальную отделку при смене высоты, quick=%s', async quick => {
    const first = await request({ images, requirements, quick, instruction: '' });
    expect(first.revision).toMatchObject({ canResize: true, actual: requirements, layout: { drawerRows: [1, 1, 1], handles: 3 } });
    expectNoDeskSupport(first.revision);
    expect(fronts(first.revision.scene)).toEqual(Array(3).fill('#563516'));
    expect(JSON.stringify(callPlannerModel.mock.calls[0][0].messages)).toContain('round');
    const painted = await request({ ...base(first), quick, instruction: 'Покрась только верхний фасад в #345913' });
    expect(painted.revision.changes.finish).toBe(1);
    const resized = await request({ ...base(painted), quick, instruction: 'Измени высоту тумбы до 745 мм, сохрани диаметр и три ящика' });
    const saved = await request('projects/' + first.id);
    expect(saved.currentId).toBe(resized.currentId);
    for (const project of [painted, resized, saved]) expectNoDeskSupport(project.revision);
    expect(saved.revision).toMatchObject({ actual: { ...requirements, height: 745 }, requirements: { ...requirements, height: 745 } });
    expect(fronts(saved.revision.scene)).toEqual(['#345913', '#563516', '#563516']);
    expect((await request('projects/' + first.id + '?revisionId=' + first.currentId)).revision.scene).toEqual(first.revision.scene);
    expect(callPlannerModel).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('Исправляет гипотезу без рецепта по тем же фотографиям, quick=%s', async quick => {
    callPlannerModel.mockResolvedValueOnce(reply({ spec: plain }));
    const first = await request({ images, requirements, instruction: 'Тумба с ящиками', quick: false });
    expect(first.revision.canResize).toBeUndefined();
    const next = await request({ ...base(first), quick, instruction: edit });
    expect(next.revisions).toHaveLength(2);
    expectNoDeskSupport(next.revision);
    expect(next.revision).toMatchObject({ requirements, actual: requirements, canResize: true });
    const messages = JSON.stringify(callPlannerModel.mock.calls[1][0].messages);
    expect(messages).toContain('image_url');
    expect(messages).toContain('round');
    expect(messages).toContain(edit);
    expect((await request('projects/' + first.id + '?revisionId=' + first.currentId)).revision.scene).toEqual(first.revision.scene);
  });

  it('Не вызывает поставщика при конфликте диаметра с подтверждённой глубиной', async () => {
    const first = await request({ importSpec: plain, requirements: { ...requirements, depth: 415 } });
    await request({ ...base(first), instruction: edit }, 422);
    expect(callPlannerModel).not.toHaveBeenCalled();
  });
});
