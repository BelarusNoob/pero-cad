import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as profiles from '../../apps/api/src/web/approval3d-model-runtime.js';
import * as transport from '../../apps/api/src/web/approval3d-model-transport.js';
import { approvalTurnHash } from '../../apps/api/src/web/approval3d-model-budget.js';
import type { ApprovalScene } from '../../scripts/approval3d/geometry.mjs';
import { sketchGeometry } from '../../apps/api/src/web/approval3d-sketch-geometry.js';
import { verifySketch } from '../../apps/api/src/web/approval3d-sketch-verify.js';
import { cadWebEnabled, useCadWebFixture } from './cad-web-fixture.js';

const requirements = { width: 575, height: 665, drawers: 2, drawerDirection: 'front' };
const observation = {
  kind: 'round', name: 'Тумба', size: [560, 650, 560], drawerCount: 2, base: 'legs', baseHeight: 115,
  handle: 'knob', rim: true, tips: true, wood: false, frontColor: '#B87954', hardwareColor: '#A58331',
};
const base = (project: { id: string; currentId: string }) => ({ projectId: project.id, baseRevisionId: project.currentId });
const reply = (value: object) => ({ role: 'assistant' as const, content: JSON.stringify(value) });
const fronts = { op: 'finish', groups: ['front'], set: { texture: 'wood' } };
const keepLower = { op: 'recipe', patch: { drawerCount: 1, drawerOrder: ['drawer.2'] } };
const profileId = 'go:deepseek-v4.1-flash';
const localFetch = globalThis.fetch;
const shell = ['deck', 'back.0', 'back.1', 'back.2', 'back.3', 'support.-1', 'support.1'];
const panels = [...shell, ...[1, 2].flatMap(index => ['face', 'bottom', 'rear', 'side.-1', 'side.1']
  .map(suffix => 'drawer.' + index + '.' + suffix))];

function checkFinish(before: ApprovalScene, after: ApprovalScene, wood: string[], repaint?: { id: string; color: string }) {
  expect(after.parts.map(p => p.id)).toEqual(before.parts.map(p => p.id));
  expect(after.motions).toEqual(before.motions);
  for (const { id } of before.parts) {
    const expected = { ...material(before, id) };
    if (wood.includes(id)) expected.texture = 'wood';
    if (repaint?.id === id) expected.color = repaint.color;
    expect(material(after, id), id).toEqual(expected);
  }
}

function geometry(scene: ApprovalScene) {
  return scene.parts.map(({ material, ...shape }) => shape);
}

function material(scene: ApprovalScene, id: string) {
  const part = scene.parts.find(p => p.id === id);
  if (!part) throw new Error('Нет детали ' + id);
  return scene.materials[part.material];
}

describe.skipIf(!process.env.BAZIS_WEB_TEST_DATABASE_URL)('Отделка круглой тумбы через HTTP и PostgreSQL', () => {
  beforeAll(() => {
    // У общей фикстуры нет параметра профилей. Задаём его при сборке сервера, сохраняя штатные bind и журнал.
    const create = profiles.createApprovalModels;
    const config = profiles.approvalProfileConfig({
      PERO_APPROVAL3D_PROFILE_OWNERS: 'alice', PERO_APPROVAL3D_PROFILES: profileId,
      OPENCODE_GO_API_KEY: 'mock-go', PERO_APPROVAL3D_GO_SUBSCRIPTION_ONLY: '1',
    });
    const setup = vi.spyOn(profiles, 'createApprovalModels').mockImplementationOnce(pool => create(pool, config));
    return () => setup.mockRestore();
  });
  const { resources, callPlannerModel } = useCadWebFixture();

  async function request(body: object | string, status = 200, message?: string, key = randomUUID()) {
    const { httpOrigin, alice } = resources();
    const response = await localFetch(httpOrigin + '/api/web/approval3d/' + (typeof body === 'string' ? body : 'turn'), {
      method: typeof body === 'string' ? 'GET' : 'POST',
      headers: { cookie: alice, 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: typeof body === 'string' ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    expect(response.status, data.error).toBe(status);
    if (message) expect(data.error).toContain(message);
    return data.project;
  }

  async function create() {
    callPlannerModel.mockReset().mockResolvedValue(reply(observation));
    const data = await sharp({ create: { width: 41, height: 35, channels: 3, background: '#528977' } }).png().toBuffer();
    const images = [{ name: 'synthetic.png', mime: 'image/png', data: data.toString('base64') }];
    return request({ images, requirements, instruction: '' });
  }

  it('Сверяет выбор оставшегося ящика вторым запросом того же профиля в одном задании', async () => {
    const first = await create();
    const painted = await request({ ...base(first), instruction: 'Покрась только нижний фасад в #19738F' });
    const instruction = 'Оставь только нижний ящик и добавь его фасаду рисунок дерева.';
    const key = randomUUID();
    const answers = [
      { kind: 'edit', operations: [keepLower, fronts] },
      { kind: 'intent', drawerOrder: ['drawer.2'] },
    ];
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    const calls = vi.spyOn(transport, 'callApprovalProfile');
    const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (url === 'https://opencode.ai/inference/go/v1/usage') {
        const window = { status: 'ok', percent: 1, resetsAt };
        return Response.json({ usage: { rolling: window, weekly: window, monthly: window } });
      }
      if (url === 'https://opencode.ai/inference/go/v1/models') return Response.json({ data: [{
        id: 'deepseek-v4.1-flash', canonical_id: 'deepseek/deepseek-v4.1-flash-1214',
        limit: { context: 64000, output: 8000 }, capabilities: { reasoning: { supported: true, effort: ['low', 'high', 'max'] } },
      }] });
      if (url !== 'https://opencode.ai/inference/go/openai/v1/chat/completions' || init?.method !== 'POST' || !answers.length)
        throw new Error('Внеплановая отправка');
      return Response.json({
        model: JSON.parse(String(init.body)).model, choices: [{ finish_reason: 'stop', message: reply(answers.shift()!) }],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3, cost: 0 },
      });
    });
    try {
      const body = { ...base(painted), instruction, profileId, reasoningEffort: 'high', quick: true };
      const next = await request(body, 200, undefined, key);
      expect(calls.mock.calls.map(([profile, , input]) => [profile.id, input.stage, input.outputValidator?.operation])).toEqual([
        [profileId, 'reference', 'approval3d_edit'], [profileId, 'planning', 'approval3d_edit_intent'],
      ]);
      const check = calls.mock.calls[1][2].messages;
      expect(JSON.stringify(check)).toContain(instruction);
      expect(check).not.toContainEqual(expect.objectContaining({ role: 'assistant' }));
      expect(next.revision).toMatchObject({
        actual: { drawers: 1 }, requirements: { drawers: 1 }, inference: { execution: 'provider', actual: profileId, profileId },
      });
      expect(next.revision.scene.motions).toHaveLength(1);
      expect(material(next.revision.scene, 'drawer.1.face')).toMatchObject({ color: '#19738F', texture: 'wood' });
      expect((await request(body, 200, undefined, key)).currentId).toBe(next.currentId);
      const attempts = await resources().pool.query(
        'SELECT attempt, profile_id, state FROM cad_approval3d_provider_attempts WHERE turn_hash=$1 ORDER BY attempt',
        [approvalTurnHash('employee:alice', key)],
      );
      expect(attempts.rows).toEqual([1, 2].map(attempt => ({ attempt, profile_id: profileId, state: 'answered' })));
      expect(calls).toHaveBeenCalledTimes(2);
      expect(callPlannerModel).toHaveBeenCalledTimes(1);
    } finally {
      network.mockRestore();
      calls.mockRestore();
    }
  });

  it.each([
    { change: { op: 'recipe', patch: { height: 812 }, evidence: { height: 'шпон' } }, issue: '812' },
    { change: keepLower, issue: 'ящики' },
  ])('Не меняет конструкцию при просьбе только о фактуре, уточняет $issue', async ({ change, issue }) => {
    const first = await create();
    const instruction = 'Хочу шпон. Измени только рисунок на фасадах.';
    callPlannerModel
      .mockResolvedValueOnce(reply({ kind: 'edit', operations: [change, fronts] }))
      .mockResolvedValueOnce(reply({ kind: 'intent' }));
    await request({ ...base(first), instruction }, 422, issue);
    expect(callPlannerModel).toHaveBeenCalledTimes(3);
    const [proposal, check] = callPlannerModel.mock.calls.slice(1).map(([call]) => call);
    expect([proposal.stage, check.stage]).toEqual(['reference', 'planning']);
    expect(check.outputValidator?.operation).toBe('approval3d_edit_intent');
    const context = JSON.stringify(check.messages);
    expect(context).toContain(instruction);
    expect(context).not.toContain('812');
    expect(context).not.toContain('operations');
    const saved = await request('projects/' + first.id);
    expect(saved.currentId).toBe(first.currentId);
    expect(saved.revisions).toHaveLength(1);
    expect(saved.revision.scene).toEqual(first.revision.scene);
  });

  it('Передаёт ИИ составные правки габарита, опор и отделки без потери части просьбы', async () => {
    const first = await create();
    const height = 'Покажи рисунок дерева на фасадах и увеличь высоту тумбы до 730 мм.';
    const legs = 'Сделай ножки высотой 138 мм без наконечников и убери бортик.';
    callPlannerModel
      .mockResolvedValueOnce(reply({ kind: 'edit', operations: [{ op: 'recipe', patch: { height: 730 } }, fronts] }))
      .mockResolvedValueOnce(reply({ kind: 'edit', operations: [
        { op: 'recipe', patch: { base: 'legs', baseHeight: 138, tips: false, rim: false } },
      ] }));
    const taller = await request({ ...base(first), instruction: height, quick: true });
    expect(taller.revision).toMatchObject({
      actual: { ...requirements, height: 730 }, requirements: { height: 730 }, scene: { dimensionSources: { height: 'confirmed' } },
    });
    checkFinish(first.revision.scene, taller.revision.scene, ['drawer.1.face', 'drawer.2.face']);
    const updated = await request({ ...base(taller), instruction: legs, quick: false });
    const scene: ApprovalScene = updated.revision.scene;
    expect(scene.size[1]).toBe(730);
    expect(scene.parts.filter(p => p.id.startsWith('base.leg')).map(p => p.size[1])).toEqual([138, 138, 138, 138]);
    expect(scene.parts.some(p => p.id.startsWith('upper.rim.'))).toBe(false);
    expect(scene.motions).toEqual(first.revision.scene.motions);
    for (const id of ['drawer.1.face', 'drawer.2.face']) expect(material(scene, id).texture).toBe('wood');
    expect(callPlannerModel).toHaveBeenCalledTimes(3);
    for (const [index, text] of [height, legs].entries()) {
      const [call] = callPlannerModel.mock.calls[index + 1];
      expect(call.outputValidator?.operation).toBe('approval3d_edit');
      expect(JSON.stringify(call.messages)).toContain(text);
    }
  });

  it.each([
    { quick: false, instruction: 'Пусть везде читается шпон. У крышки с бортиком и у ножек сохрани прежнюю поверхность.' },
    { quick: true, instruction: 'Хочу прожилки как на срезе дерева, даже внутри. Самую макушку и то, на чём стоит, оставь как было.' },
  ])('Применяет ответ ИИ к выбранной редакции после окраски и изменения высоты, quick=$quick', async ({ quick, instruction }) => {
    const first = await create();
    const painted = await request({ ...base(first), instruction: 'Покрась только верхний фасад в #1544C6' });
    const resized = await request({ ...base(painted), instruction: 'Измени высоту тумбы до 695 мм' });
    expect(resized.revision.actual.height).toBe(695);
    expect(material(resized.revision.scene, 'drawer.1.face').color.toUpperCase()).toBe('#1544C6');
    expect(callPlannerModel).toHaveBeenCalledTimes(1);

    const selection = quick ? { groups: ['body', 'front', 'inside'] } : { ids: panels };
    callPlannerModel.mockResolvedValue(reply({
      kind: 'edit', operations: [{ op: 'finish', ...selection, set: { texture: 'wood' } }],
    }));
    const finished = await request({ ...base(resized), instruction, quick });
    expect(callPlannerModel).toHaveBeenCalledTimes(2);
    const [call] = callPlannerModel.mock.calls[1];
    expect(call.outputValidator?.operation).toBe('approval3d_edit');
    const messages = JSON.stringify(call.messages);
    expect(messages).not.toContain('image_url');
    expect(messages).toContain(instruction);
    expect(messages.toUpperCase()).toContain('#1544C6');
    for (const part of (resized.revision.scene as ApprovalScene).parts) {
      expect(messages).toContain(part.id);
      expect(messages).toContain(part.material);
    }
    expect(finished.currentId).not.toBe(resized.currentId);
    expect(finished.revisions).toHaveLength(4);
    const path = 'projects/' + first.id;
    const before: ApprovalScene = resized.revision.scene;
    expect(before.motions).toHaveLength(2);
    expect(before.parts.map(p => p.id)).toEqual(expect.arrayContaining([
      ...panels, 'cap', 'cap.step', 'cap.upper', 'upper.surface', 'upper.rim.0', 'upper.rim.1',
      'base.leg1', 'base.leg1.toe', 'drawer.1.handle', 'drawer.1.rail.1', 'drawer.2.slide.-1',
    ]));
    expect(finished.revision).toMatchObject({
      canResize: true, actual: resized.revision.actual, requirements: resized.revision.requirements,
      changes: { added: 0, removed: 0, geometry: 0, motions: 0, finish: panels.length },
    });
    expect(geometry(finished.revision.scene)).toEqual(geometry(before));
    checkFinish(before, finished.revision.scene, panels);

    const taller = await request({ ...base(finished), instruction: 'Измени высоту тумбы до 735 мм', quick });
    expect(taller.revision).toMatchObject({ actual: { height: 735 }, changes: { finish: 0 } });
    checkFinish(before, taller.revision.scene, panels);
    const tinted = await request({ ...base(taller), instruction: 'Перекрась только нижний фасад в #367349', quick });
    expect(tinted.revision.changes).toEqual({ added: 0, removed: 0, geometry: 0, motions: 0, finish: 1 });
    expect(geometry(tinted.revision.scene)).toEqual(geometry(taller.revision.scene));
    checkFinish(before, tinted.revision.scene, panels, { id: 'drawer.2.face', color: '#367349' });
    const saved = await request(path);
    expect(saved.currentId).toBe(tinted.currentId);
    expect(saved.revision.scene).toEqual(tinted.revision.scene);
    for (const project of [resized, finished]) {
      const earlier = await request(path + '?revisionId=' + project.currentId);
      expect(earlier.revision.scene).toEqual(project.revision.scene);
    }
    if (cadWebEnabled) {
      const { httpOrigin, alice } = resources();
      const url = httpOrigin + '/api/web/approval3d/' + path + '/revisions/' + finished.currentId + '/sketch.b3d';
      const response = await fetch(url, { headers: { cookie: alice } });
      expect(response.status).toBe(200);
      expect(response.headers.get('x-pero-sketch-revision')).toBe(finished.currentId);
      const scene: ApprovalScene = finished.revision.scene;
      const bytes = Buffer.from(await response.arrayBuffer());
      expect(verifySketch(bytes, sketchGeometry(scene).scene, scene)).toMatchObject({
        dimensions: { width: 575, height: 695 }, bodyDepth: 575,
      });
    }
    expect(callPlannerModel).toHaveBeenCalledTimes(2);
  });

  it('Исправляет неизвестный ID и не меняет исключённый фасад с общим материалом', async () => {
    const first = await create();
    const instruction = 'Добавим древесный рисунок на корпус и лицевую часть, но у самого верхнего ящика оставим гладко.';
    const scope = { op: 'finish', groups: ['body', 'front'], set: { texture: 'wood' } };
    callPlannerModel
      .mockResolvedValueOnce(reply({ kind: 'edit', operations: [{ ...scope, except: ['drawer.9.face'] }] }))
      .mockResolvedValueOnce(reply({ kind: 'edit', operations: [{ ...scope, except: ['drawer.1.face'] }] }));
    const fixed = await request({ ...base(first), instruction, quick: true });
    expect(callPlannerModel).toHaveBeenCalledTimes(3);
    const retry = JSON.stringify(callPlannerModel.mock.calls[2][0].messages);
    expect(retry).toContain(instruction);
    expect(retry).toContain('drawer.9.face');
    expect(fixed.revisions).toHaveLength(2);
    checkFinish(first.revision.scene, fixed.revision.scene, [...shell, 'drawer.2.face']);
  });

  it('Убирает бортик и позволяет изменить его блеск в отдельной ветке от прежней редакции', async () => {
    const first = await create();
    const instruction = 'Мне мешает этот ободок по краю, давай без него, чтобы было ровно.';
    callPlannerModel.mockResolvedValue(reply({ kind: 'edit', operations: [{ op: 'recipe', patch: { rim: false } }] }));
    const next = await request({ ...base(first), instruction });
    expect(callPlannerModel).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(callPlannerModel.mock.calls[1][0].messages)).toContain(instruction);
    const scene: ApprovalScene = next.revision.scene;
    expect(next.revision).toMatchObject({ canResize: true, actual: first.revision.actual, layout: first.revision.layout });
    expect(scene.parts.map(p => p.id)).toContain('cap');
    expect(scene.parts.some(p => p.id.startsWith('upper.') || p.id.startsWith('cap.'))).toBe(false);
    expect(scene.motions).toEqual(first.revision.scene.motions);
    for (const { id } of scene.parts) expect(material(scene, id)).toEqual(material(first.revision.scene, id));

    const ids = ['upper.rim.0', 'upper.rim.1'];
    callPlannerModel.mockResolvedValue(reply({
      kind: 'edit', operations: [{ op: 'finish', ids, set: { roughness: 0.91 } }],
    }));
    const branch = await request({ ...base(first), instruction: 'Пусть только бортик меньше бликует.' });
    expect(callPlannerModel).toHaveBeenCalledTimes(3);
    const context = JSON.stringify(callPlannerModel.mock.calls[2][0].messages);
    for (const id of ids) expect(context).toContain(id);
    expect(branch.revisions).toHaveLength(3);
    expect(branch.revision.changes).toEqual({ added: 0, removed: 0, geometry: 0, motions: 0, finish: 2 });
    expect(geometry(branch.revision.scene)).toEqual(geometry(first.revision.scene));
    for (const { id } of (first.revision.scene as ApprovalScene).parts) {
      const previous = material(first.revision.scene, id);
      expect(material(branch.revision.scene, id), id).toEqual(ids.includes(id) ? { ...previous, roughness: 0.91 } : previous);
    }
    const saved = await request('projects/' + first.id + '?revisionId=' + next.currentId);
    expect(saved.revision.scene).toEqual(scene);
  });

  it('Запрашивает уточнение без записи редакции и повторного обращения к модели', async () => {
    const first = await create();
    const question = 'Какой из двух ящиков вы хотите выделить?';
    callPlannerModel.mockResolvedValue(reply({ kind: 'clarify', question }));
    await request({ ...base(first), instruction: 'Давай вот этот сделаем поярче.' }, 422, question);
    expect(callPlannerModel).toHaveBeenCalledTimes(2);
    expect((await request('projects/' + first.id)).revisions).toHaveLength(1);
  });

  it('Не применяет часть ответа, если модель дважды ошиблась в правке', async () => {
    const first = await create();
    const valid = { op: 'finish', ids: ['deck'], set: { texture: 'wood' } };
    const instruction = 'Хочу поменять поверхность снизу и на боковинах.';
    for (const [index, invalid] of [
      { ...valid, ids: ['unknown-panel'] },
      { op: 'finish', ids: ['back.0'] },
      { ...valid, set: { texture: 'stone' } },
    ].entries()) {
      callPlannerModel.mockResolvedValue(reply({ kind: 'edit', operations: [valid, invalid] }));
      await request({ ...base(first), instruction }, 422);
      expect(callPlannerModel).toHaveBeenCalledTimes(1 + 2 * (index + 1));
    }
    const saved = await request('projects/' + first.id);
    expect(saved.currentId).toBe(first.currentId);
    expect(saved.revisions).toHaveLength(1);
    expect(saved.revision.scene).toEqual(first.revision.scene);
  });
});
