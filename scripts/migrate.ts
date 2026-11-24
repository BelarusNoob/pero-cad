// db:migrate — применяет SQL-миграции к PostgreSQL.
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const env = () => {
  const f = join(ROOT, '.env');
  const out: Record<string, string> = {};
  if (existsSync(f)) {
    for (const line of readFileSync(f, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m && !process.env[m[1]]) out[m[1]] = m[2];
    }
  }
  return out;
};
const e = { ...env(), ...process.env } as Record<string, string>;
const pool = new pg.Pool({
  host: e.POSTGRES_HOST || '127.0.0.1',
  port: Number(e.POSTGRES_PORT || 5435),
  database: e.POSTGRES_DB || 'bazis_ai',
  user: e.POSTGRES_USER || 'bazis',
  password: e.POSTGRES_PASSWORD || 'change-me-in-production',
});
const { migrate } = await import(pathToFileURL(join(ROOT, 'packages/storage/src/migrate.ts')).href);
try {
  const applied = await migrate(pool, join(ROOT, 'packages/storage/migrations'));
  console.log(applied.length ? 'применены: ' + applied.join(', ') : 'миграций нет: схема актуальна');
  await pool.end();
} catch (err) {
  console.error('миграция не удалась:', (err as Error).message);
  process.exit(1);
}
