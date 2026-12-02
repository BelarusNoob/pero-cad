import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { main, StagingRuntime, StagingWatcher } from './staging-watch.mjs';
import { ReleaseError } from './watch-contract.mjs';

const webId = 'c'.repeat(12);
const opencodeId = 'd'.repeat(12);
const containerIds = { web: webId, opencode: opencodeId };
const ok = (stdout = '') => ({ status: 0, stdout });

function release(letter) {
  const digest = `sha256:${letter.repeat(64)}`;
  return {
    schemaVersion: 1,
    revision: letter.repeat(40),
    platform: 'linux/amd64',
    web: `ghcr.io/belarusnoob/pero-cad-staging-web@${digest}`,
    opencode: `ghcr.io/belarusnoob/pero-cad-staging-opencode@${digest}`,
    opencodeInputs: digest,
    manifestDigest: digest,
  };
}

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'pero-staging-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'state'));
  mkdirSync(join(root, 'verification'));
  return root;
}

function watcherFixture(t, { state, methods } = {}) {
  const root = tempRoot(t);
  const path = join(root, 'state', 'watch.json');
  if (state) writeFileSync(path, JSON.stringify(state));
  const previous = release('a');
  const candidate = release('b');
  const events = [];
  const registry = { atPointer: t.mock.fn(async () => { events.push(['pointer']); return candidate; }) };
  const implementation = { gateWhenIdle: () => true, runningPair: () => containerIds, ...methods };
  const runtime = {};
  for (const name of ['images', 'startDatabase', 'gateWhenIdle', 'backup', 'install', 'openGate', 'stopSite', 'runningPair']) {
    runtime[name] = t.mock.fn((...args) => {
      events.push([name, ...args]);
      return implementation[name]?.(...args);
    });
  }
  const reopen = () => new StagingWatcher(root, registry, runtime);
  const readState = () => JSON.parse(readFileSync(path, 'utf8'));
  return { root, path, runtime, registry, events, previous, candidate, reopen, readState, watcher: reopen() };
}

test('первая установка записывает schema 1, повторная проверка не переключает пару', async t => {
  const { watcher, candidate, events, reopen, readState, runtime } = watcherFixture(t);
  assert.equal(await watcher.run(), `deployed ${candidate.revision}`);
  assert.deepEqual(events, [['pointer'], ['images', candidate], ['startDatabase'], ['backup'], ['install', candidate], ['openGate']]);
  assert.equal(readState().schema, 1);
  assert.deepEqual(readState().current, candidate);
  assert.equal(readState().last.status, 'deployed');
  assert.equal(readState().pending, undefined);
  assert.equal(await reopen().run(), `Current ${candidate.revision}`);
  assert.equal(runtime.install.mock.callCount(), 1);
  assert.equal(runtime.backup.mock.callCount(), 1);
  assert.equal(runtime.gateWhenIdle.mock.callCount(), 0);
  assert.deepEqual(events.slice(-2), [['pointer'], ['runningPair', candidate]]);
});

test('на том же указателе восстанавливает остановленную пару без дампа или нового релиза', async t => {
  const { watcher, candidate, events, readState } = watcherFixture(t, {
    state: { schema: 1, current: release('b'), previous: release('a') },
    methods: { runningPair: () => { throw new ReleaseError('web is stopped'); } },
  });
  assert.equal(await watcher.run(), `restarted ${candidate.revision}`);
  assert.deepEqual(events, [['pointer'], ['runningPair', candidate], ['images', candidate, false], ['startDatabase'],
    ['install', candidate], ['openGate']]);
  assert.equal(readState().last.status, 'restarted');
  assert.deepEqual(readState().previous, release('a'));
});

test('занятый шлюз откладывает переключение без дампа и установки', async t => {
  let idle = false;
  const fixture = watcherFixture(t, { state: { schema: 1, current: release('a') }, methods: { gateWhenIdle: () => idle } });
  const { watcher, previous, candidate, events, readState, runtime } = fixture;
  assert.equal(await watcher.run(), `deferred ${candidate.revision}`);
  assert.deepEqual(events, [['pointer'], ['images', candidate], ['startDatabase'], ['gateWhenIdle']]);
  assert.deepEqual(readState().current, previous);
  assert.equal(readState().last.status, 'deferred');
  assert.equal(readState().pending, undefined);
  idle = true;
  assert.equal(await watcher.run(), `deployed ${candidate.revision}`);
  assert.deepEqual(readState().current, candidate);
  assert.deepEqual(readState().previous, previous);
  assert.equal(runtime.backup.mock.callCount(), 1);
});

test('записывает фазу перед каждой операцией и открывает шлюз после фиксации новой пары', async t => {
  let readState;
  const { watcher, candidate, previous, readState: read } = watcherFixture(t, {
    state: { schema: 1, current: release('a') },
    methods: {
      gateWhenIdle: () => { assert.equal(readState().pending.phase, 'reserving'); return true; },
      backup: () => assert.equal(readState().pending.phase, 'reserving'),
      install: target => {
        assert.deepEqual(readState().pending, { phase: 'switching', release: target });
        assert.deepEqual(readState().current, previous);
      },
      openGate: () => {
        assert.deepEqual(readState().pending, { phase: 'opening', release: candidate });
        assert.deepEqual(readState().current, candidate);
        assert.deepEqual(readState().previous, previous);
      },
    },
  });
  readState = read;
  await watcher.run();
  assert.equal(readState().last.status, 'deployed');
  assert.equal(readState().pending, undefined);
});

test('откат возвращает прежнюю пару, таймер пропускает отвергнутый digest, а force-retry повторяет установку', async t => {
  let failCandidate = true;
  const { watcher, candidate, previous, events, readState, runtime } = watcherFixture(t, {
    state: { schema: 1, current: release('a') },
    methods: { install: item => {
      if (item.revision === release('b').revision && failCandidate) throw new ReleaseError('candidate not ready');
    } },
  });
  await assert.rejects(() => watcher.run(), /candidate not ready/u);
  assert.deepEqual(events.slice(-4), [['install', candidate], ['images', previous, false], ['install', previous], ['openGate']]);
  assert.deepEqual(readState().current, previous);
  assert.equal(readState().last.status, 'rolled_back');
  assert.equal(readState().pending, undefined);
  assert.equal(await watcher.run(), `Rejected ${candidate.revision}. Use --force-retry after resolving the failure.`);
  assert.equal(runtime.install.mock.callCount(), 2);
  failCandidate = false;
  assert.equal(await watcher.run({ forceRetry: true }), `deployed ${candidate.revision}`);
  assert.equal(runtime.install.mock.callCount(), 3);
  assert.deepEqual(readState().current, candidate);
});

test('неудачный откат останавливает пару и сохраняет дамп', async t => {
  let backupPath;
  const { watcher, root, events, previous, readState, runtime } = watcherFixture(t, {
    state: { schema: 1, current: release('a') },
    methods: {
      backup: () => writeFileSync(backupPath, 'fixture-dump'),
      install: () => { throw new ReleaseError('site not ready'); },
    },
  });
  backupPath = join(root, 'state', 'pre-deploy.dump');
  await assert.rejects(() => watcher.run(), /site not ready/u);
  assert.deepEqual(events.slice(-3), [['install', previous], ['stopSite'], ['openGate']]);
  assert.equal(readFileSync(backupPath, 'utf8'), 'fixture-dump');
  assert.equal(runtime.backup.mock.callCount(), 1);
  assert.equal(readState().last.status, 'stopped');
});

test('восстанавливает прерванные фазы до чтения указателя реестра', async t => {
  const previous = release('a');
  const candidate = release('b');
  const cases = [
    ['reserving', previous, 'retry', [['startDatabase'], ['openGate']]],
    ['switching', previous, 'rolled_back', [['startDatabase'], ['images', previous, false], ['install', previous], ['openGate']]],
    ['opening', candidate, 'deployed', [['startDatabase'], ['openGate']]],
  ];
  for (const [phase, current, status, expected] of cases) {
    await t.test(phase, async scenario => {
      const state = { schema: 1, current, pending: { phase, release: candidate } };
      const { watcher, registry, events, readState } = watcherFixture(scenario, { state });
      assert.equal(await watcher.run(), `${status} ${candidate.revision}`);
      assert.deepEqual(events, expected);
      assert.equal(registry.atPointer.mock.callCount(), 0);
      assert.equal(readState().pending, undefined);
      assert.equal(readState().last.status, status);
    });
  }
});

test('ошибка дампа возвращает открытый шлюз и оставляет выпуск доступным для повтора', async t => {
  let failed = false;
  const { watcher, candidate, events, runtime, readState } = watcherFixture(t, {
    state: { schema: 1, current: release('a') },
    methods: { backup: () => {
      if (!failed) { failed = true; throw new ReleaseError('backup failed'); }
    } },
  });
  await assert.rejects(() => watcher.run(), /backup failed/u);
  assert.deepEqual(events.slice(-3), [['gateWhenIdle'], ['backup'], ['openGate']]);
  assert.equal(runtime.install.mock.callCount(), 0);
  assert.equal(readState().last.status, 'retry');
  assert.equal(await watcher.run(), `deployed ${candidate.revision}`);
  assert.equal(runtime.install.mock.callCount(), 1);
});

test('показывает статус только проверенной запущенной пары без записи состояния', t => {
  let healthy = true;
  const current = release('a');
  const { watcher, registry, path } = watcherFixture(t, {
    state: { schema: 1, current },
    methods: { runningPair: () => {
      if (!healthy) throw new ReleaseError('unhealthy');
      return containerIds;
    } },
  });
  const before = readFileSync(path, 'utf8');
  assert.deepEqual(watcher.status().running, { revision: current.revision, web: current.web,
    opencode: current.opencode, containers: containerIds });
  healthy = false;
  assert.equal(watcher.status().running, null);
  assert.equal(registry.atPointer.mock.callCount(), 0);
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('отклоняет чужую схему, фазу и production-образ в staging state', t => {
  const { path, reopen } = watcherFixture(t);
  const staged = release('a');
  const other = { ...staged, web: staged.web.replace('pero-cad-staging-web', 'pero-cad-web') };
  for (const [state, expected] of [
    [{ schema: 2 }, /Unknown staging watcher state format/u],
    [{ schema: 1, pending: { phase: 'testing', release: staged } }, /Unknown interrupted staging phase/u],
    [{ schema: 1, current: other }, /outside the release contract/u],
  ]) {
    writeFileSync(path, JSON.stringify(state));
    assert.throws(reopen, expected);
  }
});

function runtimeFixture(t, run, options = {}) {
  const root = tempRoot(t);
  const command = t.mock.fn(run);
  const runtime = new StagingRuntime(root, { run: command, ...options });
  return { root, command, runtime };
}

function commands(mock) {
  return mock.mock.calls.map(call => call.arguments);
}

test('запускает только PostgreSQL и открывает шлюз после появления таблицы', t => {
  const results = [ok(), ok('f'), ok('t'), ok('f')];
  const { root, runtime, command } = runtimeFixture(t, () => results.shift());
  const permit = join(root, 'verification', 'owner-retry.json');
  writeFileSync(permit, '{}');
  runtime.startDatabase();
  runtime.openGate();
  assert(existsSync(permit));
  runtime.openGate();
  assert(!existsSync(permit));
  const issued = commands(command);
  assert.deepEqual(issued[0].slice(0, 2), ['docker', ['compose', '--project-name', 'pero-cad-staging',
    '-f', 'db.compose.yaml', 'up', '-d', '--wait', '--wait-timeout', '60', 'postgres']]);
  assert.equal(issued[0][2].timeout, 300_000);
  assert.equal(issued[1][2].input, "SELECT to_regclass('public.web_release_gate') IS NOT NULL;\n");
  assert.equal(issued[2][2].input, issued[1][2].input);
  assert.match(issued[3][2].input, /SET paused=false/u);
});

test('пишет pg_dump напрямую в закрытый файл и атомарно заменяет старый дамп после проверки', t => {
  const data = Buffer.alloc(2 * 1024 * 1024, 17);
  const env = { PATH: 'fixture', CAD_WEB_IMAGE: 'override' };
  const { root, runtime, command } = runtimeFixture(t, (_program, _args, options) => {
    assert.equal(typeof options.stdio[1], 'number');
    assert.deepEqual(options.stdio.filter(stream => stream === 'ignore'), ['ignore', 'ignore']);
    writeFileSync(options.stdio[1], data);
    return ok();
  }, { env });
  const dump = join(root, 'state', 'pre-deploy.dump');
  writeFileSync(dump, 'old');
  runtime.backup();
  const [[program, args, settings]] = commands(command);
  assert.equal(program, 'docker');
  assert.deepEqual(args, ['compose', '--project-name', 'pero-cad-staging', '-f', 'db.compose.yaml', 'exec', '-T',
    'postgres', 'sh', '-ec', 'exec pg_dump -w -Fc --no-owner -U "$POSTGRES_USER" -d "$POSTGRES_DB"']);
  assert.deepEqual(settings.env, { PATH: 'fixture' });
  assert.equal(settings.cwd, root);
  assert.equal(settings.timeout, 180_000);
  assert.equal(settings.killSignal, 'SIGKILL');
  assert(readFileSync(dump).equals(data));
  if (process.platform !== 'win32') assert.equal(statSync(dump).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(root, 'state')), ['pre-deploy.dump']);
});

test('пустой, неуспешный и прерванный дампы оставляют предыдущую резервную копию', async t => {
  const cases = [
    ['пустой', ok(), false, /dump is empty/u],
    ['ненулевой выход', { status: 4 }, true, /Could not back up staging PostgreSQL/u],
    ['тайм-аут', { status: null, error: new Error('закрытая диагностика') }, true, /Could not back up staging PostgreSQL/u],
  ];
  for (const [label, result, writeBytes, pattern] of cases) {
    await t.test(label, scenario => {
      const { root, runtime } = runtimeFixture(scenario, (_program, _args, options) => {
        if (writeBytes) writeFileSync(options.stdio[1], 'partial-fixture');
        return result;
      });
      const folder = join(root, 'state');
      const dump = join(folder, 'pre-deploy.dump');
      writeFileSync(dump, 'old-fixture');
      assert.throws(() => runtime.backup(), pattern);
      assert.equal(readFileSync(dump, 'utf8'), 'old-fixture');
      assert.deepEqual(readdirSync(folder), ['pre-deploy.dump']);
    });
  }
});

test('сверяет закреплённые образы запущенной пары и открывает доступ только при healthy обоих контейнеров', t => {
  let opencodeHealth = 'starting';
  const candidate = release('a');
  const { runtime, command } = runtimeFixture(t, (_program, args) => {
    if (args.includes('ps')) return ok(containerIds[args.at(-1)]);
    if (args[2] === '{{.Config.Image}}') return ok(args.at(-1) === webId ? candidate.web : candidate.opencode);
    assert.equal(args[2], '{{.State.Health.Status}}');
    return ok(args.at(-1) === webId ? 'healthy' : opencodeHealth);
  });
  assert.throws(() => runtime.runningPair(candidate), /Staging opencode is not healthy/u);
  opencodeHealth = 'healthy';
  assert.deepEqual(runtime.runningPair(candidate), containerIds);
  assert.deepEqual(commands(command).slice(-2).map(([, args]) => args), [
    ['inspect', '--format', '{{.State.Health.Status}}', webId],
    ['inspect', '--format', '{{.State.Health.Status}}', opencodeId],
  ]);
});

test('без release.env не останавливает сервисы, а при откате останавливает только web и OpenCode', t => {
  const { runtime, command } = runtimeFixture(t, () => ok());
  runtime.stopSite();
  assert.equal(command.mock.callCount(), 0);
  writeFileSync(runtime.file, 'fixture');
  runtime.stopSite();
  assert.deepEqual(commands(command)[0].slice(0, 2), ['docker', [...runtime.compose.slice(1), 'stop', 'web', 'opencode']]);
});

test('CLI показывает справку и отклоняет несовместимые флаги до обращения к стенду', async t => {
  const log = t.mock.method(console, 'log', () => {});
  const error = t.mock.method(console, 'error', () => {});
  const flags = /\[--status\|--force-retry\]/u;
  assert.equal(await main(['--help']), 0);
  assert.match(commands(log)[0][0], flags);
  assert.equal(await main(['--status', '--force-retry']), 2);
  assert.match(commands(error)[0][0], flags);
});
