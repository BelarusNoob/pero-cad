import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const token = () => randomBytes(32).toString('hex');

async function statIfPresent(path) {
  try {
    return await stat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function readSettings(text) {
  const settings = new Map();
  for (const row of text.split(/\r?\n/u)) {
    const separator = row.indexOf('=');
    if (separator >= 0 && !row.startsWith('#')) settings.set(row.slice(0, separator), row.slice(separator + 1));
  }
  return settings;
}

async function updateSettings(path, text, changes) {
  const rows = text.split(/\r?\n/u);
  if (rows.at(-1) === '') rows.pop();
  const pending = new Map(Object.entries(changes));
  const updated = rows.map(row => {
    const separator = row.indexOf('=');
    if (separator < 0) return row;
    const name = row.slice(0, separator);
    if (!pending.has(name)) return row;
    const value = pending.get(name);
    pending.delete(name);
    return `${name}=${value}`;
  });
  for (const [name, value] of pending) updated.push(`${name}=${value}`);
  if (rows.length === updated.length && rows.every((row, i) => row === updated[i])) return;

  const temporary = join(dirname(path), `.${basename(path)}-${randomUUID()}`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(`${updated.join('\n')}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function migrateExisting(folder) {
  const sidecar = join(folder, 'opencode.env');
  const web = join(folder, 'web.env');
  const [sidecarText, webText] = await Promise.all([readFile(sidecar, 'utf8'), readFile(web, 'utf8')]);
  const settings = readSettings(sidecarText);
  const internal = settings.get('OPENCODE_PASSWORD') || settings.get('OPENCODE_SERVER_PASSWORD') || '';
  const sidecarPassword = Buffer.from(internal);
  const webPassword = Buffer.from(readSettings(webText).get('PERO_OPENCODE_PASSWORD') || '');
  if (!internal || sidecarPassword.length !== webPassword.length || !timingSafeEqual(sidecarPassword, webPassword)) {
    throw new Error('The configured sidecar and backend passwords differ.');
  }
  await updateSettings(sidecar, sidecarText, {
    OPENCODE_PASSWORD: internal,
    OPENCODE_SERVER_PASSWORD: internal,
    OPENCODE_SERVER_USERNAME: 'opencode',
  });
  await updateSettings(web, webText, { PERO_OPENCODE_PROTOCOL: '2', PERO_OPENCODE_USERNAME: 'opencode' });
  return 'Existing credentials retained; OpenCode V2 authentication configured.';
}

export async function bootstrapSecrets({ staging = false, root, host = hostname(), uid = process.geteuid?.() } = {}) {
  const expectedHost = staging ? 'pero-cad-staging' : 'pero-cad';
  if (uid !== 0 || host !== expectedHost) throw new Error(`Run inside ${expectedHost} as root.`);
  const base = root ?? join('/opt', expectedHost);
  const origin = staging ? 'https://cad-staging.peromebel.by' : 'https://cad.peromebel.by';
  const database = staging ? 'pero_cad_staging' : 'pero_cad';
  const folder = join(base, 'secrets');
  for (const directory of [base, folder, join(base, 'state'), join(base, 'reports')]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  }
  const textures = join(base, 'textures');
  await mkdir(textures, { recursive: true, mode: 0o700 });
  await chmod(textures, 0o755);

  const inviteNames = staging ? ['staging-tester'] : ['engineer', 'acceptance'];
  const names = ['db.env', 'web.env', 'opencode.env', ...inviteNames.map(name => `${name}.invite`)];
  const existing = await Promise.all(names.map(name => statIfPresent(join(folder, name))));
  if (existing.every(file => file?.isFile())) return migrateExisting(folder);
  if (existing.some(Boolean)) throw new Error('Partial secret initialization. Recover the existing files before continuing.');

  const db = token();
  const server = token();
  const invites = inviteNames.map(name => [name, token()]);
  const save = (name, rows) => writeFile(join(folder, name), `${rows.join('\n')}\n`, { flag: 'wx', mode: 0o600 });
  await save('db.env', [`POSTGRES_DB=${database}`, 'POSTGRES_USER=pero', `POSTGRES_PASSWORD=${db}`]);
  await save('opencode.env', [
    `OPENCODE_PASSWORD=${server}`,
    `OPENCODE_SERVER_PASSWORD=${server}`,
    'OPENCODE_SERVER_USERNAME=opencode',
  ]);
  await save('web.env', [
    'POSTGRES_HOST=postgres',
    'POSTGRES_PORT=5432',
    `POSTGRES_DB=${database}`,
    'POSTGRES_USER=pero',
    `POSTGRES_PASSWORD=${db}`,
    'API_HOST=0.0.0.0',
    'API_PORT=8787',
    `PUBLIC_API_URL=${origin}`,
    'BAZIS_WEB_SESSION_SECURE=1',
    'WEB_DEMO_ENABLED=0',
    `BAZIS_WEB_INVITES=${invites.map(([name, value]) => `${name}:${value}`).join(',')}`,
    `MASTER_KEY=${token()}`,
    'ADMIN_USERNAME=release-admin',
    `ADMIN_PASSWORD=${token()}`,
    'PERO_OPENCODE_URL=http://opencode:4096',
    'PERO_OPENCODE_PROTOCOL=2',
    'PERO_OPENCODE_USERNAME=opencode',
    `PERO_OPENCODE_PASSWORD=${server}`,
    'PERO_TEXTURE_DIR=/catalog/textures',
    'OPENCODE_GO_REASONING_EFFORT=max',
    'BAZIS_B3D_EXPORTER=/usr/local/bin/pero-b3d-export',
  ]);
  for (const [name, value] of invites) await save(`${name}.invite`, [value]);
  return `New private service credentials and ${invites.length} invitation(s) created.`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { staging: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
    if (values.help) console.log('Usage: bootstrap-secrets.mjs [--staging]');
    else {
      process.umask(0o077);
      console.log(await bootstrapSecrets({ staging: values.staging }));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
