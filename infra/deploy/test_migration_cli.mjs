import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { bootstrap, MIGRATIONS, onTarget, psql, targetDatabase } from './migration_schema.mjs';
import { BACKUP_ROOT, capture, exportRemote, main, TARGET_CATALOG, TARGET_CONTAINER, TARGET_DATABASE } from './migration_web.mjs';

const verifiedDatabase = 'pero_cad_verify_0123abcd4567';
const control = ['00000000-0000-4000-8000-0123456789ab', 'a'.repeat(64)];
const bytes = content => Readable.from([Buffer.from(content)]);
const stamp = content => ({ bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') });
const snapshot = { tables: { web_projects: { count: 1 } }, unfinished: 0, artifact: null };

async function digestStream(source, destination) {
  const chunks = [];
  for await (const chunk of source) {
    chunks.push(chunk);
    if (destination && !destination.write(chunk)) await once(destination, 'drain');
  }
  return stamp(Buffer.concat(chunks));
}

test('Ограничивает базу и цитирует единственную команду SSH для CT115', () => {
  assert.equal(targetDatabase(TARGET_DATABASE), 'pero_cad');
  assert.equal(targetDatabase(verifiedDatabase), verifiedDatabase);
  for (const name of ['postgres', `${verifiedDatabase}\n`, 'pero_cad_verify_0123ABCD4567', 'pero_cad;SELECT 1']) {
    assert.throws(() => targetDatabase(name), /outside the migration scope/u);
  }
  assert.deepEqual(onTarget('sh', '-c', "printf '%s' \"$1\"", 'guard', 'file with spaces'), [
    'ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', 'pve-nb',
    'pct exec 115 -- sh -c \'printf \'"\'"\'%s\'"\'"\' "$1"\' guard \'file with spaces\'',
  ]);
});

test('Передаёт SQL через stdin и отклоняет неверную базу до запуска SSH', () => {
  const launches = [];
  const run = (binary, args, options) => {
    launches.push({ binary, args, options });
    return { status: 0, stdout: ' [false,false]\n' };
  };
  assert.equal(psql(verifiedDatabase, 'SELECT 1;', { run }), '[false,false]');
  const [{ binary, args, options }] = launches;
  assert.equal(binary, 'ssh');
  assert.match(args.at(-1), /docker exec -i pero-cad-postgres-1 psql -XqAt -v ON_ERROR_STOP=1 -U pero -d pero_cad_verify_0123abcd4567/u);
  assert.equal(options.input.toString(), 'SELECT 1;');
  assert.equal(options.stdio[2], 'ignore');
  assert.throws(() => psql('other', 'SELECT 1;', { run }), /outside the migration scope/u);
  assert.equal(launches.length, 1);
});

function schemaHarness(state, applied) {
  const statements = [], opened = [];
  return {
    statements, opened,
    query(database, sql) {
      assert.equal(database, verifiedDatabase);
      statements.push(sql);
      if (statements.length === 1) return JSON.stringify(state);
      if (sql.includes('jsonb_agg')) return JSON.stringify(applied);
      return '';
    },
    readMigration(file) {
      opened.push(file);
      return '-- migration ' + file;
    },
  };
}

test('Создаёт пустую схему одной транзакцией с двенадцатью закреплёнными миграциями', () => {
  const fake = schemaHarness([false, false]);
  const result = bootstrap(verifiedDatabase, 'fixtures', fake);
  assert.equal(result, 'applied');
  assert.equal(MIGRATIONS.length, 12);
  assert.equal(MIGRATIONS[0], '001_init.sql');
  assert.equal(MIGRATIONS.at(-1), '012_web_receipt_diagnostics.sql');
  assert.deepEqual(fake.opened, MIGRATIONS.map(name => join('fixtures', name)));
  const sql = fake.statements.at(-1);
  assert.match(sql, /^BEGIN;\nSELECT pg_advisory_xact_lock\(115207001\);/u);
  assert.match(sql, /Database has relations/u);
  assert.match(sql, /CREATE TABLE public\.schema_migrations/u);
  assert.match(sql, /COMMIT;\n?$/u);
  for (const name of MIGRATIONS) assert.ok(sql.includes(`VALUES ('${name}');`));
  assert.doesNotMatch(sql, /013_cad_import/u);
});

test('Проверяет существующую историю перед обновлением и повторно под блокировкой', () => {
  const complete = schemaHarness([true, true], MIGRATIONS);
  assert.equal(bootstrap(verifiedDatabase, 'fixtures', complete), 'already-ready');
  assert.equal(complete.statements.length, 2);
  assert.equal(complete.opened.length, 0);
  const prefix = schemaHarness([true, true], MIGRATIONS.slice(0, 10));
  assert.equal(bootstrap(verifiedDatabase, 'fixtures', prefix), 'upgraded');
  assert.deepEqual(prefix.opened, MIGRATIONS.slice(10).map(name => join('fixtures', name)));
  const sql = prefix.statements.at(-1);
  assert.match(sql, /pg_advisory_xact_lock\(115207001\)/u);
  assert.match(sql, /IS DISTINCT FROM ARRAY\[.*010_web_dimension_reviews\.sql'\]::text\[\]/u);
  assert.match(sql, /Migration registry changed/u);
  assert.doesNotMatch(sql, /CREATE TABLE public\.schema_migrations/u);
  for (const history of [null, [], ['002_default_project_unique.sql'], [...MIGRATIONS, '013_cad_import.sql']]) {
    const invalid = schemaHarness([true, true], history);
    assert.throws(() => bootstrap(verifiedDatabase, 'fixtures', invalid), /different migration history/u);
    assert.equal(invalid.opened.length, 0);
    assert.equal(invalid.statements.length, 2);
  }
  const relations = schemaHarness([true, false]);
  assert.throws(() => bootstrap(verifiedDatabase, 'fixtures', relations), /relations without/u);
  assert.equal(relations.statements.length, 1);
});

function archiveFake() {
  return {
    utcstamp: () => '20261202T102030Z',
    artifactCheck(revisionId, sha256) {
      if (revisionId == null && sha256 == null) return null;
      if (revisionId?.toLowerCase() !== control[0] || sha256?.toLowerCase() !== control[1]) throw new Error('Invalid control artifact');
      return control;
    },
    digestStream,
  };
}

test('Записывает snapshot, дамп, текстуры и манифест v1 через три Readable', async () => {
  const files = new Map([['wood.png', Buffer.from('preview')]]);
  const archive = Object.assign(archiveFake(), {
    async textureFiles(path) { assert.equal(path, 'test-catalog'); return files; },
    textureArchive(value) { assert.equal(value, files); return bytes('tar payload'); },
    textureManifest(value) { assert.equal(value, files); return { 'wood.png': stamp(files.get('wood.png')).sha256 }; },
  });
  const outputs = new Map();
  const sink = async (name, source) => {
    assert.ok(source instanceof Readable);
    assert.equal(outputs.has(name), false);
    const chunks = [];
    for await (const part of source) chunks.push(part);
    const content = Buffer.concat(chunks);
    outputs.set(name, content);
    return stamp(content);
  };
  const database = { async captureDatabase(options) {
    assert.deepEqual(options, { container: 'source', database: 'source-db', sink, artifact: control });
    return { snapshot, receiptProjection: '012', dump: await sink('data.dump', bytes('dump payload')) };
  } };
  const result = await capture({ container: 'source', database: 'source-db', catalog: 'test-catalog', sink,
    artifact: control.map(value => value.toUpperCase()) }, { archive, databaseOps: database });
  assert.deepEqual([...outputs.keys()], ['data.dump', 'textures.tar', 'manifest.json']);
  assert.deepEqual(result, {
    format: 1, capturedUtc: '20261202T102030Z', snapshot, receiptProjection: '012',
    textures: { 'wood.png': stamp(files.get('wood.png')).sha256 },
    files: { 'data.dump': stamp(outputs.get('data.dump')), 'textures.tar': stamp(outputs.get('textures.tar')) },
  });
  assert.deepEqual(JSON.parse(outputs.get('manifest.json')), result);
});

test('Ошибка снимка останавливает публикацию манифеста', async () => {
  const promise = capture({ container: 'source', database: 'source-db', catalog: 'test-catalog', sink: () => assert.fail('sink') }, {
    archive: Object.assign(archiveFake(), { textureFiles: () => assert.fail('textures') }),
    databaseOps: { captureDatabase: async () => { throw new Error('Snapshot not ready'); } },
  });
  await assert.rejects(promise, /Snapshot not ready/u);
});

function fakeSsh({ mkdirStatus = 0, uploadStatus = 0 } = {}) {
  const calls = [];
  return {
    calls,
    run(binary, args, options) {
      calls.push({ binary, args, options });
      return { status: mkdirStatus };
    },
    start(binary, args, options) {
      const event = { binary, args, options, chunks: [] };
      calls.push(event);
      const child = new EventEmitter();
      child.stdin = new Writable({ write(chunk, _encoding, done) { event.chunks.push(chunk); done(); } });
      child.stdin.once('finish', () => queueMicrotask(() => child.emit('close', uploadStatus)));
      child.kill = () => queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
      return child;
    },
  };
}

test('Пишет SSH-архив в приватное место без перезаписи и считает байты потока', async () => {
  const ssh = fakeSsh();
  const result = await exportRemote('local catalog', control, {
    archive: archiveFake(), ...ssh, async captureArchive(opts) {
      assert.equal(opts.container, 'pero-cad-web-postgres-1');
      assert.equal(opts.database, 'pero_web_local');
      assert.equal(opts.catalog, 'local catalog');
      assert.deepEqual(opts.artifact, control);
      return { format: 1, files: { 'data.dump': await opts.sink('data.dump', bytes('private payload')) } };
    },
  });
  assert.match(result.archive, /^\/var\/backups\/pero-cad\/migration-20261202T102030Z-[a-f0-9]{8}$/u);
  assert.deepEqual(result.files['data.dump'], stamp(Buffer.from('private payload')));
  const [mkdir, upload] = ssh.calls;
  assert.equal(mkdir.binary, 'ssh');
  assert.match(mkdir.args.at(-1), /pct exec 115 -- sh -c .*umask 077/u);
  assert.match(mkdir.args.at(-1), /0:700.*mkdir -m 700/u);
  assert.equal(upload.binary, 'ssh');
  assert.match(upload.args.at(-1), /umask 077.*set -C/u);
  assert.ok(upload.args.at(-1).includes(result.archive));
  assert.ok(upload.args.at(-1).includes('data.dump'));
  assert.deepEqual(upload.options.stdio, ['pipe', 'ignore', 'ignore']);
  assert.equal(Buffer.concat(upload.chunks).toString(), 'private payload');
});

test('Останавливается при неудаче создания каталога или загрузки и запрещает произвольное имя', async () => {
  for (const [options, name, message, calls] of [
    [{ mkdirStatus: 1 }, 'data.dump', /private archive directory/u, 1],
    [{ uploadStatus: 3 }, 'data.dump', /private archive upload failed/u, 2],
    [{}, '../foreign', /archive file name/u, 1],
  ]) {
    const ssh = fakeSsh(options);
    await assert.rejects(exportRemote('local catalog', null, {
      archive: archiveFake(), ...ssh, async captureArchive({ sink }) { return sink(name, bytes('payload')); },
    }), message);
    assert.equal(ssh.calls.length, calls);
  }
});

test('Прерывает ожидающий дамп при раннем закрытии SSH', { timeout: 1000 }, async () => {
  const ssh = fakeSsh();
  const pendingDump = new Readable({ read() {} });
  let child;
  await assert.rejects(exportRemote('local catalog', null, {
    archive: archiveFake(), run: ssh.run,
    start(...args) {
      child = ssh.start(...args);
      queueMicrotask(() => child.emit('error', new Error('simulated SSH failure')));
      return child;
    },
    async captureArchive({ sink }) { return sink('data.dump', pendingDump); },
  }), /private archive upload failed/u);
  assert.ok(pendingDump.destroyed);
  assert.ok(child.stdin.destroyed);
});

test('CLI разбирает путь каталога и контрольный артефакт из флагов или окружения', async () => {
  const calls = [];
  const dependencies = {
    archive: archiveFake(),
    environment: { PERO_MIGRATION_ARTIFACT_REVISION_ID: control[0].toUpperCase(), PERO_MIGRATION_ARTIFACT_SHA256: control[1] },
    async exportArchive(...args) { calls.push(args.slice(0, 2)); return { archive: 'receipt' }; },
  };
  assert.deepEqual(await main(['export', '--catalog', 'folder with spaces'], dependencies), { archive: 'receipt' });
  await main(['export', '--artifact-revision-id', control[0], '--artifact-sha256', control[1]], { ...dependencies, environment: {} });
  assert.deepEqual(calls, [['folder with spaces', control], [join('runtime', 'textures'), control]]);
  await assert.rejects(main(['export', '--artifact-sha256', 'wrong'], { ...dependencies, environment: {} }), /control artifact/u);
  assert.equal(calls.length, 2);
});

function restoreFake(outcome = 'restored') {
  const calls = [];
  const root = join('proof', 'private'), archivePath = join(root, 'backup');
  const manifest = { format: 1, snapshot }, tables = ['web_projects'];
  const textures = new Map([['wood.png', Buffer.from('image')]]);
  const dump = { fd: 17, async close() { calls.push(['close', this.fd]); } };
  return {
    calls, archivePath, root,
    async resolvePath(path) {
      calls.push(['realpath', path]);
      if (path === root || path === archivePath) return path;
      return join('proof', 'outside', 'backup');
    },
    archive: {
      requirePrivate(path, options) { calls.push(['private', path, options]); },
      async loadArchive(path, options) {
        assert.deepEqual(options, { keepDump: true });
        assert.equal(path, archivePath);
        calls.push(['load', path]);
        return { manifest, tables, textures, dump };
      },
      async restoreTextures(path, target) {
        assert.equal(path, archivePath);
        calls.push(['textures', path, target]);
        return textures.size;
      },
    },
    databaseOps: {
      async restoreDatabase(options) {
        calls.push(['restore', options]);
        assert.deepEqual(options, { container: TARGET_CONTAINER, database: verifiedDatabase, dump, manifest, tables });
        return { database: verifiedDatabase, result: outcome, snapshot };
      },
    },
  };
}

test('Восстановление проверяет private root, распакованный архив и фиксированную базу', async () => {
  for (const status of ['restored', 'already-equivalent']) {
    const fake = restoreFake(status);
    const restored = await main(['restore', fake.archivePath, '--database', verifiedDatabase], fake);
    assert.deepEqual(restored, { database: verifiedDatabase, result: status, snapshot, ...(status === 'restored' ? { textures: 1 } : {}) });
    assert.ok(fake.calls.some(([op, path, options]) => op === 'private' && path === fake.root && options.directory === true));
    assert.ok(fake.calls.findIndex(([op]) => op === 'load') < fake.calls.findIndex(([op]) => op === 'restore'));
    assert.deepEqual(fake.calls.at(-1), ['close', 17]);
  }
});

test('Неверная база и архив вне непосредственного private root блокируют операции', async () => {
  const fake = restoreFake();
  await assert.rejects(main(['restore', fake.archivePath, '--database', 'another'], fake), /outside the migration scope/u);
  assert.deepEqual(fake.calls, []);
  await assert.rejects(main(['restore', 'external', '--database', verifiedDatabase], fake), /outside the private backup root/u);
  await assert.rejects(main(['textures', 'external'], fake), /outside the private backup root/u);
  await assert.rejects(main(['textures', fake.root], fake), /outside the private backup root/u);
  assert.equal(fake.calls.some(([op]) => ['load', 'restore', 'textures'].includes(op)), false);
});

test('Команда текстур использует закреплённый каталог, а некорректный вызов не открывает архив', async () => {
  const fake = restoreFake();
  assert.deepEqual(await main(['textures', fake.archivePath], fake), { textures: 1 });
  assert.deepEqual(fake.calls.at(-1), ['textures', fake.archivePath, TARGET_CATALOG]);
  const invalid = restoreFake();
  await assert.rejects(main(['textures', invalid.archivePath, '--database', verifiedDatabase], invalid));
  await assert.rejects(main(['restore'], invalid));
  await assert.rejects(main(['export', invalid.archivePath], invalid));
  assert.deepEqual(invalid.calls, []);
  assert.equal(BACKUP_ROOT, '/var/backups/pero-cad');
});

test('Закрывает дескриптор проверенного дампа даже при ошибке восстановления', async () => {
  const fake = restoreFake();
  const original = fake.databaseOps.restoreDatabase;
  fake.databaseOps.restoreDatabase = async options => {
    await original(options);
    throw new Error('test restore failure');
  };
  await assert.rejects(main(['restore', fake.archivePath, '--database', verifiedDatabase], fake), /test restore failure/u);
  assert.deepEqual(fake.calls.at(-1), ['close', 17]);
});
