/* bootstrap-admin: создание workspace + первого рабочего места.
 * Токен печатается ОДИН раз. Использование:
 *   tsx scripts/bootstrap-admin.ts [имя-рабочего-места]
 */

import pg from 'pg';
import { config } from '../apps/api/src/config.js';
import { migrate, IdentityRepo } from '@bazis/storage';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '..');

async function main() {
  const cfg = config();
  const pool = new pg.Pool({ ...cfg.postgres, max: 5 });
  await migrate(pool, join(ROOT, '..', 'packages/storage/migrations'));

  const existing = await pool.query('SELECT id, name FROM workspaces ORDER BY created_at LIMIT 1');
  let workspaceId: string;
  if (existing.rowCount) {
    workspaceId = existing.rows[0].id;
    console.log('рабочее пространство уже есть:', existing.rows[0].name);
  } else {
    const identity = new IdentityRepo(pool);
    workspaceId = await identity.createWorkspace('Основное пространство');
    console.log('создано рабочее пространство:', workspaceId);
  }

  const name = process.argv[2] ?? 'Рабочее место 1';
  const identity = new IdentityRepo(pool);
  const st = await identity.createWorkstation(workspaceId, name);
  console.log('рабочее место:', st.workstationId);
  console.log('токен (показывается ОДИН раз):');
  console.log('  ' + st.token);
  console.log('впишите его в поле «Токен» формы агента или ' +
    'C:/ProgramData/BazisAI/server.json на машине с БАЗИС.');
  await pool.end();
}

main().catch((e) => { console.error('bootstrap не удался:', e.message); process.exit(1); });
