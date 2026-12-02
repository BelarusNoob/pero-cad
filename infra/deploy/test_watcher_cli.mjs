import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const acceptanceDirectory = new URL('./', import.meta.url);

function release(letter) {
  function image(kind, value) {
    return 'ghcr.io/belarusnoob/pero-cad-' + kind + '@sha256:' + value.repeat(64);
  }
  return {
    manifestDigest: 'sha256:' + letter.repeat(64), schemaVersion: 1, platform: 'linux/amd64',
    revision: letter.repeat(40), web: image('web', letter), opencode: image('opencode', 'd'),
    opencodeInputs: 'sha256:' + 'e'.repeat(64),
  };
}

async function fixture(t) {
  const { Watcher, DEFERRED } = await import('./watch.mjs');
  const { ReleaseError, fingerprint } = await import('./watch-contract.mjs');
  const root = mkdtempSync(join(tmpdir(), 'pero-watch-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ['state', 'secrets', 'verification']) mkdirSync(join(root, name));
  const sources = {
    'web.env': 'PERO_OPENCODE_URL=http://fixture',
    'go.env': 'OPENCODE_GO_API_KEY=fixture-1',
    'opencode.env': 'OPENCODE_SERVER_PASSWORD=fixture-2',
  };
  for (const [name, value] of Object.entries(sources)) writeFileSync(join(root, 'secrets', name), value + '\n');
  const path = join(root, 'state', 'watch.json');
  const pins = join(root, 'verification', 'production-release-pins.json');
  const registry = { data: release('a'), async stable() { return this.data; } };
  const events = [];
  const runtime = {
    busy: false, duringPull: false, paused: false, error: null, interrupt: false,
    images(item, pull = true) {
      events.push(['images', item.revision[0], pull]);
      if (this.duringPull) this.busy = true;
    },
    preflight() { events.push(['preflight']); },
    gate(paused) {
      events.push(['gate', paused]);
      if (this.error === 'opening' && !paused) throw new ReleaseError('Could not reopen the admission gate.');
      this.paused = paused;
    },
    activeTurns() { events.push(['active']); return this.busy ? 1 : 0; },
    gateWhenIdle() {
      events.push(['claim-idle']);
      if (this.busy || this.paused) return false;
      this.paused = true;
      if (this.interrupt) throw new Error('test interruption');
      return true;
    },
    drain() {
      events.push(['drain']);
      if (this.error === 'drain') throw new ReleaseError('Working turns did not drain.');
    },
    install(item) { events.push(['install', item.revision[0]]); },
    accept(item, mode) {
      events.push(['accept', item.revision[0], mode]);
      if (this.error === 'qa') throw new ReleaseError('Browser check failed.');
    },
    stopFirstCandidate(item) { events.push(['stop', item.revision[0]]); },
    stopQa() { events.push(['stop-qa']); },
  };
  const watcher = () => new Watcher(root, registry, runtime);
  function seed(data) { writeFileSync(path, JSON.stringify({ schema: 1, ...data })); }
  function select(letter) { registry.data = release(letter); }
  function config(letter) { return fingerprint(root, release(letter).opencodeInputs); }
  function accepted(letter, data = {}) { return { ...release(letter), fingerprint: config(letter), ...data }; }
  function corpus(contents) {
    const directory = join(root, 'state', 'reference-suite');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'manifest.json'), contents);
  }
  function assertWindow(...letters) {
    const digests = letters.map(letter => release(letter).manifestDigest);
    assert.deepEqual(watcher().state.acceptedHistory, digests);
    const text = readFileSync(pins, 'utf8');
    assert.doesNotMatch(text, /sha256:|fixture-/u);
    assert.deepEqual(JSON.parse(text), {
      version: 1,
      fingerprints: digests.map(digest => createHash('sha256').update('pero-cad/production-retention/v1:' + digest).digest('hex')),
    });
  }
  return { root, path, pins, events, registry, runtime, watcher, seed, select, accepted, config, corpus, assertWindow, DEFERRED };
}

test('Служба production запускает Node из закреплённого рантайма и устанавливает модули watcher', () => {
  const service = readFileSync(new URL('pero-cad-watch.service', acceptanceDirectory), 'utf8');
  assert.match(service, /ExecStart=\/opt\/pero-cad\/runtime\/node-v22\.23\.5\/bin\/node \/opt\/pero-cad\/deploy\/watch\.mjs/u);
  const installer = readFileSync(new URL('install-watcher.sh', acceptanceDirectory), 'utf8');
  for (const name of ['watch.mjs', 'watch-contract.mjs', 'watch-runtime.mjs', 'watch-acceptance.mjs']) {
    assert.ok(installer.includes(name), 'Отсутствует ' + name);
  }
});

test('Восстанавливает историю старого принятого выпуска без новой приёмки', async t => {
  const f = await fixture(t);
  f.seed({ accepted: f.accepted('b'), previous: release('a'), latest: release('d') });
  f.select('b');
  assert.match(await f.watcher().run(), /already accepted/u);
  assert.deepEqual(f.events, []);
  f.assertWindow('b', 'a');
});

test('Убирает снимок перед чтением указателя и возвращает принятый после отката', async t => {
  const f = await fixture(t);
  await f.watcher().run();
  const stable = f.registry.stable.bind(f.registry);
  f.registry.stable = cached => {
    assert.equal(existsSync(f.pins), false);
    return stable(cached);
  };
  const accept = f.runtime.accept.bind(f.runtime);
  f.runtime.accept = (...args) => {
    assert.equal(existsSync(f.pins), false);
    accept(...args);
  };
  for (const letter of ['b', 'c']) {
    f.select(letter);
    f.runtime.error = 'qa';
    await assert.rejects(() => f.watcher().run(), /Browser check failed/u);
    assert.ok(f.events.some(event => event[0] === 'stop-qa'));
    assert.equal(f.watcher().state.failed.manifestDigest, release(letter).manifestDigest);
    f.assertWindow('a');
  }
});

test('Хранит три последних различных указателя и сохраняет окно при повторе', async t => {
  const f = await fixture(t);
  for (const letter of ['a', 'b', 'c', 'd', 'd']) {
    f.select(letter);
    await f.watcher().run({ full: true });
  }
  f.assertWindow('d', 'c', 'b');
  f.select('b');
  await f.watcher().run();
  f.assertWindow('b', 'd', 'c');
});

test('Запускает полный сценарий при первой установке и сокращённый при следующей', async t => {
  const f = await fixture(t);
  await f.watcher().run();
  assert.ok(f.events.some(event => event[0] === 'accept' && event[2] === 'public'));
  f.select('b');
  f.events.length = 0;
  await f.watcher().run();
  assert.deepEqual(f.events, [
    ['active'], ['images', 'b', true], ['claim-idle'], ['drain'], ['install', 'b'],
    ['preflight'], ['accept', 'b', 'mini'], ['gate', false],
  ]);
});

test('Откатывает отклонённую пару и повторяет её только по явной команде', async t => {
  const f = await fixture(t);
  await f.watcher().run();
  f.select('b');
  f.events.length = 0;
  f.runtime.error = 'qa';
  await assert.rejects(() => f.watcher().run(), /Browser check failed/u);
  assert.deepEqual(f.events.slice(-6), [
    ['gate', true], ['stop-qa'], ['drain'], ['images', 'a', false], ['install', 'a'], ['gate', false],
  ]);
  assert.equal(f.watcher().state.accepted.revision, release('a').revision);
  f.events.length = 0;
  assert.match(await f.watcher().run(), /--force-retry/u);
  assert.deepEqual(f.events, []);
  f.runtime.error = null;
  await f.watcher().run({ forceRetry: true });
  assert.equal(f.watcher().state.accepted.revision, release('b').revision);
});

test('Повторно принимает тот же digest после изменения проверенного корпуса', async t => {
  const f = await fixture(t);
  f.corpus('first corpus');
  await f.watcher().run();
  f.corpus('second corpus');
  f.events.length = 0;
  await f.watcher().run();
  assert.ok(f.events.some(event => event[0] === 'accept' && event[2] === 'public'));
});

test('Подхватывает первый корпус старой установки при следующем реальном выпуске', async t => {
  const f = await fixture(t);
  f.seed({ accepted: f.accepted('a') });
  f.corpus('first corpus');
  assert.match(await f.watcher().run(), /already accepted/u);
  assert.deepEqual(f.events, []);
  f.select('b');
  await f.watcher().run();
  assert.ok(f.events.some(event => event[0] === 'accept' && event[2] === 'public'));
});

test('Новый корпус сам по себе не перезапускает ранее отклонённый образ', async t => {
  const f = await fixture(t);
  f.corpus('first corpus');
  f.runtime.error = 'qa';
  await assert.rejects(() => f.watcher().run(), /Browser check failed/u);
  f.corpus('second corpus');
  f.events.length = 0;
  assert.match(await f.watcher().run(), /--force-retry/u);
  assert.deepEqual(f.events, []);
});

test('При первой неудачной установке останавливает только кандидат', async t => {
  const f = await fixture(t);
  f.runtime.error = 'qa';
  await assert.rejects(() => f.watcher().run(), /Browser check failed/u);
  assert.deepEqual(f.events.slice(-2), [['stop', 'a'], ['gate', false]]);
  assert.equal(f.watcher().state.accepted, undefined);
});

test('Если очередь не освободилась при drain, сохраняет запущенную пару', async t => {
  const f = await fixture(t);
  await f.watcher().run();
  f.select('b');
  f.events.length = 0;
  f.runtime.error = 'drain';
  await assert.rejects(() => f.watcher().run(), /Working turns did not drain/u);
  assert.ok(!f.events.some(event => event[0] === 'install'));
  assert.deepEqual(f.events.at(-1), ['gate', false]);
});

test('Занятая очередь и допуск работы во время загрузки откладывают кандидат без отказа', async t => {
  for (const duringPull of [false, true]) {
    const f = await fixture(t);
    await f.watcher().run();
    f.events.length = 0;
    f.select('b');
    f.runtime.busy = !duringPull;
    f.runtime.duringPull = duringPull;
    assert.equal(await f.watcher().run(), f.DEFERRED);
    assert.ok(!f.events.some(event => ['gate', 'install'].includes(event[0])));
    assert.equal(f.watcher().state.failed, undefined);
    assert.equal(f.watcher().state.transaction, undefined);
  }
});

test('Восстанавливает допуск после прерывания резервирования', async t => {
  const f = await fixture(t);
  await f.watcher().run();
  f.select('b');
  f.runtime.interrupt = true;
  await assert.rejects(() => f.watcher().run(), /test interruption/u);
  assert.equal(f.watcher().state.transaction.phase, 'reserving');
  f.runtime.interrupt = false;
  assert.match(await f.watcher().run(), /Recovered/u);
  assert.equal(f.runtime.paused, false);
  assert.equal(f.watcher().state.failed, undefined);
  await f.watcher().run();
  assert.equal(f.watcher().state.accepted.revision, release('b').revision);
});

test('После прерывания открытия сохраняет уже принятую пару', async t => {
  const f = await fixture(t);
  await f.watcher().run();
  f.select('b');
  f.runtime.error = 'opening';
  await assert.rejects(() => f.watcher().run(), /Could not reopen/u);
  assert.equal(f.watcher().state.transaction.phase, 'opening');
  f.runtime.error = null;
  f.events.length = 0;
  await f.watcher().run();
  assert.deepEqual(f.events, [['gate', false]]);
  assert.equal(f.watcher().state.accepted.revision, release('b').revision);
});

test('При прерывании браузерной приёмки восстанавливает предыдущий digest', async t => {
  const f = await fixture(t);
  const transaction = { release: release('b'), mode: 'mini', fingerprint: f.config('b'), phase: 'testing',
    report: join(f.root, 'state', 'acceptance', 'aaaaaaaaaaaa-bbbbbbbbbb', 'acceptance.json') };
  f.seed({ accepted: f.accepted('a'), transaction });
  await f.watcher().run();
  assert.deepEqual(f.events, [
    ['gate', true], ['stop-qa'], ['drain'], ['images', 'a', false], ['install', 'a'], ['gate', false],
  ]);
  assert.equal(f.watcher().state.failed.manifestDigest, release('b').manifestDigest);
  assert.equal(f.watcher().state.transaction, undefined);
});

test('Новые параметры провайдера требуют полного сценария и фиксируют неудачу', async t => {
  const f = await fixture(t);
  await f.watcher().run();
  f.events.length = 0;
  writeFileSync(join(f.root, 'secrets', 'go.env'), 'OPENCODE_GO_API_KEY=fixture-3\n');
  f.runtime.error = 'qa';
  await assert.rejects(() => f.watcher().run(), /Browser check failed/u);
  assert.ok(f.events.some(event => event[0] === 'accept' && event[2] === 'public'));
  f.events.length = 0;
  assert.match(await f.watcher().run(), /--force-retry/u);
  assert.deepEqual(f.events, []);
});

test('Статус через штатную CLI скрывает отпечатки и сохраняет схему', async t => {
  const f = await fixture(t);
  f.seed({ accepted: f.accepted('a'), previous: f.accepted('b'), failed: { fingerprint: 'fixture' },
    transaction: { fingerprint: 'fixture', phase: 'testing' } });
  const result = spawnSync(process.execPath, [
    fileURLToPath(new URL('watch.mjs', acceptanceDirectory)), '--root', f.root, '--status',
  ], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  const status = JSON.parse(result.stdout);
  assert.equal(status.schema, 1);
  assert.equal(status.accepted.revision, release('a').revision);
  for (const name of ['accepted', 'previous', 'failed', 'transaction']) assert.equal(status[name].fingerprint, undefined);
});
