import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { config, loadEnv, ROOT_DIR } from '../config.js';
import { migrateCadObjects } from './cad-object-migration.js';
import { CadObjects } from './cad-objects.js';
import { assertCadObjectRoot } from './config.js';

const usage = 'node --import tsx apps/api/src/web/cad-object-migration-cli.ts migrate [--limit N]';
const defaultBatchSize = 25;

async function run() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { limit: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  if (values.help) {
    console.log(usage);
    console.log('Лимит применяется отдельно к исходникам и редакциям. По умолчанию 25.');
    return;
  }
  if (positionals.length !== 1 || positionals[0] !== 'migrate') throw new Error(usage);
  const limit = values.limit === undefined ? defaultBatchSize : Number(values.limit);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Размер пакета должен быть положительным целым числом.');

  const env = loadEnv();
  const root = env.BAZIS_CAD_OBJECT_ROOT?.trim();
  if (!root) throw new Error('Укажите BAZIS_CAD_OBJECT_ROOT с путём к объектному тому CAD.');
  const staticRoot = resolve(ROOT_DIR, env.BAZIS_WEB_DIST || 'apps/web/dist');
  await assertCadObjectRoot(root, staticRoot);
  const objects = new CadObjects(root);
  await objects.prepare();
  await assertCadObjectRoot(root, staticRoot);

  const pool = new pg.Pool({ ...config().postgres, max: 1 });
  try {
    console.log(JSON.stringify(await migrateCadObjects(pool, objects, limit)));
  } finally {
    await pool.end();
  }
}

try {
  await run();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Не удалось выполнить перенос объектов CAD.');
  process.exitCode = 1;
}
