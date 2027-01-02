import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Watcher } from './watch.mjs';
import { Runtime } from './watch-runtime.mjs';
import { atomic, check, CONTAINER_ID, now, record, Registry, ReleaseError, REVISION, withLock } from './watch-contract.mjs';

const root = '/opt/pero-cad';
const studioUrl = 'https://cad.peromebel.by/api/web/studio/';

export class StudioRuntime extends Runtime {
  studio = true;

  verify(release) {
    record(release);
    const pins = 'CAD_WEB_IMAGE=' + release.web + '\nCAD_OPENCODE_IMAGE=' + release.opencode + '\n';
    check(readFileSync(this.file, 'utf8') === pins, 'Production pins do not match the release.');
    for (const service of ['web', 'studio-worker', 'opencode', 'studio-vm', 'postgres']) {
      const id = this.execute([...this.compose, 'ps', '-q', service], 'Find ' + service);
      check(CONTAINER_ID.test(id), 'Expected one running ' + service + ' container.');
      const format = '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}} {{.Config.Image}} {{.Image}}';
      const [status, image, installed] = this.execute(['docker', 'inspect', '--format', format, id],
        'Inspect ' + service).split(' ');
      check(status === 'healthy' || service === 'opencode' && status === 'running', service + ' is unavailable.');
      if (service === 'opencode') check(image === release.opencode, 'Unexpected OpenCode image.');
      if (service === 'web' || service === 'studio-worker') {
        const revision = this.execute(['docker', 'image', 'inspect', '--format',
          '{{index .Config.Labels "org.opencontainers.image.revision"}}', installed], 'Verify ' + service);
        check(image === release.web && revision === release.revision, 'Unexpected ' + service + ' revision.');
      }
    }
    this.execute([...this.compose, 'exec', '-T', 'web', 'node', '-e',
      "fetch('http://127.0.0.1:8787/healthz').then(async r=>{if(!r.ok||!(await r.json()).ok)process.exit(1)})"],
      'Studio health check', { timeout: 15 });
    const page = this.execute(['curl', '--fail', '--silent', '--max-time', '10', studioUrl], 'Open public studio');
    check(page.includes('name="pero-live" content="team"'), 'Public studio page is unavailable.');
  }

  backup(previous, next) {
    // Данные передаём напрямую через файловые дескрипторы, минуя буфер и журнал процесса.
    this.execute(['bash', join(this.scriptDirectory, 'backup-studio.sh'), previous.revision, next.revision],
      'Verify production backup', { timeout: 1800 });
  }
}

export async function adopt(watcher, sha) {
  check(REVISION.test(sha) && !watcher.state.transaction, 'Expected a full revision and no pending transaction.');
  const current = record(await watcher.registry.stable());
  check(current.revision === sha, 'Unexpected stable revision.');
  await watcher.runtime.images(current, false);
  await watcher.runtime.verify(current);
  const old = watcher.state;
  if (old.accepted?.mode === 'studio') {
    check(old.accepted.manifestDigest === current.manifestDigest, 'Studio is already managed. Use the timer.');
    return;
  }
  const archive = watcher.path + '.before-studio-' + randomBytes(6).toString('hex');
  atomic(archive, readFileSync(watcher.path));
  // Устаревший указатель прежнего сайта сохранён отдельно, откатываться на него нельзя.
  watcher.state = {
    schema: 1, latest: current, acceptedHistory: [current.manifestDigest],
    accepted: { ...current, fingerprint: current.manifestDigest, mode: 'studio', at: now(), report: null },
  };
  watcher.save();
  watcher.publishRetentionSnapshot();
  return archive;
}

async function main() {
  const { values } = parseArgs({ options: {
    adopt: { type: 'string' }, 'force-retry': { type: 'boolean' },
  } });
  check(process.cwd() === root && process.getuid() === 0, 'Run as root in /opt/pero-cad.');
  await withLock(join(root, 'state', 'watch.lock'), async locked => {
    check(locked, 'Another release check is running.');
    const watcher = new Watcher(root, new Registry('/root/.docker/config.json'), new StudioRuntime(root, 1800));
    if (values.adopt !== undefined) {
      check(!values['force-retry'], 'Use --adopt separately.');
      console.log(await adopt(watcher, values.adopt) ?? 'Already managed.');
    } else {
      console.log(await watcher.run({ forceRetry: values['force-retry'] }));
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  main().catch(error => {
    console.error(error instanceof ReleaseError ? error.message : 'Studio release check failed.');
    process.exitCode = 1;
  });
}
