import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it } from 'vitest';
import type { PhotoModel } from '../../apps/web/src/approval3d-api.js';
import { previewRunners, type RunnerReport } from '../../apps/web/src/approval3d-runner-api.js';
import { RunnerOptions, RunnerPicker } from '../../apps/web/src/Approval3dRunners.js';

const box = { bottom: 'insetRear' as const, wallMm: 15, bottomMm: 11, gapMm: 9.5, riseMm: 14, depthMm: 375,
  travelMm: 320, heightMm: 128 };
const saved = { ...box, bottom: 'overlay' as const, riseMm: 0, depthMm: 385 };
const project: PhotoModel = {
  id: randomUUID(), currentId: randomUUID(), name: '', updatedAt: '', revisions: [],
  revision: {
    id: randomUUID(), number: 2, createdAt: '', note: '', answer: '', quick: true,
    actual: { width: 820, height: 900, depth: 460, drawers: 2, doors: 1 },
    canEditDrawerBox: true, requirements: { width: 820, handles: 3, drawerBox: saved },
    scene: { name: '', size: [820, 900, 460], parts: [], materials: {}, assumptions: [], questions: [],
      dimensionSources: { width: 'confirmed', depth: 'assumed', height: 'assumed' },
      motions: [
        { id: 'a', name: '', kind: 'slide', delta: [0, 0, 320] },
        { id: 'b', name: '', kind: 'slide', delta: [0, 0, 320] },
        { id: 'c', name: '', kind: 'hinge', pivot: [0, 0, 0], angle: 90 },
      ] },
  },
};
const { revision } = project;
const first = { maker: 'Учебная серия', article: 'Тест-1', nominalMm: 380, physicalDepthMm: 389, box,
  status: 'change' as const, issues: [], measured: 2, minimumGap: { depthMm: 408, widthMm: 350, wallHeightMm: 128 } };
const second = { maker: first.maker, article: 'Тест-2', nominalMm: 465, physicalDepthMm: 474,
  box: { ...box, depthMm: 459 }, status: 'blocked' as const, issues: ['Ящик 2. Глубина 408 мм, нужно 474 мм.'], measured: 1 };
const report: RunnerReport = { version: 1, projectId: project.id, revisionId: revision.id, number: 2,
  kind: 'drawer-runner-options', installed: false, releaseAllowed: false, count: 2, items: [first, second] };
const signal = new AbortController().signal;
const headers = { 'Cache-Control': 'private, no-store' };

async function isolated(run: (reply: (value: unknown, status?: number) => void, calls: unknown[]) => Promise<void>) {
  const previous = globalThis.fetch;
  try {
    let respond = () => Response.json(report, { headers });
    const calls: unknown[] = [];
    globalThis.fetch = async (path, init) => {
      assert.equal(init?.method, 'POST');
      assert.equal(init?.cache, 'no-store');
      assert.equal(init?.mode, 'same-origin');
      assert.equal(init?.redirect, 'error');
      calls.push({ path, data: JSON.parse(String(init?.body)) });
      return respond();
    };
    await run((value, status = 200) => { respond = () => Response.json(value, { status, headers }); }, calls);
  } finally { globalThis.fetch = previous; }
}

it('показывает подбор над отчётом даже при отказе в сборке, без нового окна и без доступа гостя', () => {
  const view = (name: string) => readFileSync(new URL('../../apps/web/src/Approval3d' + name + '.tsx', import.meta.url), 'utf8');
  assert.match(view('Production'), /<RunnerPicker [\s\S]*\{state.preview && <ProductionResult/u);
  assert.doesNotMatch(view('Guest'), /RunnerPicker|Подобрать направляющие/u);
  assert.doesNotMatch(view('Runners'), /<Dialog|<Modal/u);
});

it('предлагает проверку только для прямого изделия с ящиками и не запрашивает образцы при открытии', () =>
  isolated(async (_, calls) => {
    const picker = (target: PhotoModel) => renderToStaticMarkup(createElement(RunnerPicker, {
      project: target, hasChanges: false, disabled: false, onApply() {}, onExpired() {},
    }));
    assert.match(picker(project), /Подобрать направляющие/u);
    assert.doesNotMatch(picker(project), /Тест-1|Пересчитать ящики/u);
    assert.equal(picker({ ...project, revision: { ...revision, canEditDrawerBox: undefined } }), '');
    assert.deepEqual(calls, []);
  }));

it('сверяет все ящики выбранной редакции без дверей и передаёт только явно подтверждённый короб', () =>
  isolated(async (_, calls) => {
    const preview = await previewRunners(project, signal);
    const path = `/api/web/approval3d/projects/${project.id}/revisions/${revision.id}/production/runners`;
    assert.deepEqual(calls, [{ path, data: { version: 1 } }]);
    assert.deepEqual(preview.report, report);
    await assert.rejects(preview.turn(project, undefined, false));
    await assert.rejects(preview.turn(project, second.article, false));
    await assert.rejects(preview.turn(project, first.article, true));
    await assert.rejects(preview.turn({ ...project, revision: { ...revision, id: project.currentId } }, first.article, false));
    const turn = await preview.turn(project, first.article, false);
    assert.deepEqual(JSON.parse(JSON.stringify(turn)), {
      instruction: '', projectId: project.id, baseRevisionId: revision.id, quick: true, requirements: { drawerBox: box },
    });
    preview.report.items[0].box.depthMm++;
    await assert.rejects(preview.turn(project, first.article, false));
    assert.deepEqual(revision.requirements?.drawerBox, saved);
    assert.equal(calls.length, 1);
  }));

it('не создаёт дубль по совпавшим замерам даже при повторном выборе образца', () =>
  isolated(async reply => {
    const target = { ...project, revision: { ...revision, requirements: { drawerBox: box } } };
    await assert.rejects(previewRunners(target, signal));
    reply({ ...report, items: [{ ...first, status: 'fits' }] });
    const preview = await previewRunners(target, signal);
    await assert.rejects(preview.turn(target, first.article, false));
    const markup = renderToStaticMarkup(createElement(RunnerOptions, {
      preview, saved: box, hasChanges: false, disabled: false, onApply() {},
    }));
    assert.match(markup, /Короба подходят по замерам/u);
    assert.match(markup, /Проверено ящиков 2 из 2/u);
    assert.doesNotMatch(markup, /runnerConfirmed|Пересчитать ящики/u);
  }));

it('показывает отказ при слишком низких боковинах и не стирает прежнюю высоту', () =>
  isolated(async reply => {
    const heightMm = 24;
    const target = { ...project, revision: { ...revision, requirements: { drawerBox: { ...saved, heightMm } } } };
    const blocked = { ...first, box: { ...box, heightMm }, measured: 0, minimumGap: undefined, status: 'blocked',
      issues: ['Высота боковины 24 мм не позволяет поднять дно.'] };
    reply({ ...report, items: [blocked] });
    const preview = await previewRunners(target, signal);
    await assert.rejects(preview.turn(target, first.article, false));
    const html = renderToStaticMarkup(createElement(RunnerOptions, {
      preview, saved: target.revision.requirements.drawerBox, hasChanges: false, disabled: false, onApply() {},
    }));
    assert.match(html, /Высота боковины 24 мм/u);
    assert.match(html, /Ящиков в изделии 2/u);
    assert.doesNotMatch(html, /Проверено ящиков/u);
    assert.doesNotMatch(html, /runnerConfirmed|Пересчитать ящики/u);
    reply({ ...report, items: [{ ...blocked, box: { ...box, heightMm: undefined } }] });
    await assert.rejects(previewRunners(target, signal));
  }));

it('отменяет подбор при закрытии и не позволяет применить устаревшие результаты', () =>
  isolated(async (_, calls) => {
    const controller = new AbortController();
    const preview = await previewRunners(project, controller.signal);
    controller.abort();
    await assert.rejects(preview.turn(project, first.article, false), { name: 'AbortError' });
    await assert.rejects(previewRunners(project, controller.signal), { name: 'AbortError' });
    assert.equal(calls.length, 1);
  }));

it('показывает замены и границы примерки, исключает автоматическое согласие и замену поверх черновика', () =>
  isolated(async () => {
    const preview = await previewRunners(project, signal);
    const view = (hasChanges: boolean) => renderToStaticMarkup(createElement(RunnerOptions, {
      preview, saved, hasChanges, disabled: false, onApply() {},
    }));
    const normal = view(false);
    assert.match(normal, /data-runner-option="Тест-1" data-runner-status="change"/u);
    assert.match(normal, /data-runner-option="Тест-2" data-runner-status="blocked"/u);
    assert.match(normal, /Для установки нужна свободная глубина от 389 мм\. Проверено ящиков 2 из 2/u);
    assert.match(normal, /Для установки нужна свободная глубина от 474 мм\. Ящиков в изделии 2/u);
    assert.doesNotMatch(normal, /Глубина направляющей|вылет|Проверено ящиков 1 из 2/u);
    for (const word of ['Ящик 2', '474', '385', '375', '9,5', 'накладное', 'вкладное', 'Ход ящика', 'зацеп',
      'Подставить размеры в новую редакцию', 'Направляющие не установлены']) assert.ok(normal.includes(word), word);
    assert.equal(normal.match(/name="runnerConfirmed"/gu)?.length, 1);
    assert.doesNotMatch(normal, /checked=""/u);
    assert.match(normal, /<button[^>]+disabled="">Пересчитать ящики/u);
    assert.doesNotMatch(view(true), /runnerConfirmed|Пересчитать ящики/u);
    assert.match(view(true), /неотправленные правки/iu);
  }));

it('отклоняет чужой или неполный отчёт, сброс высоты и неподтверждённую установку', () =>
  isolated(async reply => {
    for (const changes of [
      { revisionId: project.currentId }, { projectId: randomUUID() }, { number: 3 }, { count: 3 }, { version: 2 },
      { installed: true }, { releaseAllowed: true }, { items: [] }, { items: [first, first] }, { extra: 'нет' },
      ...[{ measured: 1 }, { status: 'fits' }, { status: 'blocked' }, { issues: ['Причина'] }, { article: '' },
        { box: { ...box, heightMm: undefined } }, { box: { ...box, travelMm: 410 } },
        { minimumGap: { ...first.minimumGap, widthMm: -1 } }].map(change => ({ items: [{ ...first, ...change }] })),
    ]) {
      reply({ ...report, ...changes });
      await assert.rejects(previewRunners(project, signal), /проверить|совпада/iu, JSON.stringify(changes));
    }
    for (const status of [403, 422]) {
      reply({ error: 'Служебное сообщение' }, status);
      await assert.rejects(previewRunners(project, signal), error => error instanceof Error && !error.message.includes('Служебное'));
    }
  }));
