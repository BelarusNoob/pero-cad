import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, open, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import * as postgres from './migration-db.mjs';

const container = 'fixture-postgres';
const database = 'fixture_live';
const snapshot = '00000003-0000001B-1';
const refs = ['1'.repeat(64), 'b'.repeat(64)];
const dumpBytes = Buffer.from([0x50, 0x47, 0x44, 0x4d, 0x50, 0, 0xff]);

function fixture(t, { replies = [], fail = new Set() } = {}) {
  const rows = [...replies];
  const order = [];
  const sql = [];
  let restoredBytes;
  const spawn = t.mock.fn((program, args, options) => {
    assert.equal(program, 'docker');
    assert.deepEqual(args.slice(0, 3), ['exec', '-i', container]);
    const tool = args[3];
    order.push(tool);
    const child = new EventEmitter();
    const status = fail.has(tool) ? 1 : 0;
    if (tool === 'psql') {
      child.stdout = new PassThrough();
      child.stdin = new Writable({ write(chunk, _encoding, done) {
        const command = chunk.toString('utf8');
        sql.push(command);
        const found = command.match(/'(PERO_[A-Z_]+)=/u);
        if (found) {
          const [tag, value] = rows.shift() ?? [];
          assert.equal(found[1], tag);
          order.push(tag);
          child.stdout.write(`${tag}=${JSON.stringify(value)}\n`);
        }
        if (command.includes('COMMIT;')) order.push('COMMIT');
        done();
      } });
      child.stdin.once('finish', () => {
        order.push('psql:close');
        child.stdout.end();
        child.emit('close', status);
      });
    } else if (tool === 'pg_dump') {
      assert.equal(options.stdio[1], 'pipe');
      child.stdout = Readable.from([dumpBytes]);
      child.stdout.once('end', () => {
        order.push('pg_dump:end');
        child.emit('close', status);
      });
      child.kill = () => {
        child.stdout.destroy();
        queueMicrotask(() => child.emit('close', 1));
      };
    } else {
      assert(['createdb', 'pg_restore', 'dropdb'].includes(tool));
      if (tool === 'pg_restore') restoredBytes = readFileSync(options.stdio[0]);
      queueMicrotask(() => child.emit('close', status));
    }
    return child;
  });
  return { spawn, order, sql, restoredBytes: () => restoredBytes,
    args: () => spawn.mock.calls.map(call => call.arguments[1]) };
}

async function sink(name, stream) {
  assert.equal(name, 'data.dump');
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  return { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
}

async function openDump(t) {
  const directory = await mkdtemp(join(tmpdir(), 'pero-cad-backup-db-'));
  const path = join(directory, 'data.dump');
  await writeFile(path, dumpBytes);
  const file = await open(path, 'r');
  t.after(async () => {
    await file.close();
    for (const temporary of [path, join(directory, 'verified.dump')]) {
      await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    await rmdir(directory);
  });
  return { path, file, directory };
}

test('захватывает полный дамп и список объектов из одной транзакции снимка', async t => {
  const stub = fixture(t, { replies: [
    ['PERO_SNAPSHOT', snapshot], ['PERO_CAD_COLUMNS', 3], ['PERO_CAD_OBJECTS', refs],
  ] });
  const result = await postgres.captureCadDatabase({ container, database, user: 'backup_user', sink, spawn: stub.spawn });
  assert.deepEqual(result, {
    dump: { sha256: createHash('sha256').update(dumpBytes).digest('hex'), bytes: dumpBytes.length }, objectRefs: refs,
  });
  assert.deepEqual(stub.order, ['psql', 'PERO_SNAPSHOT', 'PERO_CAD_COLUMNS', 'PERO_CAD_OBJECTS',
    'pg_dump', 'pg_dump:end', 'COMMIT', 'psql:close']);
  assert.match(stub.sql[0], /BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;[\s\S]*pg_export_snapshot\(\)/u);
  assert(stub.sql[1].includes('pg_catalog.pg_attribute'));
  assert.match(stub.sql[2], /source_object_sha256[\s\S]*UNION[\s\S]*scene_object_sha256[\s\S]*UNION[\s\S]*glb_object_sha256/u);
  assert.match(stub.sql[2], /ORDER BY \w+ COLLATE "C"/u);
  assert(stub.args()[0].includes('backup_user'));
  const args = stub.args()[1];
  for (const option of ['-Fc', '--no-owner', '--no-privileges', '--snapshot=' + snapshot, 'backup_user', database]) {
    assert(args.includes(option));
  }
  assert(!args.some(option => /^(?:--data-only|--schema(?:=|$)|--table(?:=|$))/u.test(option)));
});

test('до миграции 029 возвращает пустой инвентарь, при неполной схеме прерывает снимок', async t => {
  const before = fixture(t, { replies: [['PERO_SNAPSHOT', snapshot], ['PERO_CAD_COLUMNS', 0]] });
  const result = await postgres.captureCadDatabase({ container, database, sink, spawn: before.spawn });
  assert.deepEqual(result.objectRefs, []);
  assert(before.args()[1].includes('pero'));
  assert(!before.order.includes('PERO_CAD_OBJECTS'));

  for (const columns of [1, 2]) {
    const partial = fixture(t, { replies: [['PERO_SNAPSHOT', snapshot], ['PERO_CAD_COLUMNS', columns]] });
    await assert.rejects(() => postgres.captureCadDatabase({ container, database, sink, spawn: partial.spawn }), /incomplete/u);
    assert(!partial.order.includes('pg_dump') && !partial.order.includes('COMMIT'));
  }
});

test('отбрасывает некорректный инвентарь и не подтверждает сбой pg_dump', async t => {
  for (const invalid of [[refs[0], refs[0]], [...refs].reverse(), [refs[1].toUpperCase()], [refs[0] + '\n']]) {
    const stub = fixture(t, { replies: [
      ['PERO_SNAPSHOT', snapshot], ['PERO_CAD_COLUMNS', 3], ['PERO_CAD_OBJECTS', invalid],
    ] });
    await assert.rejects(() => postgres.captureCadDatabase({ container, database, sink, spawn: stub.spawn }), /object inventory/u);
    assert(!stub.order.includes('pg_dump') && !stub.order.includes('COMMIT'));
  }
  const failed = fixture(t, { replies: [['PERO_SNAPSHOT', snapshot], ['PERO_CAD_COLUMNS', 0]], fail: new Set(['pg_dump']) });
  await assert.rejects(() => postgres.captureCadDatabase({ container, database, sink, spawn: failed.spawn }), /pg_dump/u);
  assert(!failed.order.includes('COMMIT'));
  assert.equal(failed.order.at(-1), 'psql:close');
});

test('восстанавливает из проверенного FD только в новой БД и удаляет её после сверки ссылок', async t => {
  const { directory, path, file } = await openDump(t);
  await rename(path, join(directory, 'verified.dump'));
  await writeFile(path, 'другой файл');
  const stub = fixture(t, { replies: [['PERO_CAD_COLUMNS', 3], ['PERO_CAD_OBJECTS', refs]] });
  assert.deepEqual(await postgres.verifyCadDatabase({ container, database, user: 'verify_user', dump: file.fd,
    objectRefs: refs, spawn: stub.spawn }), { objects: refs.length });
  assert.deepEqual(stub.restoredBytes(), dumpBytes);
  assert.deepEqual(stub.order, ['createdb', 'pg_restore', 'psql', 'PERO_CAD_COLUMNS', 'PERO_CAD_OBJECTS', 'COMMIT', 'psql:close', 'dropdb']);
  const [create, restore, read, drop] = stub.args();
  const scratch = create.at(-1);
  assert.match(scratch, /^pero_cad_verify_[0-9a-f]{32}$/u);
  assert.equal(restore[restore.indexOf('-d') + 1], scratch);
  assert.equal(read[read.indexOf('-d') + 1], scratch);
  assert.equal(drop.at(-1), scratch);
  assert(stub.args().every(args => args.includes('verify_user') && !args.includes(database)));
  assert(create.some(option => option.includes('template0')));
  assert(restore.includes('--single-transaction') && restore.includes('--exit-on-error'));
  assert(!restore.includes('--clean') && !restore.includes('--create') && !restore.includes('--data-only'));
  assert.equal(stub.spawn.mock.calls[1].arguments[2].stdio[0], file.fd);
  assert((await file.stat()).isFile());
});

test('удаляет проверочную БД после ошибки восстановления, схемы или несовпадения инвентаря', async t => {
  for (const [options, pattern] of [
    [{ fail: new Set(['pg_restore']) }, /pg_restore/u],
    [{ replies: [['PERO_CAD_COLUMNS', 1]] }, /incomplete/u],
    [{ replies: [['PERO_CAD_COLUMNS', 3], ['PERO_CAD_OBJECTS', [refs[0]]]] }, /inventory differs/u],
  ]) {
    const { file } = await openDump(t);
    const stub = fixture(t, options);
    await assert.rejects(() => postgres.verifyCadDatabase({ container, database, dump: file.fd,
      objectRefs: refs, spawn: stub.spawn }), pattern);
    assert.equal(stub.order.at(-1), 'dropdb');
    assert.equal(stub.args().at(-1).at(-1), stub.args()[0].at(-1));
  }
});

test('проверяет FD и манифест до создания БД, не удаляет её при отказе createdb', async t => {
  const { file } = await openDump(t);
  const stub = fixture(t, { fail: new Set(['createdb']) });
  const input = { container, database, dump: file.fd, objectRefs: refs, spawn: stub.spawn };
  await assert.rejects(() => postgres.verifyCadDatabase({ ...input, dump: -1 }), /dump.*not open/u);
  await assert.rejects(() => postgres.verifyCadDatabase({ ...input, objectRefs: [...refs].reverse() }), /object inventory/u);
  assert.equal(stub.spawn.mock.callCount(), 0);
  await assert.rejects(() => postgres.verifyCadDatabase(input), /scratch database/u);
  assert.deepEqual(stub.order, ['createdb']);
});

test('сообщает о сбое удаления проверочной базы вместе с ошибкой восстановления', async t => {
  const { file } = await openDump(t);
  const stub = fixture(t, { fail: new Set(['pg_restore', 'dropdb']) });
  await assert.rejects(() => postgres.verifyCadDatabase({ container, database, dump: file.fd,
    objectRefs: refs, spawn: stub.spawn }), failure => {
    assert(failure instanceof AggregateError);
    assert.match(failure.errors[0].message, /pg_restore/u);
    assert.match(failure.errors[1].message, /scratch database/u);
    return true;
  });
});
