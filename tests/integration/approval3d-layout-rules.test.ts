import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sketchGeometry } from '../../apps/api/src/web/approval3d-sketch-geometry.js';
import { verifySketch } from '../../apps/api/src/web/approval3d-sketch-verify.js';
import { inspect, type ApprovalScene } from '../../scripts/approval3d/geometry.mjs';
import { cadWebEnabled, useCadWebFixture } from './cad-web-fixture.js';

const dimensions = { width: 964, height: 864, depth: 504 };
const drawerRows = [3, 2];
const chest = {
  kind: 'case', name: 'Комод', size: [964, 864, 504], top: 'overhang', frame: true, handle: 'knob',
  colors: { front: '#8b5431' }, wood: ['front'], questions: ['Подтвердите оттенок древесины.'],
  bands: [
    { weight: 2, columns: [{ type: 'drawers' }] },
    { weight: 3, columns: [{ type: 'drawers', count: 1 }] },
  ],
};
const complete = { ...chest, bands: chest.bands.map((band, i) => ({
  ...band, columns: [{ ...band.columns[0], across: drawerRows[i] }],
})) };

function checkDrawers(scene: ApprovalScene, handles: number) {
  expect(inspect(scene)).toMatchObject({
    ok: true, warnings: [], bodySize: [964, 864, handles ? 490 : 504], overallSize: [964, 864, 504],
  });
  expect(scene.motions).toHaveLength(5);
  expect(scene.parts.filter(p => p.role === 'handle')).toHaveLength(handles * 2);
  for (const [row, xs] of [[170, 482, 794], [248, 716]].entries()) {
    for (const [column, x] of xs.entries()) {
      const motion = 'unit.b' + (row + 1) + '.s' + (column + 1) + '.r1';
      const y = row ? 252 : 672;
      const face = scene.parts.find(p => p.id === motion + '.face')!;
      expect(face).toMatchObject({
        motion, center: [x, y, handles ? 461 : 475], size: row ? [465, 501, 18] : [309, 333, 18],
      });
      expect(scene.materials[face.material]).toMatchObject({ color: '#8b5431', texture: 'wood' });
      expect(scene.motions.find(m => m.id === motion)).toMatchObject({
        kind: 'slide', delta: [0, 0, expect.closeTo(handles ? 334.4 : 345.6, 6)],
      });
      if (handles) {
        expect(scene.parts.find(p => p.id === motion + '.handle')).toMatchObject({
          motion, role: 'handle', center: [x, y, 495], size: [24, 24, 18],
        });
        expect(scene.parts.find(p => p.id === motion + '.handle.stem')).toMatchObject({ motion, role: 'handle' });
      }
    }
  }
}

describe.skipIf(!process.env.BAZIS_WEB_TEST_DATABASE_URL)('Параметры быстрого черновика по фото через HTTP и PostgreSQL', () => {
  const { resources, callPlannerModel } = useCadWebFixture();
  let images: object[];
  beforeAll(async () => {
    vi.stubEnv('PERO_CONSTRUCTION_INDEX', '');
    const png = await sharp({ create: { width: 48, height: 36, channels: 3, background: '#8b5431' } }).png().toBuffer();
    images = [{ name: 'Комод.png', mime: 'image/png', data: png.toString('base64') }];
  });
  afterAll(() => { vi.unstubAllEnvs(); });

  function request(path: string, body?: object, cookie = resources().alice) {
    return fetch(resources().httpOrigin + '/api/web/approval3d/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { cookie, ...(body && { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }) },
      body: body && JSON.stringify(body),
    });
  }

  async function project(path: string, body?: object) {
    const response = await request(path, body);
    const data = await response.json();
    expect(response.status, data.error).toBe(200);
    return data.project;
  }

  it.each([
    { title: 'добавляет повторы, сохраняя кнопки', observation: chest, fields: { drawerRows }, handles: 5 },
    { title: 'убирает ручки при готовой разбивке', observation: complete, fields: { handles: 0 }, handles: 0 },
    { title: 'одновременно применяет разбивку и ноль ручек', observation: chest, fields: { drawerRows, handles: 0 }, handles: 0 },
  ])('$title за один ответ и сохраняет результат после перекраски', async ({ observation, fields, handles }) => {
    callPlannerModel.mockResolvedValue({ role: 'assistant', content: JSON.stringify(observation) });
    const requirements = { ...dimensions, ...fields };
    const first = await project('turn', { images, quick: true, requirements });
    const path = 'projects/' + first.id;
    const layout = { drawerRows, handles };
    expect(first.revision).toMatchObject({
      quick: true, canResize: true, requirements, layout, actual: { ...dimensions, drawers: 5, drawerDirection: 'front' },
    });
    const scene: ApprovalScene = first.revision.scene;
    checkDrawers(scene, handles);
    expect(scene.questions).toContain(chest.questions[0]);
    if (fields.drawerRows) expect(scene.assumptions.join(' ')).toMatch(/ряд|разбив/iu);
    if (!handles) expect(scene.assumptions.join(' ')).toMatch(/руч/iu);
    expect((await request(path, undefined, resources().bob)).status).toBe(404);

    const painted = await project('turn', {
      projectId: first.id, baseRevisionId: first.currentId,
      instruction: 'Перекрась только верхний правый фасад вместе с его рамкой в #446167.',
    });
    expect(painted.revision).toMatchObject({
      requirements, layout, canResize: true, changes: { finish: 5, geometry: 0, motions: 0, added: 0, removed: 0 },
    });
    const saved: ApprovalScene = painted.revision.scene;
    expect(saved.parts.filter(p => saved.materials[p.material].color === '#446167').map(p => p.id).sort()).toEqual(
      ['face', 'frame.bottom', 'frame.left', 'frame.right', 'frame.top'].map(suffix => 'unit.b1.s3.r1.' + suffix),
    );
    for (const version of [first, painted])
      expect((await project(path + '?revisionId=' + version.currentId)).revision).toEqual(version.revision);
    if (cadWebEnabled) {
      const sketch = await request(path + '/revisions/' + painted.currentId + '/sketch.b3d');
      expect(sketch.status).toBe(200);
      const bytes = Buffer.from(await sketch.arrayBuffer());
      expect(verifySketch(bytes, sketchGeometry(saved).scene, saved)).toMatchObject({
        dimensions, bodyDepth: handles ? 490 : 504,
      });
    }
    expect(callPlannerModel).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Комод, ящики 2 сверху и 3 снизу', { drawerRows }],
    ['Убери круглые ручки и поставь длинные ручки', { handles: 0 }],
    ['Комод без ножек и нужны ручки', { handles: 0 }],
  ] as const)('отклоняет конфликт с формой до создания проекта по заданию «%s»', async (instruction, requirements) => {
    const before = await (await request('projects')).json();
    callPlannerModel.mockResolvedValue({ role: 'assistant', content: JSON.stringify(chest) });
    const response = await request('turn', { images, quick: true, instruction, requirements });
    expect(response.status).toBe(422);
    expect(callPlannerModel).not.toHaveBeenCalled();
    expect(await (await request('projects')).json()).toEqual(before);
  });

  it('при повторном открытии отличает предположения от задания и сохраняет нерешённые вопросы', async () => {
    const guess = 'На фасадах стоят две круглые ручки.';
    const keep = ['Какой оттенок нужен?', 'Нужны ли ручки и ножки?'];
    const answered = ['Сколько нужно ручек?', 'Сколько ящиков в ряду?', 'Сколько всего ящиков?'];
    const observation = {
      ...chest, assumptions: [guess, 'Оттенок оценён по фото.'], questions: [...answered, ...keep],
    };
    callPlannerModel.mockResolvedValue({ role: 'assistant', content: JSON.stringify(observation) });
    const first = await project('turn', { images, quick: true, requirements: { ...dimensions, drawerRows, handles: 0 } });
    const { revision } = await project('projects/' + first.id);
    expect(revision.scene.questions).toEqual(keep);
    for (const question of answered) expect(revision.answer).not.toContain(question);
    for (const text of [...keep, 'Оттенок оценён по фото.']) expect(revision.answer).toContain(text);
    expect(revision.answer.split('\n')).not.toContain(guess);
    expect(revision.answer).toMatch(/предварит.*две круглые ручки.*приоритет.*форм/iu);
    expect(revision.answer).toMatch(/сотрудник.*0 ручек/iu);
    expect(revision.answer).toMatch(/сотрудник.*ряд.*3, 2/iu);
    expect(callPlannerModel).toHaveBeenCalledTimes(1);
  });

  it('отклоняет неоднозначную разбивку, конфликт параметров и лишние поля без создания проекта', async () => {
    const before = await (await request('projects')).json();
    const requirements = { drawerRows, handles: 0 };
    const conflict = { ...chest, bands: [{ columns: [{ type: 'drawers', across: 2 }] }, chest.bands[1]] };
    const stacked = { ...chest, bands: [{ columns: [{ type: 'drawers', count: 2 }] }] };
    for (const [observation, fields, status] of [
      [chest, { drawers: 5 }, 422],
      [conflict, requirements, 422],
      [stacked, requirements, 422],
      [chest, { drawerRows, handles: 4 }, 422],
      [{ ...chest, handleCount: 3 }, requirements, 502],
      [{ ...chest, requirements }, requirements, 502],
    ] as const) {
      callPlannerModel.mockResolvedValue({ role: 'assistant', content: JSON.stringify(observation) });
      const response = await request('turn', { images, quick: true, requirements: fields });
      expect(response.status, await response.text()).toBe(status);
    }
    const calls = callPlannerModel.mock.calls.length;
    expect((await request('turn', { importRecipe: chest, quick: true, requirements })).status).toBe(422);
    expect((await request('turn', { images, quick: true, instruction: 'Пять ручек', requirements })).status).toBe(422);
    expect(callPlannerModel).toHaveBeenCalledTimes(calls);
    expect(await (await request('projects')).json()).toEqual(before);
  });
});
