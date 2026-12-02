import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const envFile = new URL('../.env.local', import.meta.url);
const privateDirectory = new URL('../evidence/private/', import.meta.url);
const inviteFile = new URL('local-site-invite.txt', privateDirectory);
const token = (size) => randomBytes(size).toString('hex');
try {
  const existing=await readFile(envFile,'utf8');
  if(!/^PERO_OPENCODE_PASSWORD=.+$/m.test(existing)){
    await appendFile(envFile,'\nPERO_OPENCODE_PASSWORD='+token(30)+'\n');
  }
  console.log('Конфигурация локального сайта уже существует.');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  const invite = token(24);
  const settings = [
    'POSTGRES_HOST=127.0.0.1',
    'POSTGRES_PORT=55435',
    'POSTGRES_DB=pero_web_local',
    'POSTGRES_USER=pero',
    'POSTGRES_PASSWORD=' + token(24),
    'MASTER_KEY=' + token(32),
    'API_HOST=127.0.0.1',
    'API_PORT=8787',
    'PUBLIC_API_URL=http://127.0.0.1:8787',
    'WEB_DEMO_ENABLED=1',
    'BAZIS_WEB_SESSION_SECURE=0',
    'BAZIS_WEB_INVITES=engineer:' + invite,
    'BAZIS_WEB_SYSADMIN_HANDLES=engineer',
    'PERO_OPENCODE_PASSWORD=' + token(30),
    '# Add the OpenCode Go secret on the server to enable project generation.',
    'OPENCODE_GO_API_KEY=',
    '',
  ];
  await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
  await writeFile(envFile, settings.join('\n'), { flag: 'wx', mode: 0o600 });
  await writeFile(inviteFile, invite + '\n', { mode: 0o600, flag: 'wx' });
  console.log(
    'Конфигурация создана. Локальное приглашение:',
    fileURLToPath(inviteFile),
  );
}
