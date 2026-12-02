import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const TARGET_DATABASE = 'pero_cad';
export const TARGET_CONTAINER = 'pero-cad-postgres-1';
export const MIGRATIONS = Object.freeze([
  '001_init.sql',
  '002_default_project_unique.sql',
  '003_jobs_expected_result.sql',
  '004_web_projects.sql',
  '005_shared_web_demo.sql',
  '006_web_viewer_cache.sql',
  '007_web_model_receipts.sql',
  '008_web_release_gate.sql',
  '009_web_receipt_telemetry.sql',
  '010_web_dimension_reviews.sql',
  '011_web_turn_checkpoints.sql',
  '012_web_receipt_diagnostics.sql',
]);

const ssh = ['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', 'pve-nb'];
const usage = 'Usage: node migration_schema.mjs [--database DATABASE] [--migrations DIRECTORY]';
const migrationsDirectory = fileURLToPath(new URL('../../packages/storage/migrations/', import.meta.url));
const prefix = 'BEGIN;\nSELECT pg_advisory_xact_lock(115207001);';
const relations = `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f','S')`;

export function shellQuote(value) {
  if (typeof value !== 'string' || value.includes('\0')) throw new TypeError('Invalid SSH command argument');
  return /^[\w@%+=:,./-]+(?![\s\S])/u.test(value) ? value : `'${value.replaceAll("'", "'\"'\"'")}'`;
}

export function onTarget(...args) {
  return [...ssh, `pct exec 115 -- ${args.map(shellQuote).join(' ')}`];
}

export function targetDatabase(database) {
  if (typeof database !== 'string' || database !== TARGET_DATABASE && !/^pero_cad_verify_[0-9a-f]{12}(?![\s\S])/u.test(database)) {
    throw new Error('Database is outside the migration scope');
  }
  return database;
}

export function sqlLiteral(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

export function psql(database, sql, { run = spawnSync } = {}) {
  const [binary, ...args] = onTarget('docker', 'exec', '-i', TARGET_CONTAINER, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
    '-U', 'pero', '-d', targetDatabase(database));
  const result = run(binary, args, { input: Buffer.from(sql), encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  if (result.error || result.status !== 0) throw new Error('CT115 schema operation failed');
  return result.stdout.trim();
}

export function bootstrap(database, migrations, { query = psql, readMigration = file => readFileSync(file, 'utf8') } = {}) {
  const destination = targetDatabase(database);
  const conditions = JSON.parse(query(destination, `SELECT jsonb_build_array(
  EXISTS (${relations}),
  to_regclass('public.schema_migrations') IS NOT NULL
);`));
  if (!Array.isArray(conditions) || conditions.length !== 2 || !conditions.every(value => typeof value === 'boolean')) {
    throw new Error('CT115 returned invalid schema state');
  }
  const [present, registry] = conditions;
  let appliedCount = 0;
  let guard;
  if (registry) {
    const applied = JSON.parse(query(destination, 'SELECT jsonb_agg(name ORDER BY name) FROM public.schema_migrations;'));
    if (!Array.isArray(applied) || applied.length === 0 || !applied.every((name, index) => name === MIGRATIONS[index])) {
      throw new Error('CT115 already has a different migration history');
    }
    appliedCount = applied.length;
    if (appliedCount === MIGRATIONS.length) return 'already-ready';
    guard = `DO $guard$ BEGIN
  IF (SELECT array_agg(name ORDER BY name) FROM public.schema_migrations)
     IS DISTINCT FROM ARRAY[${applied.map(sqlLiteral).join(',')}]::text[]
  THEN RAISE EXCEPTION 'Migration registry changed'; END IF;
END $guard$;`;
  } else {
    if (present) throw new Error('CT115 database has relations without the expected migration history');
    guard = `DO $guard$ BEGIN
  IF EXISTS (${relations}) THEN RAISE EXCEPTION 'Database has relations'; END IF;
END $guard$;
CREATE TABLE public.schema_migrations (
  name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());`;
  }
  const pending = MIGRATIONS.slice(appliedCount).map(name =>
    `${readMigration(join(migrations, name))}\nINSERT INTO public.schema_migrations(name) VALUES (${sqlLiteral(name)});`);
  query(destination, [prefix, guard, ...pending, 'COMMIT;', ''].join('\n'));
  return registry ? 'upgraded' : 'applied';
}

export function main(argv = process.argv.slice(2), options) {
  const { values } = parseArgs({ args: argv, options: {
    database: { type: 'string', default: TARGET_DATABASE },
    migrations: { type: 'string', default: migrationsDirectory },
    help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) return usage;
  return { database: values.database, schema: bootstrap(values.database, values.migrations, options), versions: MIGRATIONS.length };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const result = main();
    console.log(typeof result === 'string' ? result : JSON.stringify(result));
  } catch (error) {
    console.error('CT115 schema bootstrap failed. Confirm the database and migration state.');
    process.exitCode = error.code?.startsWith('ERR_PARSE_ARGS_') ? 2 : 1;
  }
}
