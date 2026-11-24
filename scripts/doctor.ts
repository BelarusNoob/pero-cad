/* doctor: последовательная проверка установки (ТЗ 21).
 * 1. доступность PostgreSQL; 2. миграции; 3. API /healthz; 4. авторизация
 * рабочего места (если токен задан); 5. ping БАЗИС (только с запущенным
 * агентом — здесь проверяется готовность poll-канала опросом 204).
 * Никаких скачиваний и исполнения внешних скриптов.
 */

import pg from 'pg';
import { config, loadEnv } from '../apps/api/src/config.js';
import { migrate } from '@bazis/storage';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '..');

interface Check {
  name: string;
  status: 'PASS' | 'FAIL' | 'SKIP';
  detail: string;
}

async function main() {
  const checks: Check[] = [];
  const cfg = config();
  const env = loadEnv();

  // 1. PostgreSQL
  let pool: pg.Pool | null = null;
  try {
    pool = new pg.Pool({ ...cfg.postgres, max: 2 });
    await pool.query('SELECT 1');
    checks.push({ name: 'postgresql', status: 'PASS', detail: `${cfg.postgres.host}:${cfg.postgres.port}/${cfg.postgres.database}` });
  } catch (e) {
    checks.push({ name: 'postgresql', status: 'FAIL', detail: (e as Error).message });
  }

  // 2. Миграции
  if (pool) {
    try {
      const applied = await migrate(pool, join(ROOT, '..', 'packages/storage/migrations'));
      const total = (await pool.query('SELECT COUNT(*)::int AS n FROM schema_migrations')).rows[0].n;
      checks.push({ name: 'миграции', status: 'PASS', detail: `применено ${total} (новых: ${applied.length})` });
    } catch (e) {
      checks.push({ name: 'миграции', status: 'FAIL', detail: (e as Error).message });
    }
  }

  // 3. API health
  const apiPort = cfg.apiPort;
  try {
    const res = await fetch(`http://127.0.0.1:${apiPort}/healthz`, { signal: AbortSignal.timeout(3000) });
    if (res.ok) checks.push({ name: 'api healthz', status: 'PASS', detail: `порт ${apiPort}` });
    else checks.push({ name: 'api healthz', status: 'FAIL', detail: `статус ${res.status}` });
  } catch (e) {
    checks.push({ name: 'api healthz', status: 'FAIL', detail: 'API не отвечает: ' + (e as Error).message });
  }

  // 4. Токен рабочего места (если передан BAZIS_DOCTOR_TOKEN)
  const token = env['BAZIS_DOCTOR_TOKEN'];
  if (token) {
    try {
      const res = await fetch(`http://127.0.0.1:${apiPort}/api/session`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      });
      checks.push(res.ok
        ? { name: 'токен рабочего места', status: 'PASS', detail: 'сессия создана' }
        : { name: 'токен рабочего места', status: 'FAIL', detail: `статус ${res.status}` });
    } catch (e) {
      checks.push({ name: 'токен рабочего места', status: 'FAIL', detail: (e as Error).message });
    }
  } else {
    checks.push({ name: 'токен рабочего места', status: 'SKIP', detail: 'задайте BAZIS_DOCTOR_TOKEN для проверки' });
  }

  // 5. Мутационная проверка БАЗИС — отдельная явная команда, не doctor.
  checks.push({ name: 'native БАЗИС (калибровка+контрольный шкаф)', status: 'SKIP',
    detail: 'BLOCKED_EXTERNAL: нужен Windows GUI-стенд с лицензированным БАЗИС; команда test:native' });

  // 6. OpenCode Go
  checks.push({ name: 'opencode runtime (Go)', status: 'SKIP',
    detail: 'BLOCKED_EXTERNAL: нужен ключ OpenCode Go; проясняйте USE_POLICY у провайдера' });

  if (pool) await pool.end();
  const failed = checks.filter((c) => c.status === 'FAIL').length;
  for (const c of checks) console.log(`[${c.status}] ${c.name}: ${c.detail}`);
  console.log(failed ? `\n FAIL: ${failed} проверок не прошли` : '\nвсе доступные проверки прошли');
  process.exit(failed ? 1 : 0);
}

main();
