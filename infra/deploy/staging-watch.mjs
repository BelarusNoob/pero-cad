import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { atomicJson, check, now, record, Registry, ReleaseError, syncDirectory, withLock } from './watch-contract.mjs';
import { Runtime } from './watch-runtime.mjs';

const rootPath = '/opt/pero-cad-staging';
const dockerAuth = '/root/.docker/config.json';
const phases = new Set(['reserving', 'switching', 'opening']);
const backupError = 'Could not back up staging PostgreSQL.';

export class StagingRuntime extends Runtime {
  constructor(root, options = {}) {
    super(root, 90, { ...options, staging: true });
  }

  startDatabase() {
    this.execute([...this.database, 'up', '-d', '--wait', '--wait-timeout', '60', 'postgres'],
      'Start staging PostgreSQL', { timeout: 300 });
  }

  openGate() {
    if (this.pg("SELECT to_regclass('public.web_release_gate') IS NOT NULL;\n") === 't') this.gate(false);
  }

  backup() {
    const state = join(this.root, 'state');
    const target = join(state, 'pre-deploy.dump');
    const draft = join(state, `.pre-deploy-${randomUUID()}.dump`);
    let fd;
    try {
      fd = openSync(draft, 'wx', 0o600);
    } catch {
      throw new ReleaseError(backupError);
    }
    try {
      try {
        const [program, ...args] = [...this.database, 'exec', '-T', 'postgres', 'sh', '-ec',
          'exec pg_dump -w -Fc --no-owner -U "$POSTGRES_USER" -d "$POSTGRES_DB"'];
        const result = this.run(program, args, {
          cwd: this.root,
          env: this.env,
          stdio: ['ignore', fd, 'ignore'],
          timeout: 180_000,
          killSignal: 'SIGKILL',
        });
        check(!result.error && result.status === 0, backupError);
        fsyncSync(fd);
        check(fstatSync(fd).size > 0, 'The staging PostgreSQL dump is empty.');
      } finally {
        closeSync(fd);
      }
      renameSync(draft, target);
      syncDirectory(state);
    } catch (error) {
      if (error instanceof ReleaseError) throw error;
      throw new ReleaseError(backupError);
    } finally {
      rmSync(draft, { force: true });
    }
  }

  runningPair(release) {
    const running = super.runningPair(release);
    for (const [name, container] of Object.entries(running)) {
      const status = this.execute(['docker', 'inspect', '--format', '{{.State.Health.Status}}', container],
        `Check staging ${name} health`);
      check(status === 'healthy', `Staging ${name} is not healthy.`);
    }
    return running;
  }

  stopSite() {
    if (statSync(this.file, { throwIfNoEntry: false })?.isFile()) {
      this.execute([...this.compose, 'stop', 'web', 'opencode'], 'Stop staging web and OpenCode');
    }
  }
}

export class StagingWatcher {
  constructor(root, registry, runtime) {
    this.registry = registry;
    this.runtime = runtime;
    this.path = join(root, 'state', 'watch.json');
    this.state = existsSync(this.path) ? JSON.parse(readFileSync(this.path, 'utf8')) : { schema: 1 };
    check(this.state?.schema === 1, 'Unknown staging watcher state format.');
    for (const key of ['current', 'previous']) {
      if (this.state[key]) record(this.state[key], { staging: true });
    }
    if (this.state.pending) {
      check(phases.has(this.state.pending.phase), 'Unknown interrupted staging phase.');
      record(this.state.pending.release, { staging: true });
    }
  }

  save() {
    atomicJson(this.path, this.state);
  }

  finish(candidate, status, error) {
    delete this.state.pending;
    this.state.last = { revision: candidate.revision, manifestDigest: candidate.manifestDigest, status, at: now() };
    if (error) this.state.last.error = error instanceof Error ? error.message : String(error);
    this.save();
    return `${status} ${candidate.revision}`;
  }

  recover(error) {
    const { release: candidate, phase } = this.state.pending;
    if (phase === 'opening') {
      this.runtime.openGate();
      return this.finish(candidate, 'deployed');
    }
    if (phase === 'reserving') {
      this.runtime.openGate();
      return this.finish(candidate, 'retry', error);
    }

    const { current } = this.state;
    if (current) {
      try {
        this.runtime.images(current, false);
        this.runtime.install(current);
        this.runtime.openGate();
        return this.finish(candidate, 'rolled_back', error);
      } catch (rollbackError) {
        if (!(rollbackError instanceof ReleaseError)) throw rollbackError;
      }
    }
    this.runtime.stopSite();
    this.runtime.openGate();
    return this.finish(candidate, 'stopped', error);
  }

  async run({ forceRetry = false } = {}) {
    if (this.state.pending) {
      this.runtime.startDatabase();
      return this.recover('Interrupted staging deployment.');
    }

    const candidate = await this.registry.atPointer();
    const { current, last } = this.state;
    const digest = candidate.manifestDigest;
    if (!forceRetry) {
      if (current?.manifestDigest === digest) {
        try {
          this.runtime.runningPair(current);
        } catch (error) {
          if (!(error instanceof ReleaseError)) throw error;
          return this.restart(current);
        }
        return `Current ${current.revision}`;
      }
      if (last?.manifestDigest === digest && (last.status === 'rolled_back' || last.status === 'stopped')) {
        return `Rejected ${candidate.revision}. Use --force-retry after resolving the failure.`;
      }
    }

    try {
      this.runtime.images(candidate);
      this.runtime.startDatabase();
    } catch (error) {
      if (error instanceof ReleaseError) this.finish(candidate, 'retry', error);
      throw error;
    }
    this.state.pending = { release: candidate, phase: 'reserving' };
    this.save();
    try {
      if (current && !this.runtime.gateWhenIdle()) return this.finish(candidate, 'deferred');
      this.runtime.backup();
      this.state.pending.phase = 'switching';
      this.save();
      this.runtime.install(candidate);
    } catch (error) {
      if (error instanceof ReleaseError) this.recover(error);
      throw error;
    }

    if (current && current.manifestDigest !== digest) this.state.previous = current;
    this.state.current = candidate;
    this.state.pending.phase = 'opening';
    this.save();
    return this.recover();
  }

  restart(current) {
    try {
      this.runtime.images(current, false);
      this.runtime.startDatabase();
      this.runtime.install(current);
      this.runtime.openGate();
    } catch (error) {
      if (error instanceof ReleaseError) this.finish(current, 'retry', error);
      throw error;
    }
    return this.finish(current, 'restarted');
  }

  status() {
    const result = { ...this.state, running: null };
    const { current } = result;
    if (current) {
      try {
        result.running = {
          revision: current.revision,
          web: current.web,
          opencode: current.opencode,
          containers: this.runtime.runningPair(current),
        };
      } catch (error) {
        if (!(error instanceof ReleaseError)) throw error;
      }
    }
    return result;
  }
}

const usage = 'Usage: staging-watch.mjs [--status|--force-retry]';

export async function main(args = process.argv.slice(2)) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      status: { type: 'boolean' },
      'force-retry': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    } }));
    if (values.status && values['force-retry']) throw new TypeError('Conflicting staging watcher options.');
  } catch {
    console.error(usage);
    return 2;
  }
  if (values.help) {
    console.log(usage);
    return 0;
  }
  try {
    check(process.geteuid?.() === 0 && hostname() === 'pero-cad-staging', 'Run inside CT116 as root.');
    const registry = new Registry(dockerAuth, { staging: true });
    const runtime = new StagingRuntime(rootPath);
    if (values.status) {
      console.log(JSON.stringify(new StagingWatcher(rootPath, registry, runtime).status(), null, 2));
    } else {
      await withLock(join(rootPath, 'state', 'watch.lock'), async locked => {
        if (locked) console.log(await new StagingWatcher(rootPath, registry, runtime).run({ forceRetry: values['force-retry'] }));
      });
    }
    return 0;
  } catch (error) {
    console.log(error instanceof ReleaseError ? error.message : 'The staging configuration, registry response, or watcher state is invalid.');
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  process.exitCode = await main();
}
