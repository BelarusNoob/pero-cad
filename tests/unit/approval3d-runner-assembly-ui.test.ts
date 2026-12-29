import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it } from 'vitest';
import { compile } from '../../scripts/approval3d/geometry.mjs';
import type { PhotoModel } from '../../apps/web/src/approval3d-api.js';
import { prepareProduction } from '../../apps/web/src/approval3d-production-api.js';
import { previewRunners } from '../../apps/web/src/approval3d-runner-api.js';
import { RunnerOptions } from '../../apps/web/src/Approval3dRunners.js';

const box = { bottom: 'insetRear' as const, wallMm: 15, bottomMm: 11, gapMm: 9.5, riseMm: 14, depthMm: 375,
  travelMm: 320, heightMm: 128 };
const dimensions = { width: 810, height: 900, depth: 460 };
const scene = compile({ name: 'Пробный корпус', size: [810, 900, 460], cabinets: [
  { id: 'cab', thickness: 16, size: [810, 900, 460], origin: [0, 0, 0], sections: [{ rows: [{ kind: 'open' }] }] },
] });
scene.motions.push({ id: 'left', name: '', kind: 'slide', delta: [0, 0, 320] },
  { id: 'right', name: '', kind: 'slide', delta: [0, 0, 320] },
  { id: 'door', name: '', kind: 'hinge', pivot: [0, 0, 0], angle: 90 });
const projectId = randomUUID(), revisionId = randomUUID(), number = 4;
const project: PhotoModel = {
  id: projectId, currentId: revisionId, name: '', updatedAt: '', revisions: [],
  revision: { id: revisionId, number, createdAt: '', note: '', answer: '', quick: true,
    actual: { ...dimensions, drawers: 2, doors: 1, drawerDirection: 'front' }, canEditDrawerBox: true,
    requirements: { drawerBox: box }, scene, cabinetCount: 1, carcass: { thicknessMm: 16, panelCount: 4 } },
};
const sample = { maker: 'Учебная серия', article: 'Тест-1', nominalMm: 380 };
const options = { version: 1, kind: 'drawer-runner-options', projectId, revisionId, number,
  count: 2, installed: false, releaseAllowed: false,
  items: [{ ...sample, physicalDepthMm: 389, box, status: 'fits', issues: [], measured: 2 },
    { ...sample, article: 'Тест-2', nominalMm: 460, physicalDepthMm: 469, box: { ...box, depthMm: 455 },
      status: 'change', issues: [], measured: 2 }] };
const base = {
  version: 1, kind: 'production-check', status: 'review', projectId, revisionId, revisionNumber: number, decisionId: null,
  releaseAllowed: false, physicalDrillingVerified: false, connectionsVerified: false, dimensions, dimensionsProposed: true,
  drawers: 2, drawerDirection: 'front', doors: 1, parts: scene.parts.length, carcassThicknessMm: 16,
  kit: { id: 'probe', label: 'Пробный узел', thicknessMm: 16, referenceSha256: 'a'.repeat(64),
    offsets: { startMm: 48, endMm: 54 }, hasMesh: true, throughDiameterMm: 7, edgeDiameterMm: 5, edgeDepthMm: 30,
    faceMaterial: 'Плита', edgeMaterial: 'Плита' },
  counts: { pairs: 4, mounts: 8, holes: 16 }, blocking: [], outstanding: ['Сверьте присадку и кромку.'],
  planSha256: 'b'.repeat(64), candidateSha256: 'c'.repeat(64),
};
const consent = { dimensions: true, sample: true, material: true, opening: true };
const signal = new AbortController().signal;
const headers = { 'Cache-Control': 'private, no-store' };
const path = `/api/web/approval3d/projects/${projectId}/revisions/${revisionId}/production/runners/`;

async function isolated(run: (reply: (value: () => Response) => void, calls: unknown[], target: PhotoModel) => Promise<void>) {
  const previous = globalThis.fetch;
  try {
    let respond = () => Response.json({}, { headers });
    const calls: unknown[] = [];
    globalThis.fetch = async (url, init) => {
      assert.equal(init?.method, 'POST');
      assert.equal(init?.cache, 'no-store');
      assert.equal(init?.mode, 'same-origin');
      assert.equal(init?.redirect, 'error');
      if (String(url).endsWith('/prepare')) return Response.json(base, { headers });
      if (String(url).endsWith('/runners')) return Response.json(options, { headers });
      calls.push({ url, data: JSON.parse(String(init?.body)) });
      return respond();
    };
    await run(next => { respond = next; }, calls, structuredClone(project));
  } finally { globalThis.fetch = previous; }
}

it('предлагает выбрать только совпавший артикул при доступной сборке корпуса без черновика', () =>
  isolated(async (_, calls, target) => {
    const preview = await previewRunners(target, signal);
    const view = (hasChanges: boolean, enabled: boolean) => renderToStaticMarkup(createElement(RunnerOptions, {
      preview, saved: box, hasChanges, disabled: false, onApply() {}, onSelect: enabled ? () => {} : undefined,
    }));
    assert.match(view(false, true), /data-runner-use="Тест-1"/u);
    assert.doesNotMatch(view(false, true), /data-runner-use="Тест-2"/u);
    assert.doesNotMatch(view(true, true) + view(false, false), /data-runner-use/u);
    assert.deepEqual(calls, []);
  }));

const bytes = (pose: 'closed' | 'open') => new Uint8Array([0x42, 0x5a, 0x38, 0x35, 1, 0, 0, 255, 0, pose === 'closed' ? 1 : 2]);
const sha = (pose: 'closed' | 'open') => createHash('sha256').update(bytes(pose)).digest('hex');
const report = { version: 1, kind: 'drawer-runner-check', projectId, revisionId, number, ...sample,
  releaseAllowed: false, physicalDrillingVerified: false, singleClickMotion: false, drawers: 2, meshes: 36,
  runnerAxes: 12, carcassAxes: 16, boxDepthMm: 375, travelMm: 320, middleMm: 131, clipOffsetZMm: 3.5,
  basePlanSha256: base.planSha256, baseSha256: base.candidateSha256, planSha256: 'd'.repeat(64),
  closedSha256: sha('closed'), openSha256: sha('open') };
const command = { version: 1, ...sample, base: { version: 1, kitId: base.kit.id, confirmed: true,
  materialConfirmed: true, planSha256: base.planSha256, candidateSha256: base.candidateSha256 } };
const name = (pose: 'closed' | 'open') => `ПРОВЕРКА-с-направляющими-ящики-${pose === 'closed' ? 'закрыты' : 'выдвинуты'}-редакция-4.b3d`;
function binary(pose: 'closed' | 'open') {
  return { ...headers, 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes(pose).length),
    'Content-Disposition': `attachment; filename="RUNNER-CHECK-${pose}-rev-4.b3d"; filename*=UTF-8''${encodeURIComponent(name(pose))}`,
    'X-Pero-Production-Kind': report.kind, 'X-Pero-Production-Revision': revisionId, 'X-Pero-Production-Release': 'blocked',
    'X-Pero-Production-Sha256': sha(pose), 'X-Pero-Production-Plan': report.planSha256, 'X-Pero-Runner-Pose': pose };
}

async function setup(target: PhotoModel) {
  const production = await prepareProduction(target, signal);
  const preview = await previewRunners(target, signal);
  const choice = { preview, article: sample.article };
  const { prepareRunnerAssembly } = await import('../../apps/web/src/approval3d-runner-assembly-api.js');
  const prepare = (checks = { ...consent }, selection = choice, current = target) =>
    prepareRunnerAssembly(current, production, selection, checks, signal);
  return { prepare, production, choice };
}

it('связывает обе позы с одной проверкой корпуса и требует отдельного согласия перед выдачей', () =>
  isolated(async (reply, calls, target) => {
    const { prepare, choice } = await setup(target);
    reply(() => Response.json(report, { headers }));
    for (const key of Object.keys(consent)) await assert.rejects(prepare({ ...consent, [key]: false }));
    await assert.rejects(prepare(consent, { ...choice, article: 'Тест-2' }));
    await assert.rejects(prepare(consent, choice, { ...target, id: randomUUID() }));
    assert.deepEqual(calls, []);
    const trial = await prepare();
    assert.deepEqual(trial.report, report);
    assert.deepEqual(calls, [{ url: path + 'preview', data: command }]);
    await assert.rejects(trial.download('open', false, signal));
    assert.equal(calls.length, 1);
    for (const pose of ['closed', 'open'] as const) {
      reply(() => new Response(bytes(pose), { headers: binary(pose) }));
      const file = await trial.download(pose, true, signal);
      assert.equal(file.name, name(pose));
      assert.deepEqual(new Uint8Array(await file.arrayBuffer()), bytes(pose));
      assert.deepEqual(calls.at(-1), { url: path + 'copy.b3d', data: { ...command, pose, planSha256: report.planSha256,
        candidateSha256: sha(pose), clipOffsetZMm: 3.5, trialConfirmed: true } });
    }
  }));

it('отклоняет изменения замеров, поз, числа тел и осей, статуса выпуска и привязки к исходной сборке', () =>
  isolated(async (reply, calls, target) => {
    const { prepare, production } = await setup(target);
    for (const changes of [{ version: 2 }, { kind: 'production-check' }, { projectId: randomUUID() },
      { revisionId: randomUUID() }, { number: 5 }, { maker: '' }, { article: 'Тест-2' }, { nominalMm: 400 },
      { releaseAllowed: true }, { physicalDrillingVerified: true }, { singleClickMotion: true },
      { drawers: 3 }, { meshes: 35 }, { runnerAxes: 10 }, { carcassAxes: 8 }, { boxDepthMm: 385 },
      { travelMm: 319 }, { middleMm: 320 }, { middleMm: -1 }, { clipOffsetZMm: 0 }, { clipOffsetZMm: 11 },
      { basePlanSha256: report.planSha256 }, { baseSha256: report.closedSha256 }, { planSha256: 'abc' },
      { closedSha256: report.openSha256 }, { openSha256: report.baseSha256 }, { extra: 'нет' }]) {
      reply(() => Response.json({ ...report, ...changes }, { headers }));
      await assert.rejects(prepare(), /проверк|свер|совпад/iu, JSON.stringify(changes));
    }
    const before = calls.length;
    target.revision.scene.motions[0] = { id: 'left', name: '', kind: 'slide', delta: [0, 0, 310] };
    await assert.rejects(prepare());
    target.revision.scene.motions[0] = scene.motions[0];
    production.report.counts.holes++;
    await assert.rejects(prepare());
    assert.equal(calls.length, before);
  }));

it('проверяет все заголовки, байты и актуальность перед сохранением B3D', () =>
  isolated(async (reply, calls, target) => {
    const { prepare } = await setup(target);
    reply(() => Response.json(report, { headers }));
    const checks = { ...consent };
    const trial = await prepare(checks);
    const download = () => trial.download('closed', true, signal);
    const valid = binary('closed');
    for (const key of Object.keys(valid)) {
      const wrong = new Headers(valid);
      wrong.delete(key);
      reply(() => new Response(bytes('closed'), { headers: wrong }));
      await assert.rejects(download(), key);
    }
    for (const changes of [{ 'Content-Length': '9' }, { 'X-Pero-Runner-Pose': 'open' },
      { 'X-Pero-Production-Release': 'allowed' }, { 'Content-Disposition': binary('open')['Content-Disposition'] }]) {
      reply(() => new Response(bytes('closed'), { headers: { ...valid, ...changes } }));
      await assert.rejects(download());
    }
    reply(() => new Response(bytes('open'), { headers: valid }));
    await assert.rejects(download());
    reply(() => { checks.material = false; return new Response(bytes('closed'), { headers: valid }); });
    await assert.rejects(download());
    const before = calls.length;
    checks.material = true;
    trial.report.middleMm++;
    await assert.rejects(download());
    assert.equal(calls.length, before);
  }));

it('отделяет обе неподвижные позы от обычного открытия и требует согласия на указанную поправку', () =>
  isolated(async (reply, _, target) => {
    const { prepare } = await setup(target);
    reply(() => Response.json(report, { headers }));
    const trial = await prepare();
    const { RunnerFiles } = await import('../../apps/web/src/Approval3dRunnerAssembly.js');
    const view = (confirmed: boolean, busy = false) => renderToStaticMarkup(createElement(RunnerFiles, {
      report: trial.report, doors: 1, confirmed, disabled: busy, onConfirm() {}, onDownload() {},
    }));
    const html = view(false);
    for (const word of ['data-runner-report', 'runnerTrialConfirmed', 'Закрытые ящики', 'Выдвинутые ящики',
      sample.article, '380 мм', '375 мм', '3,5 мм', '131 мм', '189 мм', '320 мм', '36', '12', '16', 'зацеп', 'клипс',
      'доводчик', 'сверлен', 'петл'])
      assert.ok(html.toLowerCase().includes(word.toLowerCase()), word);
    assert.doesNotMatch(html, /checked=""|[a-f0-9]{64}/u);
    assert.equal(html.match(/<button[^>]*disabled=""/gu)?.length, 2);
    assert.equal(view(true, true).match(/<button[^>]*disabled=""/gu)?.length, 2);
    assert.doesNotMatch(view(true), /disabled=""/u);
  }));

it('поясняет ограничения анимации только для сборок с распашными створками', () =>
  isolated(async (reply, _, target) => {
    const { production, prepare } = await setup(target);
    const { ProductionResult } = await import('../../apps/web/src/Approval3dProductionResult.js');
    const { RunnerFiles } = await import('../../apps/web/src/Approval3dRunnerAssembly.js');
    reply(() => Response.json(report, { headers }));
    const trial = await prepare();
    const basic = (doors: number) => renderToStaticMarkup(createElement(ProductionResult, {
      report: { ...production.report, doors }, busy: false, onDownload() {},
    }));
    const files = (doors: number) => renderToStaticMarkup(createElement(RunnerFiles, {
      report: trial.report, doors, confirmed: false, disabled: false, onConfirm() {}, onDownload() {},
    }));
    for (const view of [basic, files]) {
      const html = view(1);
      assert.doesNotMatch(html, /сдвиг двери|18 мм|открытую дверь для разметки/u);
      assert.match(html, /Петли не установлены/u);
      assert.match(html, /Анимация не подтверждает наличие механизма, отсутствие столкновений или готовность к производству/u);
      assert.doesNotMatch(view(0), /Петли не установлены/u);
    }
  }));

it('не возвращает готовый файл при закрытии диалога или переключении редакции во время выдачи', () =>
  isolated(async (reply, calls, target) => {
    const { prepare, choice } = await setup(target);
    reply(() => Response.json(report, { headers }));
    const trial = await prepare();
    const controller = new AbortController();
    const respond = () => new Response(bytes('open'), { headers: binary('open') });
    reply(() => { controller.abort(); return respond(); });
    await assert.rejects(trial.download('open', true, controller.signal), { name: 'AbortError' });
    reply(() => { target.revision.id = randomUUID(); return respond(); });
    await assert.rejects(trial.download('open', true, signal));
    target.revision.id = revisionId;
    const before = calls.length;
    choice.preview.report.items[0].maker = 'Подмена';
    await assert.rejects(trial.download('open', true, signal));
    assert.equal(calls.length, before);
  }));

it('сохраняет обычную выгрузку и показывает общие отметки один раз для проверок с направляющими и без них', () =>
  isolated(async (_, calls, target) => {
    const { production, choice } = await setup(target);
    const { ProductionResult } = await import('../../apps/web/src/Approval3dProductionResult.js');
    const html = renderToStaticMarkup(createElement(ProductionResult, {
      report: production.report, busy: false, onDownload() {},
      runner: { production, choice, project: target, busy: false, onExpired() {}, onBusy() {}, onInvalidate() {} },
    }));
    assert.equal(html.match(/data-production-consent/gu)?.length, 1);
    assert.equal(html.match(/type="checkbox"/gu)?.length, 4);
    assert.match(html, /До выпуска в цех.*базовой сборк/iu);
    assert.match(html, /Без направляющих, с открыванием ящиков/u);
    assert.match(html, /Скачать проверочную сборку B3D/u);
    assert.deepEqual(calls, []);
  }));

it('после постоянного отказа снимает старый подбор, расчёт корпуса и подтверждения до повторного расчёта', () => {
  const view = (name: string) => readFileSync(new URL('../../apps/web/src/Approval3d' + name + '.tsx', import.meta.url), 'utf8');
  const parent = view('Production');
  assert.match(view('RunnerAssembly'), /return onInvalidate\(/u);
  assert.match(parent, /onInvalidate: invalidate/u);
  assert.match(parent, /function invalidate\([\s\S]*?setState\(\{ error, stale: true \}\)/u);
  assert.match(parent, /!state.stale && <RunnerPicker/u);
  assert.match(parent, /state.preview && <ProductionResult/u);
  assert.match(parent, /onClick=\{\(\) => void run\(\)\}>[\s\S]*Повторить расчёт/u);
});

it('различает смену решения и временную занятость сервиса на обоих этапах', () =>
  isolated(async (reply, _, target) => {
    const { prepare } = await setup(target);
    const { invalidatesProduction } = await import('../../apps/web/src/approval3d-production-api.js');
    reply(() => Response.json(report, { headers }));
    const trial = await prepare();
    for (const [status, reset, busy] of [[403, true], [404, true], [409, true], [410, true], [422, true],
      [409, false, true], [429, false], [503, false]] as const) {
      reply(() => Response.json({}, { status, headers: { ...headers, ...(busy && { 'X-Pero-Production-Busy': '1' }) } }));
      for (const operation of [() => prepare(), () => trial.download('closed', true, signal)]) {
        await assert.rejects(operation(), reason => invalidatesProduction(reason) === reset);
      }
    }
    reply(() => Response.json(report, { headers }));
    const fresh = await setup(target);
    assert.deepEqual((await fresh.prepare()).report, report);
    assert.deepEqual(target, project);
  }));
