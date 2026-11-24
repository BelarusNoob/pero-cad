/* Разовый бутстрап живого стенда для ручного теста в БАЗИС:
 *  - чистая база (как тесты, но оставляем admin);
 *  - рабочее место + токен;
 *  - токен пишется в C:/ProgramData/BazisAI/server.json (вне репо);
 *  - печатает статус для контроля.
 */
import pg from 'pg';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate, IdentityRepo } from '@bazis/storage';

const ROOT = join(fileURLToPath(import.meta.url), '..');
const PG = { host: '127.0.0.1', port: 5435, database: 'bazis_ai', user: 'bazis', password: 'change-me-in-production' };
const CFG = 'C:/ProgramData/BazisAI/server.json';

async function main() {
  const pool = new pg.Pool(PG);
  await migrate(pool, join(ROOT, '..', 'packages/storage/migrations'));
  await pool.query(`TRUNCATE outbox_events, job_results, jobs, approvals, plans, turns, messages,
    project_revisions, projects, scene_snapshots, opencode_sessions, agent_sessions,
    workstation_tokens, workstations, workspaces CASCADE`);

  const identity = new IdentityRepo(pool);
  const ws = await identity.createWorkspace('native-' + Date.now());
  const st = await identity.createWorkstation(ws, 'Native test place');
  console.log('[1] workstation created, token issued once');

  mkdirSync('C:/ProgramData/BazisAI', { recursive: true });
  writeFileSync(CFG, JSON.stringify({
    url: 'http://127.0.0.1:8787',
    token: st.token,
    ui: true,
    trace: true,
    console: false,
  }, null, 2));
  console.log('[2] server.json written (token present:', Boolean(st.token) + ')');

  // Проверка токена: честный запрос к токен-таблице (sha256-дайджест).
  const { createHash } = await import('node:crypto');
  const digest = createHash('sha256').update(st.token, 'utf8').digest('hex');
  const chk = await pool.query(
    `SELECT w.name FROM workstation_tokens t JOIN workstations w ON w.id=t.workstation_id WHERE t.token_digest=$1`,
    [digest]);
  console.log('[3] token in DB maps to:', chk.rows.map((r: { name: string }) => r.name));
  await pool.end();
}

main().catch((e) => { console.error('[bootstrap] failed:', e); process.exit(1); });
