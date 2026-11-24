/* Worker main: отдельный процесс оркестрации.
 * Планировщик — только живой OpenCode runtime (REQ-003): без настройки
 * честный отказ на старте, фиктивных ответов ИИ нет. */

import pg from 'pg';
import { config, loadEnv } from '../../api/src/config.js';
import { createWorkerLoop } from './loop.js';
import { createPlanner } from './planner-factory.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from '@bazis/storage';

const ROOT = join(fileURLToPath(import.meta.url), '../../../..');

async function main() {
  const cfg = config();
  const pool = new pg.Pool({ ...cfg.postgres, max: 10 });
  // Разрыв соединения (рестарт БД, truncate) не должен валить процесс:
  // pg Pool переподключится на следующем запросе.
  pool.on('error', (e) => console.error('worker pool:', e.message));
  await migrate(pool, join(ROOT, 'packages/storage/migrations'));

  const { planner, describe } = createPlanner(pool, loadEnv());
  const loop = createWorkerLoop({ pool, planner });
  loop.start();
  console.log(`BAZIS AI worker работает (тик 400 мс; планировщик: ${describe})`);
}

main().catch((e) => {
  console.error('worker не поднялся:', e);
  process.exit(1);
});
