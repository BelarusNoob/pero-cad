import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import {
  DIMENSIONS, OPTIONAL, PRIMARY, RECEIPTS, RECEIPT_BEFORE_TELEMETRY, RECEIPT_PROJECTIONS,
  RECEIPT_WITH_DIAGNOSTICS, RECEIPT_WITH_TELEMETRY,
} from './archive-v1.mjs';
import { captureDatabase, manifestQuery, matchingSnapshot, receiptProjection, restoreDatabase } from './migration-db.mjs';

const container = 'fixture-postgres';
const database = 'fixture-database';
const snapshotId = '00000003-0000001B-1';
const revisionId = '12345678-2222-3333-4444-555555555555';
const artifactSha = 'a'.repeat(64);
const selectedTables = [...PRIMARY, RECEIPTS];
const bytesHash = value => createHash('sha256').update(value).digest('hex');

function fingerprints(names, count) {
  return Object.fromEntries(names.map(name => [name, { count, sha256: bytesHash(`${name}:${count}`) }]));
}

function state(names = selectedTables, count = 1, artifact = null) {
  return { tables: fingerprints(names, count), unfinished: 0, artifact };
}

function relations(names) {
  return ['PERO_RELATIONS', Object.fromEntries(OPTIONAL.map(table => [table, names.includes(table)]))];
}

function taggedFixture(t, outputs = []) {
  const queue = [...outputs];
  return {
    send: t.mock.fn(async () => {}),
    tagged: t.mock.fn(async tag => {
      assert.equal(queue.length > 0, true, 'Неожиданное чтение тега');
      const [expected, result] = queue.shift();
      assert.equal(tag, expected);
      return result;
    }),
  };
}

function argumentsOf(mock) {
  return mock.mock.calls.map(call => call.arguments);
}

test('определяет поколения колонок квитанций и отвергает неполные миграции', async t => {
  for (const [projection, fields] of Object.entries(RECEIPT_PROJECTIONS)) {
    const connection = taggedFixture(t, [['PERO_RECEIPT_COLUMNS', [...fields].reverse()]]);
    assert.equal(await receiptProjection(connection), projection);
    assert.match(argumentsOf(connection.send)[0][0], /attname::text=ANY\(ARRAY\[/u);
  }
  const telemetry = RECEIPT_PROJECTIONS[RECEIPT_WITH_TELEMETRY];
  const diagnostics = RECEIPT_PROJECTIONS[RECEIPT_WITH_DIAGNOSTICS];
  for (const partial of [telemetry.slice(1), diagnostics.slice(0, -1), diagnostics.slice(telemetry.length)]) {
    const connection = taggedFixture(t, [['PERO_RECEIPT_COLUMNS', partial]]);
    await assert.rejects(() => receiptProjection(connection), /incomplete telemetry schema/u);
  }
});

test('сверяет pre-009 по её отпечатку только при пустых новых полях', async t => {
  const expected = state();
  expected.tables[RECEIPTS].sha256 = 'legacy-row-hash';
  const actual = state();
  for (const [result, equivalent] of [
    [{ allTelemetryNull: true, fingerprint: expected.tables[RECEIPTS] }, true],
    [{ allTelemetryNull: false, fingerprint: expected.tables[RECEIPTS] }, false],
    [{ allTelemetryNull: true, fingerprint: { ...expected.tables[RECEIPTS], sha256: 'changed' } }, false],
  ]) {
    const connection = taggedFixture(t, [['PERO_LEGACY_RECEIPTS', result]]);
    assert.deepEqual(await matchingSnapshot(connection, actual, expected, null, RECEIPT_WITH_DIAGNOSTICS), equivalent ? expected : null);
    assert.deepEqual(argumentsOf(connection.tagged), [['PERO_LEGACY_RECEIPTS']]);
    const [query] = argumentsOf(connection.send)[0];
    for (const field of RECEIPT_PROJECTIONS[RECEIPT_WITH_DIAGNOSTICS]) {
      assert(query.includes(`t.${field} IS NOT NULL`));
      assert(query.includes(`'${field}'`));
    }
  }
  assert.deepEqual(actual, state());
});

test('сохраняет телеметрию 009 и вычитает только диагностические поля 012', async t => {
  const expected = state();
  expected.tables[RECEIPTS].sha256 = 'telemetry-row-hash';
  const connection = taggedFixture(t, [['PERO_LEGACY_RECEIPTS', { allTelemetryNull: true, fingerprint: expected.tables[RECEIPTS] }]]);
  assert.deepEqual(await matchingSnapshot(connection, state(), expected, RECEIPT_WITH_TELEMETRY, RECEIPT_WITH_DIAGNOSTICS), expected);
  const [query] = argumentsOf(connection.send)[0];
  for (const field of RECEIPT_PROJECTIONS[RECEIPT_WITH_TELEMETRY]) assert(!query.includes(`t.${field} IS NOT NULL`));
  assert(query.includes('t.reasoning_effort IS NOT NULL'));
  assert(query.includes('t.schema_path IS NOT NULL'));
});

test('совпадение полного отпечатка не позволяет выдать строку 012 за старую проекцию', async t => {
  const actual = state();
  const connection = taggedFixture(t, [['PERO_LEGACY_RECEIPTS', { allTelemetryNull: false, fingerprint: actual.tables[RECEIPTS] }]]);
  assert.equal(await matchingSnapshot(connection, actual, structuredClone(actual), RECEIPT_BEFORE_TELEMETRY, RECEIPT_WITH_DIAGNOSTICS), null);
  assert.equal(connection.tagged.mock.callCount(), 1);
  for (const projection of Object.keys(RECEIPT_PROJECTIONS)) {
    const direct = taggedFixture(t);
    assert.deepEqual(await matchingSnapshot(direct, actual, structuredClone(actual), projection, projection), actual);
    const different = structuredClone(actual);
    different.tables[RECEIPTS].sha256 = 'different';
    assert.equal(await matchingSnapshot(direct, actual, different, projection, projection), null);
    assert.equal(direct.send.mock.callCount(), 0);
  }
});

test('расхождения счётчика, артефакта, статуса и других таблиц запрещают сверку по проекции', async t => {
  const withReviews = [...selectedTables, ...DIMENSIONS];
  const expected = state(withReviews, 1, { id: revisionId, sha256: artifactSha });
  for (const mutate of [
    current => { current.tables.web_revisions.sha256 = 'changed'; },
    current => { current.tables[RECEIPTS].count++; },
    current => { current.tables[DIMENSIONS[0]].sha256 = 'changed'; },
    current => { current.artifact.sha256 = 'changed'; },
    current => { current.unfinished++; },
  ]) {
    const actual = structuredClone(expected);
    actual.tables[RECEIPTS].sha256 = 'full-row-hash';
    mutate(actual);
    const connection = taggedFixture(t);
    assert.equal(await matchingSnapshot(connection, actual, expected, null, RECEIPT_WITH_DIAGNOSTICS), null);
    assert.equal(connection.send.mock.callCount(), 0);
  }
});

test('формирует прежний отпечаток вложений, B3D и версий размерных предложений', () => {
  const query = manifestQuery([...PRIMARY, ...DIMENSIONS], revisionId);
  assert.match(query, /SET LOCAL TIME ZONE 'UTC'/u);
  assert.match(query, /t\.id::text \|\| ':' \|\| t\.version::text/u);
  assert.match(query, /ORDER BY t\.id,t\.version/u);
  assert.match(query, /FROM public\.web_dimension_reviews t/u);
  assert.match(query, /FROM public\.web_revision_dimension_reviews t/u);
  assert.match(query, /encode\(sha256\(t\.bytes\),'hex'\)/u);
  assert.match(query, /encode\(sha256\(t\.glb\),'hex'\),encode\(sha256\(t\.b3d\),'hex'\)/u);
  assert(query.includes(`WHERE id='${revisionId}'::uuid`));
  assert.match(query, /status IN \('queued','running'\) OR lease_token IS NOT NULL OR lease_until IS NOT NULL/u);
});

function scriptedCommands(t, replies, { dump = [], decoder = [], streamExit = 0, psqlExit = 0 } = {}) {
  const responses = [...replies];
  const input = [];
  const order = [];
  const spawn = t.mock.fn((program, args, options) => {
    assert.equal(program, 'docker');
    assert.deepEqual(args.slice(0, 3), ['exec', '-i', container]);
    const tool = args[3];
    order.push(tool);
    const child = new EventEmitter();
    let closed = false;
    const finish = code => {
      if (closed) return;
      closed = true;
      child.emit('close', code);
    };
    if (tool === 'psql') {
      child.stdout = new PassThrough();
      child.stdin = new Writable({ write(chunk, _encoding, callback) {
        input.push(Buffer.from(chunk));
        const command = chunk.toString('utf8');
        const found = command.match(/'(PERO_[A-Z_]+)=/u);
        if (found) {
          const [tag, payload] = responses.shift() ?? [];
          assert.equal(found[1], tag);
          child.stdout.write(`fixture notice\n${tag}=${JSON.stringify(payload)}\n`);
          order.push(tag);
        } else if (command.includes('COMMIT;')) order.push('COMMIT');
        callback();
      } });
      const closeConnection = () => { child.stdout.end(); finish(psqlExit); };
      child.stdin.once('finish', closeConnection);
      child.stdin.once('close', closeConnection);
      child.kill = () => { child.stdin.destroy(); return true; };
      return child;
    }
    assert(['pg_dump', 'pg_restore'].includes(tool));
    assert.equal(options.stdio[1], 'pipe');
    child.stdout = Readable.from(tool === 'pg_dump' ? dump : decoder);
    child.stdout.once('end', () => { order.push(`${tool}:end`); finish(streamExit); });
    child.stdout.once('close', () => finish(1));
    child.kill = () => { child.stdout.destroy(); finish(1); return true; };
    return child;
  });
  return { spawn, order, sql: () => Buffer.concat(input).toString('utf8') };
}

async function digestFixture(name, stream) {
  assert.equal(name, 'data.dump');
  const digest = createHash('sha256');
  let bytes = 0;
  for await (const chunk of stream) {
    digest.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: digest.digest('hex'), bytes };
}

test('снимает отпечаток и дамп из одного REPEATABLE READ snapshot и подтверждает его после потока', async t => {
  const artifact = { id: revisionId, sha256: artifactSha };
  const current = state(selectedTables, 1, artifact);
  const dump = [Buffer.from('binary'), Buffer.from([0, 255]), Buffer.alloc(260_000, 32)];
  const { spawn, order, sql } = scriptedCommands(t, [
    ['PERO_SNAPSHOT', snapshotId], relations(selectedTables),
    ['PERO_RECEIPT_COLUMNS', RECEIPT_PROJECTIONS[RECEIPT_WITH_DIAGNOSTICS]], ['PERO_MANIFEST', current],
  ], { dump });
  const result = await captureDatabase({ container, database, sink: digestFixture, artifact: [revisionId, artifactSha], spawn });
  const expected = Buffer.concat(dump);
  assert.deepEqual(result, { snapshot: current, receiptProjection: RECEIPT_WITH_DIAGNOSTICS,
    dump: { sha256: bytesHash(expected), bytes: expected.length } });
  assert.deepEqual(order, ['psql', 'PERO_SNAPSHOT', 'PERO_RELATIONS', 'PERO_RECEIPT_COLUMNS', 'PERO_MANIFEST',
    'pg_dump', 'pg_dump:end', 'COMMIT']);
  assert.match(sql(), /BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;/u);
  assert(sql().includes(revisionId));
  const [session, capture] = argumentsOf(spawn);
  assert.deepEqual(session[1], ['exec', '-i', container, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'pero', '-d', database]);
  assert.deepEqual(capture[1], ['exec', '-i', container, 'pg_dump', '-Fc', '--data-only', '--no-owner', '--no-privileges',
    `--snapshot=${snapshotId}`, ...selectedTables.map(table => `--table=public.${table}`), '-U', 'pero', '-d', database]);
});

test('незавершённый ход и чужой контрольный B3D останавливают захват до запуска pg_dump', async t => {
  for (const [label, current, pattern] of [
    ['активный ход', { ...state(PRIMARY), unfinished: 1 }, /running or queued/u],
    ['не тот B3D', state(PRIMARY, 1, { id: revisionId, sha256: 'd'.repeat(64) }), /artifact does not match/u],
  ]) {
    await t.test(label, async scenario => {
      const { spawn, order } = scriptedCommands(scenario, [['PERO_SNAPSHOT', snapshotId], relations(PRIMARY), ['PERO_MANIFEST', current]]);
      const sink = scenario.mock.fn(digestFixture);
      await assert.rejects(() => captureDatabase({ container, database, sink, artifact: [revisionId, artifactSha], spawn }), pattern);
      assert.equal(sink.mock.callCount(), 0);
      assert(!order.includes('COMMIT') && !order.includes('pg_dump'));
    });
  }
});

test('при ошибке pg_dump источник закрывается без COMMIT', async t => {
  const { spawn, order } = scriptedCommands(t, [
    ['PERO_SNAPSHOT', snapshotId], relations(PRIMARY), ['PERO_MANIFEST', state(PRIMARY)],
  ], { dump: [Buffer.from('partial-dump')], streamExit: 1 });
  await assert.rejects(() => captureDatabase({ container, database, sink: digestFixture, spawn }), /PostgreSQL dump failed/u);
  assert(!order.includes('COMMIT'));
});

async function restoreFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'pero-migration-db-'));
  const dumpPath = join(directory, 'data.dump');
  writeFileSync(dumpPath, 'fixture-dump');
  const dump = await open(dumpPath, 'r');
  t.after(async () => {
    if (dump.fd >= 0) await dump.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { dump, dumpPath, directory };
}

test('передаёт pg_restore проверенный дескриптор после подмены по пути и фиксирует отпечатки', async t => {
  const { dump, dumpPath, directory } = await restoreFixture(t);
  const fd = dump.fd;
  renameSync(dumpPath, join(directory, 'verified.dump'));
  writeFileSync(dumpPath, 'replaced-by-path');
  const snapshot = state(PRIMARY);
  const toKeep = 'COPY public.web_projects FROM stdin;\nстрока\n\\.\n';
  const probe = 'SELECT ' + "'SELECT pg_catalog.setval(';\n";
  const large = Buffer.alloc(160_000, 97);
  const chunks = [Buffer.from(`${toKeep}SEL`), Buffer.from('ECT pg_catalog.set'), Buffer.from('val(\'seq\', 1);'),
    Buffer.from(`\r\n${probe}`), large, Buffer.from('\nSELECT pg_catalog.setval('), Buffer.from("'seq', 2);\n  SELECT pg_catalog.setval('keep', 1);\n")];
  const { spawn, order, sql } = scriptedCommands(t, [relations(PRIMARY), ['PERO_MANIFEST', state(PRIMARY, 0)], ['PERO_MANIFEST', snapshot]], { decoder: chunks });
  let inheritedDump;
  const run = (program, args, options) => {
    if (args[3] === 'pg_restore') inheritedDump = readFileSync(options.stdio[0], 'utf8');
    return spawn(program, args, options);
  };
  // Передаём старый путь в фикстуре, чтобы воспроизвести его подмену на прежней реализации.
  const restored = await restoreDatabase({ container, database, dump, dumpPath, manifest: { snapshot }, tables: PRIMARY, spawn: run });
  assert.deepEqual(restored, { database, result: 'restored', snapshot });
  const decoder = argumentsOf(spawn)[1];
  assert.equal(decoder[2].stdio[0], fd);
  assert.equal(inheritedDump, 'fixture-dump');
  assert.equal(dump.fd, fd);
  assert((await dump.stat()).isFile());
  assert.deepEqual(decoder[1], ['exec', '-i', container, 'pg_restore', '--data-only', '--no-owner', '--no-privileges',
    '--schema=public', ...PRIMARY.map(table => `--table=${table}`), '-f', '-']);
  const original = sql();
  assert(original.includes(`${toKeep}${probe}${large.toString('ascii')}\n  SELECT pg_catalog.setval('keep', 1);\n`));
  assert(!original.includes("setval('seq'"));
  assert(original.indexOf('BEGIN;') < original.indexOf('IN EXCLUSIVE MODE;'));
  assert(original.lastIndexOf('PERO_MANIFEST=') < original.lastIndexOf('ALTER SEQUENCE'));
  assert(original.lastIndexOf('ALTER SEQUENCE') < original.lastIndexOf('COMMIT;'));
  assert.deepEqual(order, ['psql', 'PERO_RELATIONS', 'PERO_MANIFEST', 'pg_restore', 'pg_restore:end', 'PERO_MANIFEST', 'COMMIT']);
});

test('эквивалентная база подтверждается без чтения дампа и рестарта sequence', async t => {
  const { dump } = await restoreFixture(t);
  const fd = dump.fd;
  const snapshot = state(PRIMARY);
  const { spawn, order, sql } = scriptedCommands(t, [relations(PRIMARY), ['PERO_MANIFEST', snapshot]]);
  const restored = await restoreDatabase({ container, database, dump, manifest: { snapshot }, tables: PRIMARY, spawn });
  assert.deepEqual(restored, { database, result: 'already-equivalent', snapshot });
  assert.deepEqual(order, ['psql', 'PERO_RELATIONS', 'PERO_MANIFEST', 'COMMIT']);
  assert(!sql().includes('ALTER SEQUENCE'));
  assert.equal(dump.fd, fd);
});

test('закрытый дескриптор отклоняется до запуска psql', async t => {
  const { dump } = await restoreFixture(t);
  await dump.close();
  const spawn = t.mock.fn(() => assert.fail('Подключение к PostgreSQL с закрытым дескриптором'));
  await assert.rejects(() => restoreDatabase({ container, database, dump, manifest: { snapshot: state(PRIMARY) }, tables: PRIMARY, spawn }),
    /validated archive dump is not open/u);
  assert.equal(spawn.mock.callCount(), 0);
});

test('отличающиеся данные и отсутствующие таблицы отклоняются до декодирования архива', async t => {
  const expected = state(PRIMARY);
  const changed = structuredClone(expected);
  changed.tables.web_revisions.sha256 = 'another-fingerprint';
  for (const [label, tables, replies, pattern] of [
    ['нет нужной таблицы', selectedTables, [relations(PRIMARY)], /missing a migration/u],
    ['данные в дополнительной таблице', PRIMARY, [relations(selectedTables), ['PERO_MANIFEST', state(selectedTables)]], /outside the archive scope/u],
    ['другая редакция на цели', PRIMARY, [relations(PRIMARY), ['PERO_MANIFEST', changed]], /different data/u],
  ]) {
    await t.test(label, async scenario => {
      const { dump } = await restoreFixture(scenario);
      const { spawn, order } = scriptedCommands(scenario, replies);
      await assert.rejects(() => restoreDatabase({ container, database, dump, manifest: { snapshot: state(tables) }, tables, spawn }), pattern);
      assert(!order.includes('pg_restore') && !order.includes('COMMIT'));
    });
  }
});

test('ошибка декодера и расхождение контрольной сверки закрывают транзакцию без COMMIT', async t => {
  for (const [label, streamExit, pattern] of [
    ['декодер', 8, /archive decoder failed/u],
    ['отпечаток', 0, /Restored content differs/u],
  ]) {
    await t.test(label, async scenario => {
      const { dump } = await restoreFixture(scenario);
      const fd = dump.fd;
      const snapshot = state(PRIMARY);
      const replies = [relations(PRIMARY), ['PERO_MANIFEST', state(PRIMARY, 0)]];
      if (streamExit === 0) replies.push(['PERO_MANIFEST', state(PRIMARY, 2)]);
      const { spawn, order, sql } = scriptedCommands(scenario, replies, { decoder: [Buffer.from('COPY public.web_projects FROM stdin;\n\\.\n')], streamExit });
      await assert.rejects(() => restoreDatabase({ container, database, dump, manifest: { snapshot }, tables: PRIMARY, spawn }), pattern);
      assert(order.includes('pg_restore'));
      assert(!order.includes('COMMIT') && !sql().includes('ALTER SEQUENCE'));
      assert.equal(dump.fd, fd);
    });
  }
});
