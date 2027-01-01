import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ReleaseError } from './watch-contract.mjs';
import { Runtime } from './watch-runtime.mjs';

const source = 'https://github.com/belarusnoob/pero-cad';
const webId = 'a'.repeat(12);
const opencodeId = 'b'.repeat(12);
const otherId = 'c'.repeat(12);
const imageNames = ['web', 'opencode'];
const ok = (stdout = '') => ({ status: 0, stdout });

function release(staging = false) {
  const packageName = staging ? 'pero-cad-staging' : 'pero-cad';
  return {
    schemaVersion: 1,
    revision: 'd'.repeat(40),
    platform: 'linux/amd64',
    web: `ghcr.io/belarusnoob/${packageName}-web@sha256:${'a'.repeat(64)}`,
    opencode: `ghcr.io/belarusnoob/${packageName}-opencode@sha256:${'b'.repeat(64)}`,
    opencodeInputs: `sha256:${'c'.repeat(64)}`,
    manifestDigest: `sha256:${'d'.repeat(64)}`,
  };
}

function inspection(candidate, name) {
  return {
    Os: 'linux',
    Architecture: 'amd64',
    RepoDigests: [candidate[name]],
    Config: { Labels: { 'org.opencontainers.image.source': source.toUpperCase(),
      'org.opencontainers.image.revision': candidate.revision, 'io.pero.cad.opencode-inputs': candidate.opencodeInputs } },
  };
}

function fixture(t, { run, drainSeconds = 30, ...options } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pero-watch-runtime-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const folder of ['state', 'verification']) mkdirSync(join(root, folder));
  const command = t.mock.fn(run ?? (() => assert.fail('Внешняя команда в тесте Runtime')));
  const runtime = new Runtime(root, drainSeconds, { run: command, ...options });
  return { root, runtime, command };
}

function argsOf(mock) {
  return mock.mock.calls.map(call => call.arguments);
}

function matchesReleaseError(message) {
  return error => error instanceof ReleaseError && error.message === message;
}

test('выделяет команды staging и удаляет из окружения переопределения Compose и образов', t => {
  const env = { PATH: 'fixture-path', KEEP: 'fixture-value', CAD_WEB_IMAGE: 'override', CAD_OPENCODE_IMAGE: 'override',
    COMPOSE_FILE: 'override', COMPOSE_ENV_FILES: 'override', COMPOSE_PROJECT_NAME: 'override' };
  const { root, runtime, command } = fixture(t, { staging: true, env, run: () => ok(' \r\n count \n ') });
  const prefix = ['docker', 'compose', '--project-name', 'pero-cad-staging'];
  const file = join(root, 'state', 'release.env');
  assert.equal(runtime.file, file);
  assert.deepEqual(runtime.database, [...prefix, '-f', 'db.compose.yaml']);
  assert.deepEqual(runtime.compose, [...prefix, '--env-file', file, '-f', 'db.compose.yaml', '-f', 'compose.yaml', '-f', 'staging.compose.yaml']);
  assert.deepEqual(runtime.env, { PATH: 'fixture-path', KEEP: 'fixture-value' });
  assert.equal(env.CAD_WEB_IMAGE, 'override');
  assert.equal(runtime.execute(['docker', 'compose', 'ps'], 'Проверка', { timeout: 7, data: 'fixture-input' }), 'count');
  const [program, args, settings] = argsOf(command)[0];
  assert.equal(program, 'docker');
  assert.deepEqual(args, ['compose', 'ps']);
  assert.equal(settings.cwd, root);
  assert.deepEqual(settings.env, runtime.env);
  assert.equal(settings.input, 'fixture-input');
  assert.equal(settings.encoding, 'utf8');
  assert.equal(settings.timeout, 7000);
  assert.deepEqual(settings.stdio, ['pipe', 'pipe', 'ignore']);
});

test('различает необязательный ненулевой выход и сбой запуска без диагностических данных команды', t => {
  const hidden = 'private-fixture-content';
  const outcomes = [ok('без тайм-аута'), { status: 2, stdout: hidden, stderr: hidden },
    { status: 4, stdout: hidden, stderr: hidden }, { status: null, signal: 'SIGTERM' }, { status: null, error: new Error(hidden) }];
  const { runtime, command } = fixture(t, { run: () => outcomes.shift() });
  const call = (options = {}) => runtime.execute(['docker', 'inspect'], 'Inspect candidate', options);
  assert.equal(call({ timeout: null }), 'без тайм-аута');
  assert.equal(argsOf(command)[0][2].timeout, undefined);
  assert.equal(call({ optional: true }), null);
  assert.throws(() => call(), matchesReleaseError('Inspect candidate failed (exit 4).'));
  assert.throws(() => call(), matchesReleaseError('Inspect candidate failed (exit -15).'));
  assert.throws(() => call({ optional: true }), matchesReleaseError('Inspect candidate could not finish.'));
});

test('конечный тайм-аут завершает команду через SIGKILL, а полная приёмка ждёт её выхода', t => {
  const { runtime, command } = fixture(t, { run: () => ok() });
  runtime.execute(['docker', 'inspect'], 'Inspect candidate');
  runtime.execute(['docker', 'inspect'], 'Inspect candidate', { timeout: 25 });
  runtime.execute(['bash', 'accept-release.sh'], 'Browser acceptance', { timeout: null });
  assert.deepEqual(argsOf(command).map(([, , { timeout, killSignal }]) => [timeout, killSignal]), [
    [120_000, 'SIGKILL'], [25_000, 'SIGKILL'], [undefined, undefined],
  ]);
});

test('пытается получить отдельную блокировку шлюза перед чтением ходов и импортов', t => {
  const { runtime } = fixture(t);
  const outcomes = ['busy', 'claimed', 'missing'];
  const pg = t.mock.method(runtime, 'pg', () => outcomes.shift());
  assert.equal(runtime.gateWhenIdle(), false);
  assert.equal(runtime.gateWhenIdle(), true);
  assert.throws(() => runtime.gateWhenIdle(), /migration 008/u);
  const [query] = argsOf(pg)[0];
  const offsets = ['BEGIN ISOLATION LEVEL READ COMMITTED', 'FOR UPDATE SKIP LOCKED', '\\gset', '\\if :gate_locked',
    "to_regclass('public.cad_import_jobs')", "FROM cad_import_jobs WHERE status IN ('queued', 'running')",
    'UPDATE web_release_gate SET paused=true', "FROM web_turns WHERE status IN ('queued', 'running')", '\nCOMMIT;']
    .map(fragment => query.indexOf(fragment));
  assert(offsets.every((offset, i) => offset >= 0 && (i === 0 || offset > offsets[i - 1])));
  assert.match(query, /\\elif :gate_present\nSELECT 'busy';\n\\else\nSELECT 'missing';/u);
});

test('считает очередь с импортами и оставляет вариант для базы без таблицы импортов', t => {
  const responses = [' 12\n', '12x'];
  const { runtime, command } = fixture(t, { run: () => ok(responses.shift()) });
  assert.equal(runtime.activeTurns(), 12);
  assert.throws(() => runtime.activeTurns(), /Invalid active turn count/u);
  const [program, args, settings] = argsOf(command)[0];
  assert.equal(program, 'docker');
  assert.deepEqual(args, ['compose', '--project-name', 'pero-cad', '-f', 'db.compose.yaml', 'exec', '-T', 'postgres', 'sh', '-ec',
    'exec psql -XqAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"']);
  assert.equal(settings.timeout, 25_000);
  assert.match(settings.input, /SELECT \(SELECT count\(\*\) FROM web_turns[^\n]*\) \+ \(SELECT count\(\*\) FROM cad_import_jobs/u);
  assert.match(settings.input, /\\else\nSELECT count\(\*\) \+ :'studio_jobs'::bigint FROM web_turns[^\n]+;\n\\endif/u);
});

test('учитывает очередь своей студии на каждом сервере при наличии таблицы', t => {
  for (const staging of [true, false]) {
    const { runtime } = fixture(t, { staging });
    const results = ['1', 'busy'];
    const pg = t.mock.method(runtime, 'pg', () => results.shift());
    assert.equal(runtime.activeTurns(), 1);
    assert.equal(runtime.gateWhenIdle(), false);
    const [[count], [claim]] = argsOf(pg);

    for (const sql of [count, claim]) {
      assert.match(sql, /to_regclass\('public\.studio_dispatch'\) IS NOT NULL AS studio_table_exists/u);
      assert.match(sql, /\\if :studio_table_exists\nSELECT count\(\*\) AS studio_jobs FROM public\.studio_dispatch WHERE workspace_id='pero-(staging|production)'\n\\gset\n\\else\n\\set studio_jobs 0\n\\endif/u);
      assert.ok(sql.includes("workspace_id='pero-"+(staging?'staging':'production')+"'"));
    }
    assert.equal((count.match(/\+ :'studio_jobs'::bigint/gu) ?? []).length, 2);
    assert.ok(claim.indexOf('FOR UPDATE SKIP LOCKED') < claim.indexOf('public.studio_dispatch'));
    assert.ok(claim.indexOf('public.studio_dispatch') < claim.indexOf('UPDATE web_release_gate SET paused=true'));
    assert.match(claim, /WHERE singleton AND :'studio_jobs'::bigint = 0 AND :'imports_idle'::boolean/u);
  }
});

test('удаляет разрешение на повтор только после подтверждённого открытия шлюза', t => {
  const responses = ['t', 't', 'f'];
  const { root, runtime, command } = fixture(t, { run: () => ok(responses.shift()) });
  const permit = join(root, 'verification', 'owner-retry.json');
  writeFileSync(permit, '{}');
  runtime.gate(true);
  assert(existsSync(permit));
  assert.throws(() => runtime.gate(false), /migration 008/u);
  assert(existsSync(permit));
  runtime.gate(false);
  assert(!existsSync(permit));
  assert.deepEqual(argsOf(command).map(([, , options]) => options.input), [
    "SET lock_timeout='12s'; UPDATE web_release_gate SET paused=true WHERE singleton=true RETURNING paused;\n",
    "SET lock_timeout='12s'; UPDATE web_release_gate SET paused=false WHERE singleton=true RETURNING paused;\n",
    "SET lock_timeout='12s'; UPDATE web_release_gate SET paused=false WHERE singleton=true RETURNING paused;\n",
  ]);
});

test('ждёт исчезновения активных работ с опросом раз в три секунды', t => {
  let time = 0;
  const sleep = t.mock.fn(delay => { time += delay; });
  const { runtime, command } = fixture(t, { monotonic: () => time, sleep });
  const counts = [2, 1, 0];
  t.mock.method(runtime, 'activeTurns', () => counts.shift());
  runtime.drain();
  assert.deepEqual(argsOf(sleep), [[3000], [3000]]);
  assert.equal(command.mock.callCount(), 0);
});

test('истечение времени ожидания оставляет воркеры запущенными', t => {
  let time = 0;
  const sleep = t.mock.fn(delay => { time += delay; });
  const { runtime, command } = fixture(t, { drainSeconds: 3, monotonic: () => time, sleep });
  const active = t.mock.method(runtime, 'activeTurns', () => 1);
  assert.throws(() => runtime.drain(), matchesReleaseError('Queued or running turns did not drain. Workers were left running.'));
  assert.equal(active.mock.callCount(), 2);
  assert.deepEqual(argsOf(sleep), [[3000]]);
  assert.equal(command.mock.callCount(), 0);
});

test('rollback переиспользует закреплённый локальный образ и загружает только отсутствующий', t => {
  const candidate = release();
  const replies = [ok(JSON.stringify([inspection(candidate, 'web')])), { status: 1 }, ok(),
    ok(JSON.stringify([inspection(candidate, 'opencode')]))];
  const { runtime, command } = fixture(t, { run: () => replies.shift() });
  runtime.images(candidate, false);
  assert.deepEqual(argsOf(command).map(([, args]) => args), [
    ['image', 'inspect', candidate.web],
    ['image', 'inspect', candidate.opencode],
    ['pull', '--platform', 'linux/amd64', candidate.opencode],
    ['image', 'inspect', candidate.opencode],
  ]);
  assert.equal(argsOf(command)[2][2].timeout, 900_000);
});

test('загружает и проверяет только закреплённые образы своего канала', t => {
  const candidate = release(true);
  const { runtime, command } = fixture(t, { staging: true, run: (_cmd, args) => args[0] === 'pull' ? ok()
    : ok(JSON.stringify([inspection(candidate, args.at(-1) === candidate.web ? 'web' : 'opencode')])) });
  assert.throws(() => runtime.images(release()), /reference is outside the release contract/u);
  assert.equal(command.mock.callCount(), 0);
  runtime.images(candidate);
  assert.deepEqual(argsOf(command).map(([, args]) => args), imageNames.flatMap(name => [
    ['pull', '--platform', 'linux/amd64', candidate[name]], ['image', 'inspect', candidate[name]],
  ]));
});

test('отклоняет несовпадающий digest, платформу и метки', async t => {
  const candidate = release();
  const cases = [
    ['другой digest', 'web', image => { image.RepoDigests = [candidate.opencode]; }, /pinned linux\/amd64 digest/u],
    ['строка вместо списка digest', 'web', image => { image.RepoDigests = candidate.web; }, /pinned linux\/amd64 digest/u],
    ['другая архитектура', 'web', image => { image.Architecture = 'arm64'; }, /pinned linux\/amd64 digest/u],
    ['массив вместо платформы', 'web', image => { image.Os = ['linux']; }, /pinned linux\/amd64 digest/u],
    ['чужой исходник', 'web', image => { image.Config.Labels['org.opencontainers.image.source'] = 'another-repo'; }, /Unexpected web source/u],
    ['другая ревизия', 'web', image => { image.Config.Labels['org.opencontainers.image.revision'] = '0'.repeat(40); }, /Unexpected web build revision/u],
    ['другой набор входов OpenCode', 'opencode', image => { image.Config.Labels['io.pero.cad.opencode-inputs'] = candidate.web; }, /Unexpected OpenCode build inputs/u],
  ];
  for (const [label, target, mutate, pattern] of cases) {
    await t.test(label, scenario => {
      const { runtime } = fixture(scenario, { run: (_cmd, args) => {
        const name = args.at(-1) === candidate.web ? 'web' : 'opencode';
        const image = inspection(candidate, name);
        if (name === target) mutate(image);
        return ok(JSON.stringify([image]));
      } });
      assert.throws(() => runtime.images(candidate, false), pattern);
    });
  }
});

test('записывает только закреплённую пару перед Compose up и сверяет Config.Image контейнеров', t => {
  const candidate = release();
  const { root, runtime, command } = fixture(t, { run: (_cmd, args) => {
    if (args.includes('up')) {
      assert.equal(readFileSync(join(root, 'state', 'release.env'), 'utf8'),
        `CAD_WEB_IMAGE=${candidate.web}\nCAD_OPENCODE_IMAGE=${candidate.opencode}\n`);
      return ok();
    }
    if (args.includes('ps')) return ok(args.at(-1) === 'web' ? webId : opencodeId);
    return ok(args.at(-1) === webId ? candidate.web : candidate.opencode);
  } });
  runtime.install(candidate);
  assert.deepEqual(argsOf(command).map(([, args]) => args), [
    [...runtime.compose.slice(1), 'up', '-d', '--wait', '--wait-timeout', '120', '--no-build', '--pull', 'never'],
    [...runtime.compose.slice(1), 'ps', '-q', 'web'], ['inspect', '--format', '{{.Config.Image}}', webId],
    [...runtime.compose.slice(1), 'ps', '-q', 'opencode'], ['inspect', '--format', '{{.Config.Image}}', opencodeId],
  ]);
  assert.equal(argsOf(command)[0][2].timeout, 180_000);
  assert.deepEqual(runtime.runningPair(candidate), { web: webId, opencode: opencodeId });
});

test('отклоняет неоднозначный список контейнеров и подмену Config.Image', t => {
  const responses = [`${webId}\n${otherId}`, 'не ID', webId, release().opencode];
  const { runtime } = fixture(t, { run: () => ok(responses.shift()) });
  assert.throws(() => runtime.runningPair(release()), /Expected one running web container/u);
  assert.throws(() => runtime.runningPair(release()), /Expected one running web container/u);
  assert.throws(() => runtime.runningPair(release()), /running web container has a different image/u);
});

test('при отказе первого выпуска останавливает только контейнеры этого кандидата', t => {
  const candidate = release();
  const { runtime, command } = fixture(t, { run: (_program, args) => {
    if (args.includes('ps')) return ok(args.at(-1) === 'web' ? `${webId}\r\n${otherId}` : opencodeId);
    if (args[0] === 'inspect') return ok(args.at(-1) === webId ? candidate.web : 'previous-image');
    return ok();
  } });
  runtime.stopFirstCandidate(candidate);
  assert.equal(command.mock.callCount(), 0);
  writeFileSync(runtime.file, 'fixture');
  runtime.stopFirstCandidate(candidate);
  const stops = argsOf(command).filter(([, args]) => args[0] === 'stop');
  assert.deepEqual(stops.map(([, args]) => args), [['stop', webId]]);
});

test('удаляет только собственный прерванный контейнер QA', t => {
  const { root, runtime, command } = fixture(t, { run: () => ok('fixture-container') });
  assert.throws(() => runtime.stopQa(join(root, 'state', 'outside', 'aaaaaaaaaaaa-bbbbbbbbbb', 'acceptance.json')),
    /Unexpected release acceptance directory/u);
  assert.throws(() => runtime.stopQa(join(root, 'state', 'acceptance', 'bad-name', 'acceptance.json')),
    /Unexpected release acceptance directory/u);
  assert.equal(command.mock.callCount(), 0);
  runtime.stopQa(join(root, 'state', 'acceptance', 'aaaaaaaaaaaa-bbbbbbbbbb', 'acceptance.json'));
  assert.deepEqual(argsOf(command).map(([, args]) => args), [
    ['container', 'inspect', 'pero-cad-release-qa-aaaaaaaaaaaa-bbbbbbbbbb'],
    ['rm', '-f', 'pero-cad-release-qa-aaaaaaaaaaaa-bbbbbbbbbb'],
  ]);
});

test('проверяет провайдера через stdin Node закреплённого web-контейнера', t => {
  const root = mkdtempSync(join(tmpdir(), 'pero-watch-operator-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { runtime, command } = fixture(t, { scriptDirectory: root, run: () => ok() });
  assert.throws(() => runtime.preflight(), /preflight script is missing/u);
  assert.equal(command.mock.callCount(), 0);
  const checks = 'console.log("fixture");\n';
  writeFileSync(join(root, 'check-provider.mjs'), checks);
  runtime.preflight();
  assert.deepEqual(argsOf(command)[0][1].slice(-5), ['exec', '-T', 'web', 'node', '--input-type=module']);
  assert.equal(argsOf(command)[0][2].timeout, 80_000);
  assert.equal(argsOf(command)[0][2].input, checks);
});

test('приёмка разбирает исходные байты, сверяет отчёт и геометрию до обновления корпуса', t => {
  const previous = { version: 1, cases: ['previous'] };
  const latest = { version: 1, cases: ['current'] };
  const manifest = Buffer.from('{"cases":["fixture"]}');
  const report = { status: 'passed' };
  const geometry = { checked: true };
  const reportBytes = Buffer.from('{\n  "status": "passed"\n}\n');
  const geometryBytes = Buffer.from('{"checked" : true} \n');
  const parsed = [];
  const events = [];
  const candidate = release();
  const acceptance = {
    referenceInventory(bytes, saved) {
      events.push('inventory');
      assert.deepEqual(bytes, manifest);
      assert.deepEqual(saved, previous);
      return latest;
    },
    parseAcceptanceEvidence(bytes, kind) {
      events.push(`parse-${kind}`);
      parsed.push([kind, bytes]);
      return JSON.parse(bytes.toString('utf8'));
    },
    verifyAcceptance(summary, pin, mode, options) {
      events.push('browser');
      assert.deepEqual([summary, pin, mode, options], [report, candidate, 'mini', { requireCurrent: true }]);
    },
    verifyReferenceSuite(summary, bytes, measured) {
      events.push('geometry');
      assert.deepEqual([summary, bytes, measured], [report, manifest, geometry]);
    },
  };
  const { root, runtime, command } = fixture(t, { acceptance, run: (_program, args) => {
    events.push('execute');
    const output = args.at(-1);
    if (process.platform !== 'win32') assert.equal(statSync(output).mode & 0o777, 0o700);
    writeFileSync(join(output, 'acceptance.json'), reportBytes);
    writeFileSync(join(output, 'geometry.json'), geometryBytes);
    return ok();
  } });
  const suite = join(root, 'state', 'reference-suite');
  const inventory = join(root, 'state', 'reference-inventory.json');
  const output = join(root, 'state', 'acceptance', 'aaaaaaaaaaaa-bbbbbbbbbb');
  mkdirSync(suite);
  writeFileSync(join(suite, 'manifest.json'), manifest);
  writeFileSync(inventory, JSON.stringify(previous));
  runtime.accept(candidate, 'mini', output);
  assert.deepEqual(events, ['inventory', 'execute', 'parse-summary', 'browser', 'parse-geometry', 'geometry']);
  assert.deepEqual(parsed, [['summary', reportBytes], ['geometry', geometryBytes]]);
  const [program, args, settings] = argsOf(command)[0];
  assert.equal(program, 'bash');
  assert.equal(args[0].endsWith('accept-release.sh'), true);
  assert.deepEqual(args.slice(1), [root, candidate.web, 'mini', output]);
  assert.equal(settings.timeout, undefined);
  assert.deepEqual(JSON.parse(readFileSync(inventory, 'utf8')), latest);
});

test('отказ проверки приёмки преобразуется в ReleaseError и сохраняет старый корпус', t => {
  const acceptance = {
    referenceInventory: () => ({ mutated: true }),
    parseAcceptanceEvidence: bytes => JSON.parse(bytes.toString('utf8')),
    verifyAcceptance: () => assert.fail('Независимая сверка не пройдена.'),
    verifyReferenceSuite: () => assert.fail('Лишняя проверка геометрии'),
  };
  const { root, runtime } = fixture(t, { acceptance, run: (_program, args) => {
    writeFileSync(join(args.at(-1), 'acceptance.json'), '{}');
    return ok();
  } });
  const suite = join(root, 'state', 'reference-suite');
  const inventory = join(root, 'state', 'reference-inventory.json');
  mkdirSync(suite);
  writeFileSync(join(suite, 'manifest.json'), '{}');
  writeFileSync(inventory, '{}');
  assert.throws(() => runtime.accept(release(), 'mini', join(root, 'state', 'acceptance', 'aaaaaaaaaaaa-bbbbbbbbbb')),
    matchesReleaseError('Независимая сверка не пройдена.'));
  assert.equal(readFileSync(inventory, 'utf8'), '{}');
});

test('SyntaxError при разборе геометрии останавливает сверку и запись корпуса', t => {
  const geometry = Buffer.from('{"triangles":3.0}');
  const syntax = new SyntaxError('Некорректное число в доказательстве.');
  const geometricCheck = t.mock.fn(() => {});
  const acceptance = {
    referenceInventory: () => ({ changed: true }),
    parseAcceptanceEvidence(bytes, kind) {
      if (kind === 'geometry' && geometry.equals(bytes)) throw syntax;
      return JSON.parse(bytes.toString('utf8'));
    },
    verifyAcceptance: () => {},
    verifyReferenceSuite: geometricCheck,
  };
  const { root, runtime } = fixture(t, { acceptance, run: (_program, args) => {
    const output = args.at(-1);
    writeFileSync(join(output, 'acceptance.json'), '{}');
    writeFileSync(join(output, 'geometry.json'), geometry);
    return ok();
  } });
  const suite = join(root, 'state', 'reference-suite');
  const inventory = join(root, 'state', 'reference-inventory.json');
  mkdirSync(suite);
  writeFileSync(join(suite, 'manifest.json'), '{}');
  writeFileSync(inventory, '{}');
  const output = join(root, 'state', 'acceptance', 'aaaaaaaaaaaa-bbbbbbbbbb');
  assert.throws(() => runtime.accept(release(), 'mini', output), error => error === syntax);
  assert.equal(geometricCheck.mock.callCount(), 0);
  assert.equal(readFileSync(inventory, 'utf8'), '{}');
});
