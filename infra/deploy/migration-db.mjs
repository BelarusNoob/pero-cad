import { spawn as spawnProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fstatSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import {
  archiveTables, artifactCheck, CHECKPOINTS, DIMENSIONS, OPTIONAL, PRIMARY, RECEIPTS,
  RECEIPT_BEFORE_TELEMETRY, RECEIPT_PROJECTIONS, RECEIPT_WITH_DIAGNOSTICS,
} from './archive-v1.mjs';

const tableFields = {
  web_projects: 'to_jsonb(t)',
  web_turns: 'to_jsonb(t)',
  [RECEIPTS]: 'to_jsonb(t)',
  [DIMENSIONS[0]]: 'to_jsonb(t)',
  [DIMENSIONS[1]]: 'to_jsonb(t)',
  [CHECKPOINTS]: 'to_jsonb(t)',
  web_attachments: "jsonb_build_array(t.id,t.turn_id,t.position,t.name,t.mime_type,encode(sha256(t.bytes),'hex'))",
  web_revisions: `jsonb_build_array(t.id,t.project_id,t.turn_id,t.number,t.spec,t.scene,t.estimate,t.preview_version,t.created_at,
                      encode(sha256(t.glb),'hex'),encode(sha256(t.b3d),'hex'))`,
};
const sessionError = 'PostgreSQL session rejected the operation';
const sequenceReset = Buffer.from('SELECT pg_catalog.setval(');
const readOnlyTransaction = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;';
const snapshotQuery = `${readOnlyTransaction}
SELECT 'PERO_SNAPSHOT=' || to_jsonb(pg_export_snapshot())::text;
`;
const cadColumnsQuery = String.raw`SELECT 'PERO_CAD_COLUMNS=' || count(*)::text
FROM (VALUES ('public.cad_import_jobs','source_object_sha256'),
             ('public.cad_revisions','scene_object_sha256'),
             ('public.cad_revisions','glb_object_sha256')) AS expected(relation, column_name)
JOIN pg_catalog.pg_attribute a ON a.attrelid=to_regclass(expected.relation)
 AND a.attname=expected.column_name AND a.attnum>0 AND NOT a.attisdropped;`;
const cadObjectsQuery = String.raw`SELECT 'PERO_CAD_OBJECTS=' ||
  COALESCE(jsonb_agg(sha256 ORDER BY sha256 COLLATE "C"), '[]'::jsonb)::text
FROM (
  SELECT source_object_sha256 FROM public.cad_import_jobs
  UNION SELECT scene_object_sha256 FROM public.cad_revisions
  UNION SELECT glb_object_sha256 FROM public.cad_revisions
) AS refs(sha256) WHERE sha256 IS NOT NULL;`;

function quote(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

function postgresArgs({ container, database, user = 'pero' }, tool, ...options) {
  return ['exec', '-i', container, tool, ...options, '-U', user, '-d', database];
}

function startProcess(spawn, args, stdio, message) {
  let child;
  try {
    child = spawn('docker', args, { stdio });
  } catch {
    throw new Error(message);
  }
  const completed = new Promise(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
  });
  return { child, completed };
}

function write(stream, bytes) {
  return new Promise((resolve, reject) => {
    stream.write(bytes, error => {
      if (error) reject(new Error(sessionError));
      else resolve();
    });
  });
}

async function withSession({ container, database, user, spawn }, callback) {
  const args = postgresArgs({ container, database, user }, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1');
  const { child, completed } = startProcess(spawn, args, ['pipe', 'pipe', 'ignore'], sessionError);
  child.stdin.on('error', () => {});
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('error', () => lines.close());
  const iterator = lines[Symbol.asyncIterator]();
  const connection = {
    send: command => write(child.stdin, `${command}\n`),
    write: chunk => write(child.stdin, chunk),
    async tagged(tag) {
      const prefix = `${tag}=`;
      let next = await iterator.next();
      while (!next.done) {
        if (next.value.startsWith(prefix)) {
          try {
            return JSON.parse(next.value.slice(prefix.length));
          } catch {
            throw new Error('PostgreSQL returned an invalid tagged result');
          }
        }
        next = await iterator.next();
      }
      throw new Error('PostgreSQL did not provide the expected result');
    },
  };

  let result;
  let succeeded;
  try {
    result = await callback(connection);
  } finally {
    lines.close();
    child.stdout.resume();
    child.stdin.end();
    succeeded = await completed;
  }
  if (!succeeded) throw new Error(sessionError);
  return result;
}

async function readTag(connection, tag, query) {
  await connection.send(query);
  return connection.tagged(tag);
}

async function consumeOutput({ child, completed }, consume, message) {
  let result;
  try {
    result = await consume(child.stdout);
    if (!child.stdout.readableEnded) throw new Error(message);
  } catch (error) {
    child.stdout.destroy();
    child.kill('SIGKILL');
    await completed;
    throw error;
  }
  if (!await completed) throw new Error(message);
  return result;
}

function tableFingerprint(table, payload) {
  const dimensionReview = table === DIMENSIONS[0];
  const key = dimensionReview ? "t.id::text || ':' || t.version::text" : 't.id::text';
  const order = dimensionReview ? 't.id,t.version' : 't.id';
  return String.raw`(SELECT jsonb_build_object('count',count(*),'sha256',
              encode(sha256(convert_to(coalesce(string_agg(${key} || '|' ||
                encode(sha256(convert_to((${payload})::text,'UTF8')),'hex'),E'\n' ORDER BY ${order}),''),'UTF8')),'hex'))
              FROM public.${table} t)`;
}

function receiptColumnsSql(fields) {
  return `ARRAY[${fields.map(quote).join(',')}]::text[]`;
}

export async function receiptProjection(connection) {
  const found = await readTag(connection, 'PERO_RECEIPT_COLUMNS', `
SELECT 'PERO_RECEIPT_COLUMNS=' || to_jsonb(ARRAY(
  SELECT attname::text FROM pg_catalog.pg_attribute
  WHERE attrelid=to_regclass('public.${RECEIPTS}') AND attnum>0 AND NOT attisdropped
    AND attname::text=ANY(${receiptColumnsSql(RECEIPT_PROJECTIONS[RECEIPT_WITH_DIAGNOSTICS])})
))::text;`);
  for (const [projection, fields] of Object.entries(RECEIPT_PROJECTIONS)) {
    if (Array.isArray(found) && found.length === fields.length && fields.every(field => found.includes(field))) return projection;
  }
  throw new Error('The receipt table has an incomplete telemetry schema');
}

export async function matchingSnapshot(destination, actual, expected, projection, targetProjection) {
  const expectedReceipts = expected.tables[RECEIPTS];
  if (isDeepStrictEqual(actual, expected) && (projection == null || projection === targetProjection || expectedReceipts?.count === 0)) {
    return actual;
  }
  const actualReceipts = actual.tables[RECEIPTS];
  if (!expectedReceipts || !actualReceipts || actualReceipts.count !== expectedReceipts.count) return null;
  const projected = { ...actual, tables: { ...actual.tables, [RECEIPTS]: expectedReceipts } };
  if (!isDeepStrictEqual(projected, expected)) return null;

  const archiveColumns = RECEIPT_PROJECTIONS[projection ?? RECEIPT_BEFORE_TELEMETRY];
  const added = RECEIPT_PROJECTIONS[targetProjection].filter(field => !archiveColumns.includes(field));
  if (added.length === 0) return null;
  const fields = added.map(field => `t.${field} IS NOT NULL`).join(' OR ');
  const payload = `(${tableFields[RECEIPTS]}) - ${receiptColumnsSql(added)}`;
  const legacy = await readTag(destination, 'PERO_LEGACY_RECEIPTS', `
SELECT 'PERO_LEGACY_RECEIPTS=' || jsonb_build_object(
 'allTelemetryNull', NOT EXISTS (SELECT 1 FROM public.${RECEIPTS} t WHERE ${fields}),
 'fingerprint', ${tableFingerprint(RECEIPTS, payload)}
)::text;`);
  return legacy.allTelemetryNull === true && isDeepStrictEqual(legacy.fingerprint, expectedReceipts) ? projected : null;
}

export function manifestQuery(tables, artifactId = null) {
  const values = archiveTables(tables).flatMap(table => [quote(table), tableFingerprint(table, tableFields[table])]);
  const artifact = artifactId === null ? 'NULL::jsonb' : `(SELECT jsonb_build_object('id',id,'projectId',project_id,'number',number,'bytes',octet_length(b3d),
                                      'sha256',encode(sha256(b3d),'hex'))
                        FROM public.web_revisions WHERE id=${quote(artifactId)}::uuid)`;
  return `SET LOCAL TIME ZONE 'UTC';
SELECT 'PERO_MANIFEST=' || jsonb_build_object(
 'tables',jsonb_build_object(${values.join(',')}),
 'unfinished',(SELECT count(*) FROM public.web_turns WHERE status IN ('queued','running') OR lease_token IS NOT NULL OR lease_until IS NOT NULL),
 'artifact',${artifact}
)::text;
`;
}

async function presentTables(connection) {
  const selection = OPTIONAL.map(table => `${quote(table)},to_regclass('public.${table}') IS NOT NULL`).join(',');
  const optional = await readTag(connection, 'PERO_RELATIONS', `SELECT 'PERO_RELATIONS=' || jsonb_build_object(${selection})::text;`);
  if (!OPTIONAL.every(table => typeof optional?.[table] === 'boolean')) throw new Error('The archive has an unexpected table scope');
  return archiveTables([...PRIMARY, ...OPTIONAL.filter(table => optional[table])]);
}

export async function captureDatabase({ container, database, sink, artifact = null, spawn = spawnProcess }) {
  const control = artifact === null ? null : artifactCheck(...artifact);
  return withSession({ container, database, spawn }, async source => {
    const snapshotId = await readTag(source, 'PERO_SNAPSHOT', snapshotQuery);
    const tables = await presentTables(source);
    const projection = tables.includes(RECEIPTS) ? await receiptProjection(source) : null;
    const snapshot = await readTag(source, 'PERO_MANIFEST', manifestQuery(tables, control?.[0] ?? null));
    if (snapshot.unfinished !== 0) throw new Error('A turn is running or queued. Retry the snapshot after the turn completes.');
    if (control && snapshot.artifact?.sha256 !== control[1]) throw new Error('The control artifact does not match the snapshot');

    const args = postgresArgs({ container, database }, 'pg_dump', '-Fc', '--data-only', '--no-owner', '--no-privileges',
      `--snapshot=${snapshotId}`, ...tables.map(table => `--table=public.${table}`));
    const message = 'PostgreSQL dump failed';
    const process = startProcess(spawn, args, ['ignore', 'pipe', 'ignore'], message);
    const dump = await consumeOutput(process, output => sink('data.dump', output), message);
    await source.send('COMMIT;');
    return { snapshot, receiptProjection: projection, dump };
  });
}

function validateCadTarget(container, database, user) {
  const validName = value => typeof value === 'string' && value.length > 0 && !/[\u0000-\u001f]/u.test(value);
  if (!validName(container) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(container) ||
      !validName(database) || /[=:/\\]/u.test(database) || !validName(user)) {
    throw new Error('Invalid local PostgreSQL CAD target');
  }
}

function validateCadObjectRefs(refs) {
  if (!Array.isArray(refs)) throw new Error('Invalid CAD object inventory');
  let previous;
  for (const digest of refs) {
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}(?![\s\S])/u.test(digest) ||
        (previous !== undefined && previous >= digest)) throw new Error('Invalid CAD object inventory');
    previous = digest;
  }
  return refs;
}

async function cadObjectRefs(connection) {
  const count = await readTag(connection, 'PERO_CAD_COLUMNS', cadColumnsQuery);
  if (count === 0) return [];
  if (count !== 3) throw new Error('CAD object storage schema is incomplete');
  return validateCadObjectRefs(await readTag(connection, 'PERO_CAD_OBJECTS', cadObjectsQuery));
}

export async function captureCadDatabase({ container, database, user = 'pero', sink, spawn = spawnProcess }) {
  validateCadTarget(container, database, user);
  const target = { container, database, user };
  return withSession({ ...target, spawn }, async source => {
    const snapshot = await readTag(source, 'PERO_SNAPSHOT', snapshotQuery);
    if (typeof snapshot !== 'string' || !/^[0-9a-f]+-[0-9a-f]+-[0-9]+(?![\s\S])/iu.test(snapshot)) {
      throw new Error('Invalid exported PostgreSQL snapshot');
    }
    const objectRefs = await cadObjectRefs(source);
    const args = postgresArgs(target, 'pg_dump', '-Fc', '-w', '--no-owner', '--no-privileges', `--snapshot=${snapshot}`);
    const message = 'PostgreSQL CAD pg_dump failed';
    const process = startProcess(spawn, args, ['ignore', 'pipe', 'ignore'], message);
    const dump = await consumeOutput(process, output => sink('data.dump', output), message);
    await source.send('COMMIT;');
    return { dump, objectRefs };
  });
}

function assertCadDumpOpen(dump) {
  try {
    if (Number.isInteger(dump) && dump >= 0 && fstatSync(dump).isFile()) return;
  } catch { /* Дескриптор мог быть закрыт вызывающим кодом. */ }
  throw new Error('The validated CAD dump is not open as a regular file');
}

async function runCadUtility(spawn, args, message, stdin = 'ignore') {
  const { completed } = startProcess(spawn, args, [stdin, 'ignore', 'ignore'], message);
  if (!await completed) throw new Error(message);
}

export async function verifyCadDatabase({ container, database, user = 'pero', dump, objectRefs, spawn = spawnProcess }) {
  validateCadTarget(container, database, user);
  assertCadDumpOpen(dump);
  const expected = validateCadObjectRefs(objectRefs);
  const scratch = 'pero_cad_verify_' + randomUUID().replaceAll('-', '');
  if (scratch === database) throw new Error('Scratch database must differ from the source database');
  const maintenance = `--maintenance-db=${database === 'postgres' ? 'template1' : 'postgres'}`;
  const utility = (command, ...args) => ['exec', '-i', container, command, '-w', maintenance, '-U', user, ...args, '--', scratch];
  await runCadUtility(spawn, utility('createdb', '--template=template0'), 'Could not create CAD scratch database');

  let failed;
  try {
    const target = { container, database: scratch, user };
    const restore = postgresArgs(target, 'pg_restore', '-w', '--exit-on-error', '--single-transaction', '--no-owner', '--no-privileges');
    await runCadUtility(spawn, restore, 'PostgreSQL CAD pg_restore failed', dump);
    const actual = await withSession({ ...target, spawn }, async destination => {
      await destination.send(readOnlyTransaction);
      const restored = await cadObjectRefs(destination);
      await destination.send('COMMIT;');
      return restored;
    });
    if (!isDeepStrictEqual(actual, expected)) throw new Error('Restored CAD object inventory differs from the archive');
    return { objects: actual.length };
  } catch (error) {
    failed = error;
    throw error;
  } finally {
    try {
      await runCadUtility(spawn, utility('dropdb', '--if-exists'), `Could not remove CAD scratch database ${scratch}`);
    } catch (error) {
      if (failed) throw new AggregateError([failed, error], 'CAD verification and scratch database cleanup failed');
      throw error;
    }
  }
}

// В памяти остаётся только распознаваемый префикс, даже если строка COPY занимает много мегабайт.
async function* withoutSequenceResets(output) {
  let mode = 'prefix';
  let matched = 0;
  for await (const chunk of output) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    while (offset < bytes.length) {
      if (mode === 'prefix') {
        while (offset < bytes.length && bytes[offset] === sequenceReset[matched]) {
          offset++;
          matched++;
          if (matched === sequenceReset.length) {
            mode = 'skip';
            matched = 0;
            break;
          }
        }
        if (mode === 'skip') continue;
        if (offset === bytes.length) break;
        if (matched > 0) yield sequenceReset.subarray(0, matched);
        matched = 0;
        mode = 'copy';
      }
      const newline = bytes.indexOf(10, offset);
      const end = newline === -1 ? bytes.length : newline + 1;
      if (mode === 'copy') yield bytes.subarray(offset, end);
      if (newline !== -1) mode = 'prefix';
      offset = end;
    }
  }
  if (matched > 0) yield sequenceReset.subarray(0, matched);
}

function verifiedDumpFd(dump) {
  const fd = dump?.fd;
  if (!Number.isInteger(fd) || fd < 0) throw new Error('The validated archive dump is not open');
  return fd;
}

async function restoreDump(destination, { container, dump, tables, spawn }) {
  const args = ['exec', '-i', container, 'pg_restore', '--data-only', '--no-owner', '--no-privileges', '--schema=public',
    ...tables.map(table => `--table=${table}`), '-f', '-'];
  const message = 'The archive decoder failed';
  const process = startProcess(spawn, args, [verifiedDumpFd(dump), 'pipe', 'ignore'], message);
  await consumeOutput(process, async output => {
    for await (const chunk of withoutSequenceResets(output)) await destination.write(chunk);
  }, message);
}

export async function restoreDatabase({ container, database, dump, manifest, tables: requestedTables, spawn = spawnProcess }) {
  verifiedDumpFd(dump);
  const tables = archiveTables(requestedTables);
  const expected = manifest.snapshot;
  const projection = manifest.receiptProjection ?? null;
  if (expected.unfinished !== 0) throw new Error('Unfinished turns are outside the archive scope');
  const artifactId = expected.artifact?.id ?? null;
  return withSession({ container, database, spawn }, async destination => {
    await destination.send('BEGIN;');
    const targetTables = await presentTables(destination);
    if (!tables.every(table => targetTables.includes(table))) throw new Error('The target is missing a migration required by the archive');
    await destination.send(`LOCK TABLE ${targetTables.map(table => `public.${table}`).join(',')} IN EXCLUSIVE MODE;`);
    const targetProjection = tables.includes(RECEIPTS) ? await receiptProjection(destination) : null;
    if (projection && !RECEIPT_PROJECTIONS[projection].every(field => RECEIPT_PROJECTIONS[targetProjection].includes(field))) {
      throw new Error('The target is missing a receipt migration required by the archive');
    }
    const before = await readTag(destination, 'PERO_MANIFEST', manifestQuery(targetTables, artifactId));
    for (const table of targetTables.filter(table => !tables.includes(table))) {
      if (before.tables[table].count !== 0) throw new Error('The target contains data outside the archive scope');
      delete before.tables[table];
    }
    const equivalent = await matchingSnapshot(destination, before, expected, projection, targetProjection);
    if (equivalent !== null) {
      await destination.send('COMMIT;');
      return { database, result: 'already-equivalent', snapshot: equivalent };
    }
    if (Object.values(before.tables).some(item => item.count !== 0)) throw new Error('The target contains different data');

    await restoreDump(destination, { container, dump, tables, spawn });
    const measured = await readTag(destination, 'PERO_MANIFEST', manifestQuery(tables, artifactId));
    const restored = await matchingSnapshot(destination, measured, expected, projection, targetProjection);
    if (restored === null) throw new Error('Restored content differs from the archive');
    await destination.send(`DO $sequence$ BEGIN
  EXECUTE format('ALTER SEQUENCE %s RESTART WITH %s',
  pg_get_serial_sequence('public.web_turns','position')::regclass,
  (SELECT coalesce(max(position),0)+1 FROM public.web_turns));
END $sequence$;
COMMIT;`);
    return { database, result: 'restored', snapshot: restored };
  });
}
