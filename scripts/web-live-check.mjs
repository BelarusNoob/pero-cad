import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const help = 'Usage: node scripts/web-live-check.mjs --base-url URL --mode ci|mini|public\n' +
  'Optional: --output DIR --digest sha256:HEX --leaves 2|3 --idle-seconds N --reference-count N\n' +
  'Provide the invitation through PERO_ACCEPTANCE_INVITE_FILE or PERO_ACCEPTANCE_INVITE.\n' +
  'Use PERO_ACCEPTANCE_CHROME to point at an installed Chrome executable.';
const modes = new Set(['ci', 'mini', 'public']);
let invite = '';
let probe = '';
let record;
let report;

function baseUrl(raw, mode) {
  if (!raw) throw new Error('A base URL is required.');
  const url = new URL(raw);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  const testHost = loopback || url.hostname === 'web';
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error('Use the site origin without credentials, paths or parameters.');
  if (mode === 'ci' ? !testHost || !['http:', 'https:'].includes(url.protocol)
    : url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))
    throw new Error('Use HTTPS for a remote site or a local QA address.');
  return url;
}
function safeFailure(error) {
  const first = (error instanceof Error ? error.message : 'Acceptance failed.').split(/\r?\n/u, 1)[0];
  return [invite, probe].filter(Boolean).reduce((message, value) => message.replaceAll(value, '[redacted]'), first)
    .replace(/(?:authorization|cookie|token|invite|x-pero-release-probe)\s*[:=]\s*[^,\s;]+/giu, '[redacted]').slice(0, 360);
}

try {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' },
    'base-url': { type: 'string' }, mode: { type: 'string', default: 'mini' },
    output: { type: 'string' }, digest: { type: 'string' }, leaves: { type: 'string', default: '2' },
    'idle-seconds': { type: 'string', default: '300' },
    'reference-count': { type: 'string' },
    'reference-dir': {type:'string'},
  } });
  if (values.help) {
    console.log(help);
  } else {
    const mode = values.mode;
    if (!modes.has(mode)) throw new Error('Choose ci, mini or public mode.');
    const base = baseUrl(values['base-url'] ?? process.env.PERO_ACCEPTANCE_BASE_URL, mode);
    const digest = values.digest ?? process.env.PERO_ACCEPTANCE_RELEASE_DIGEST;
    if (digest && !/^sha256:[a-f0-9]{64}$/u.test(digest)) throw new Error('The digest must be a SHA-256 image digest.');
    const miniLeaves = Number(values.leaves), idleSeconds = Number(values['idle-seconds']);
    const referenceCount = values['reference-count'] === undefined ? undefined : Number(values['reference-count']);
    if (referenceCount !== undefined && (!Number.isSafeInteger(referenceCount) || referenceCount < 3))
      throw new Error('The fixture needs at least a drawing, a finish and a specification sheet.');
    if (![2, 3].includes(miniLeaves)) throw new Error('--leaves must be 2 or 3.');
    if (!Number.isSafeInteger(idleSeconds) || idleSeconds < 10 || idleSeconds > 7200)
      throw new Error('Set an inactivity interval of 10 to 7200 seconds.');
    const output = resolve(values.output ?? join('evidence', 'private', 'web-acceptance', new Date().toISOString().slice(0, 10) + '-' + randomUUID().slice(0, 8)));
    const filename = join(output, 'acceptance.json');
    await mkdir(output, { recursive: true });
    report = { schema: 1, mode, origin: base.origin, releaseDigest: digest, startedAt: new Date().toISOString(), status: 'running', cases: [] };
    await writeFile(filename, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    record = async () => {
      const temp = join(output, '.acceptance-' + randomUUID() + '.tmp');
      await writeFile(temp, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
      await rename(temp, filename);
    };
    const secretFile = process.env.PERO_ACCEPTANCE_INVITE_FILE;
    try { invite = (secretFile ? await readFile(secretFile, 'utf8') : process.env.PERO_ACCEPTANCE_INVITE ?? '').trim(); }
    catch { throw new Error('Cannot read the configured invitation file.'); }
    if (!invite || invite.length > 256) throw new Error('A valid invitation is required.');
    if (process.env.PERO_ACCEPTANCE_PROBE_FILE) {
      if (base.origin !== 'https://cad.peromebel.by' || mode === 'ci')
        throw new Error('The release probe can only be sent to the production CAD origin.');
      try { probe = (await readFile(process.env.PERO_ACCEPTANCE_PROBE_FILE, 'utf8')).trim(); }
      catch { throw new Error('Cannot read the configured release probe.'); }
      if (!/^[\x21-\x7e]{1,512}$/u.test(probe)) throw new Error('Invalid release probe format.');
    }
    const browser = await import('./acceptance/browser/driver.mjs');
    await browser.runBrowserAcceptance({ mode, base, output, idleMs: idleSeconds * 1000, miniLeaves, referenceCount,
      referenceDir:values['reference-dir'] && resolve(values['reference-dir']),
      chrome: process.env.PERO_ACCEPTANCE_CHROME, probe, record }, invite, report);
    report.status = 'passed';
    report.finishedAt = new Date().toISOString();
    await record();
    console.log('Acceptance passed. ' + report.cases.length + ' isolated projects checked.');
  }
} catch (error) {
  const failure = safeFailure(error);
  if (report && record) {
    report.status = 'failed';
    const running = report.cases.find(item => item.status === 'running');
    if (running) running.status = 'failed';
    report.failure = failure;
    report.finishedAt = new Date().toISOString();
    await record().catch(() => {});
  }
  console.error(failure);
  process.exitCode = 1;
}
