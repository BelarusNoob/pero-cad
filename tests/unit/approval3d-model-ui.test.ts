import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it } from 'vitest';
import * as api from '../../apps/web/src/approval3d-api.js';
import { ApiError, unconfirmedResponse } from '../../apps/web/src/api.js';
import { useCadMutation } from '../../apps/web/src/use-cad-mutation.js';

const go = { id: 'go:deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', provider: 'go', effort: 'low' } as const;
const paid = { id: 'openai:gpt-6-luna', label: 'GPT-6 Luna', provider: 'openai', effort: 'high' } as const;
const profiles = [paid, go];

function project(id: string, inference?: api.ApprovalInference): api.PhotoModel {
  const first = { id: 'a', number: 1, note: 'Сделать тумбу', answer: 'Тумба', createdAt: '' };
  const second = { ...first, id: 'b', number: 2 };
  const revisions = [first, second].map(item => item.id === id ? { ...item, inference } : item);
  return {
    id: 'project', name: 'Тумба', updatedAt: '', currentId: second.id, revisions,
    revision: { ...revisions.find(item => item.id === id)!, scene: {
      name: 'Тумба', size: [800, 900, 400], parts: [], materials: {}, motions: [], assumptions: [], questions: [],
      dimensionSources: { width: 'confirmed', height: 'confirmed', depth: 'confirmed' },
    } },
  };
}

it('после работы над другой редакцией сохраняет ключ оплаченной отправки до подтверждения или выхода', async () => {
  let save!: ReturnType<typeof useCadMutation>['save'];
  let expired = 0;
  function Test() {
    save = useCadMutation(() => { expired++; }, { keepUnconfirmed: true }).save;
    return null;
  }
  renderToStaticMarkup(createElement(Test));
  const a = await api.makeTurn(project('a'), 'Уточнить цвет', [], undefined, false, {}, paid.id);
  const b = await api.makeTurn(project('b'), 'Уточнить цвет', [], undefined, false, {}, go.id);
  const keys: string[] = [];
  const fail = async (key: string) => { keys.push(key); throw new ApiError(503, 'Сбой'); };
  await assert.rejects(save(a, fail));
  await assert.rejects(save(a, fail));
  const other = await save(b, async key => key);
  await assert.rejects(save(structuredClone(a), fail));
  assert.notEqual(other, keys[0]);
  assert.deepEqual(keys, [keys[0], keys[0], keys[0]]);
  assert.notEqual(await save({ ...a, profileId: go.id }, async key => key), keys[0]);
  assert.equal(await save(a, async key => key), keys[0]);
  await assert.rejects(save(a, fail));
  assert.notEqual(keys[3], keys[0]);
  await save(b, async () => { throw new ApiError(401, 'Сеанс истёк'); });
  assert.equal(expired, 1);
  assert.notEqual(await save(a, async key => key), keys[3]);
});

it('передаёт только явный выбор независимо от быстрого режима и не выбирает модель за сотрудника', async () => {
  for (const quick of [false, true]) {
    const task = { instruction: 'Поменять цвет', requirements: { width: 900 }, ...(quick && { quick: true }) };
    for (const profileId of [paid.id, go.id, undefined]) {
      const body = await api.makeTurn(undefined, task.instruction, [], undefined, quick, task.requirements, profileId);
      assert.deepEqual(JSON.parse(JSON.stringify(body)), profileId ? { ...task, profileId } : task);
      if (!profileId) assert.ok(!Object.hasOwn(body, 'profileId'));
    }
  }
  const spec = { size: [800, 900, 400], parts: [] };
  const file = (extra = {}) => new File([JSON.stringify({ ...spec, ...extra })], 'test.json');
  const imported = await api.makeTurn(undefined, '', [], file(), true, {}, paid.id);
  assert.deepEqual(imported, { instruction: '', importSpec: spec });
  await assert.rejects(api.makeTurn(undefined, '', [], file({ _approvalInference: { profileId: paid.id } })));
});

it('читает только разрешённые модели без отправки, повторов и кэша', async () => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  let reply: unknown = { profiles };
  let calls = 0;
  globalThis.fetch = async (path, init) => {
    assert.equal(path, '/api/web/approval3d/models');
    assert.equal(init?.method ?? 'GET', 'GET');
    assert.equal(init?.body, undefined);
    assert.equal(init?.cache, 'no-store');
    assert.equal(init?.signal, controller.signal);
    calls++;
    return Response.json(reply);
  };
  try {
    assert.deepEqual(await api.listApprovalProfiles(controller.signal), profiles);
    assert.equal(calls, 1);
    for (const invalid of [{ ...go, id: 'other' }, { ...paid, provider: 'go' }, { ...go, label: paid.label }]) {
      reply = { profiles: [invalid] };
      await assert.rejects(api.listApprovalProfiles(controller.signal), /список моделей/iu);
    }
    reply = { profiles: [] };
    assert.deepEqual(await api.listApprovalProfiles(controller.signal), []);
  } finally {
    globalThis.fetch = original;
  }
});

it('показывает группы, выбор и оплату только для доступных моделей', async () => {
  const { ModelPicker } = await import('../../apps/web/src/Approval3dModels.js');
  const render = (items: api.ApprovalProfile[], selected?: api.ApprovalProfileId) =>
    renderToStaticMarkup(createElement(ModelPicker, { profiles: items, selected, disabled: false, onChange() {} }));
  assert.equal(render([]), '');
  const plain = render(profiles);
  assert.match(plain, /<select[^>]+aria-label="Модель ИИ"/);
  assert.match(plain, /value="" selected=""/);
  assert.match(plain, /optgroup label="OpenCode Go".*DeepSeek V4.1 Flash/);
  assert.match(plain, /optgroup label="OpenAI.*GPT-6 Luna/);
  assert.match(render(profiles, paid.id), /value="openai:gpt-6-luna" selected=""/);
  assert.match(render(profiles, paid.id), /Оплата по API/);
  assert.doesNotMatch(render([go]), /OpenAI|Luna|Оплата по API/);
  const lost = render([go], paid.id);
  assert.match(lost, /Модель недоступна/);
  assert.doesNotMatch(lost, /value="go:[^"]*" selected|value="openai:/);
  const revoked = renderToStaticMarkup(createElement(ModelPicker, {
    profiles: [], selected: paid.id, previous: go.id, disabled: false, onChange() {},
  }));
  assert.match(revoked, /правки без ИИ/);
  assert.doesNotMatch(revoked, /По умолчанию|Выберите другую модель/);
});

it('подписывает фактическое исполнение каждой редакции, не подставляет имя из выбора или режима', async () => {
  const { Inference } = await import('../../apps/web/src/Approval3dModels.js');
  const render = (inference?: api.ApprovalInference) => renderToStaticMarkup(createElement(Inference, { inference }));
  assert.match(render({ execution: 'provider', actual: go.id, profileId: go.id }), /Ответила модель DeepSeek V4.1 Flash/);
  const local = render({ execution: 'local', profileId: paid.id });
  assert.match(local, /Правка без ИИ/);
  assert.doesNotMatch(local, /Luna|OpenAI/);
  assert.match(render({ execution: 'import' }), /Импорт из файла/);
  for (const inference of [undefined, { execution: 'unknown' },
    { execution: 'provider', actual: go.id, profileId: paid.id }] as const) {
    assert.match(render(inference), /Нет данных о модели ИИ/);
    assert.doesNotMatch(render(inference), /GPT|GLM|DeepSeek/);
  }
});

it('не принимает подменённую или неподтверждённую модель вместо явно запрошенной', async () => {
  const original = globalThis.fetch;
  const turn = await api.makeTurn(project('a'), 'Собрать эскиз', [], undefined, false, {}, go.id);
  const send = () => api.sendTurn(turn, '0'.repeat(32), new AbortController().signal);
  let inference: api.ApprovalInference | undefined;
  globalThis.fetch = async () => Response.json({ project: project('b', inference) });
  try {
    for (inference of [undefined, { execution: 'provider', actual: paid.id, profileId: go.id },
      { execution: 'provider', actual: paid.id, profileId: paid.id }, { execution: 'unknown' }] as const) {
      await assert.rejects(send(), /подтвердить/iu);
    }
    inference = { execution: 'local', profileId: go.id };
    assert.deepEqual((await send()).project.revision.inference, inference);
    inference = { execution: 'provider', profileId: go.id, actual: go.id };
    assert.deepEqual((await send()).project.revision.inference, inference);
    inference = { execution: 'local', profileId: paid.id };
    const local = await api.makeTurn(project('a'), 'Ширина 900', []);
    const repeat = (previous?: api.ApprovalProfileId) =>
      api.sendTurn(local, '0'.repeat(32), new AbortController().signal, previous);
    await assert.rejects(repeat(), /подтвердить/iu);
    assert.deepEqual((await repeat(paid.id)).project.revision.inference, inference);
  } finally {
    globalThis.fetch = original;
  }
});

it('оставляет ключ и черновик при пустом ответе или чужой редакции после отправки', async () => {
  const original = globalThis.fetch;
  const signal = new AbortController().signal;
  const body = await api.makeTurn(project('a'), 'Уточнить цвет', []);
  const send = () => api.sendTurn(body, '0'.repeat(32), signal);
  let photo!: ReturnType<typeof useCadMutation>;
  let ordinary!: ReturnType<typeof useCadMutation>;
  function Test() {
    photo = useCadMutation(() => {}, { keepUnconfirmed: true });
    ordinary = useCadMutation(() => {});
    return null;
  }
  renderToStaticMarkup(createElement(Test));
  let response: unknown;
  globalThis.fetch = async () => Response.json(response);
  try {
    const result = project('b');
    const keys: string[] = [];
    const attempt = (key: string) => {
      keys.push(key);
      return api.sendTurn(body, key, signal);
    };
    response = {};
    for (const { save } of [photo, ordinary]) {
      await assert.rejects(save(body, attempt));
      await save({ ...body, instruction: 'Другая правка' }, async () => true);
      await assert.rejects(save(body, attempt));
    }
    assert.equal(keys[0], keys[1]);
    assert.notEqual(keys[2], keys[3]);
    photo.clearPending();
    await assert.rejects(photo.save(body, attempt));
    assert.notEqual(keys[4], keys[0]);
    for (response of [{}, { project: {} }, { project: project('a') }, { project: { ...result, id: 'other' } },
      { project: { ...result, revisions: [] } }, { project: { ...result, revision: { ...result.revision, scene: {} } } }]) {
      await assert.rejects(send(), reason => reason instanceof ApiError && unconfirmedResponse(reason));
    }
    response = { project: result };
    assert.equal((await photo.save(body, attempt))?.project.revision.id, 'b');
    assert.equal(keys[5], keys[4]);
  } finally {
    globalThis.fetch = original;
  }
});

it('отклоняет противоречивые метки всей истории при чтении и при отправке', async () => {
  const original = globalThis.fetch;
  const signal = new AbortController().signal;
  const read = () => api.readModel('project', 'b', signal);
  const turn = await api.makeTurn(project('a'), 'Уточнить цвет', [], undefined, false, {}, paid.id);
  const send = () => api.sendTurn(turn, '0'.repeat(32), signal);
  let next = project('b', { execution: 'local', profileId: paid.id });
  globalThis.fetch = async () => Response.json({ project: next });
  try {
    assert.equal((await read()).project.revision.id, 'b');
    await assert.rejects(api.readModel('other', 'b', signal));
    await assert.rejects(api.readModel('project', 'a', signal));
    for (const invalid of [{ execution: 'provider', actual: go.id, profileId: paid.id },
      { execution: 'local', profileId: paid.id, actual: go.id }, { execution: 'unknown', profileId: paid.id },
      { execution: 'local', profileId: 'other' }, { execution: 'local', profileId: paid.id, extra: true }, null]) {
      next = project('b', invalid as api.ApprovalInference);
      await assert.rejects(read());
      await assert.rejects(send(), reason => reason instanceof ApiError && unconfirmedResponse(reason));
    }
    next = project('b', { execution: 'local', profileId: paid.id });
    next.revisions[1].inference = { execution: 'local', profileId: go.id };
    await assert.rejects(read());
    await assert.rejects(send());
    next = project('b');
    next.revisions[0].inference = { execution: 'provider', actual: paid.id, profileId: go.id };
    await assert.rejects(read());
    next = project('a');
    await assert.rejects(api.readModel('project', undefined, signal));
    assert.equal((await api.readModel('project', 'a', signal)).project.revision.id, 'a');
  } finally {
    globalThis.fetch = original;
  }
});
