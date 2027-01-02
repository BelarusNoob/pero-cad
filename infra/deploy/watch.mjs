import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import {
  atomicJson, check, DIGEST, fingerprint, hexHash, now, record, Registry, ReleaseError, syncDirectory, withLock,
} from './watch-contract.mjs';
import { Runtime } from './watch-runtime.mjs';

export const DEFERRED = 'Release deferred until a free admission window is available.';
const snapshotName = 'production-release-pins.json';
const snapshotDomain = 'pero-cad/production-retention/v1:';
const invalidMetadata = 'Release metadata or an output file is invalid.';

function readState(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { schema: 1 };
  }
}

function fileOrFormatError(error) {
  return error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError ||
    (error instanceof Error && typeof error.code === 'string');
}

export class Watcher {
  constructor(root, registry, runtime) {
    this.root = root;
    this.registry = registry;
    this.runtime = runtime;
    this.path = join(root, 'state', 'watch.json');
    this.state = readState(this.path);
    check(this.state?.schema === 1, 'Unknown release watcher state format.');
    for (const key of ['accepted', 'previous', 'latest']) {
      if (this.state[key]) record(this.state[key]);
    }
    this.retentionSnapshot = join(root, 'verification', snapshotName);
  }

  save() {
    atomicJson(this.path, this.state);
  }

  productionHistory() {
    const current = [this.state.accepted, this.state.previous].filter(Boolean).map(release => release.manifestDigest);
    if (!Object.hasOwn(this.state, 'acceptedHistory')) {
      this.state.acceptedHistory = [...new Set(current)];
      this.save();
    }
    const history = this.state.acceptedHistory;
    check(Array.isArray(history) && history.length <= 3 &&
      history.every(digest => typeof digest === 'string' && DIGEST.test(digest)) &&
      new Set(history).size === history.length && current.every(digest => history.includes(digest)),
    'Invalid production release history.');
    return history;
  }

  publishRetentionSnapshot() {
    const history = this.productionHistory();
    if (!history.length || !this.state.accepted ||
        !statSync(dirname(this.retentionSnapshot), { throwIfNoEntry: false })?.isDirectory()) return;
    const fingerprints = history.map(digest => hexHash(Buffer.from(snapshotDomain + digest, 'ascii')));
    atomicJson(this.retentionSnapshot, { version: 1, fingerprints }, 0o644);
  }

  failed(transaction, reason) {
    this.state.failed = {
      manifestDigest: transaction.release.manifestDigest,
      fingerprint: transaction.fingerprint,
      referenceManifestSha256: transaction.referenceManifestSha256 ?? null,
      mode: transaction.mode,
      reason,
      report: transaction.report ?? null,
      at: now(),
    };
    this.save();
  }

  async recover() {
    const transaction = this.state.transaction;
    if (!transaction) return;
    const target = record(transaction.release);
    const { phase } = transaction;
    check(['reserving', 'draining', 'installing', 'testing', 'opening'].includes(phase),
      'Unknown interrupted release phase.');
    if (phase !== 'reserving' && phase !== 'opening') {
      if (this.state.failed?.manifestDigest !== target.manifestDigest) {
        this.failed(transaction, 'Release was interrupted before acceptance.');
      }
      if (phase === 'installing' || phase === 'testing') {
        await this.runtime.gate(true);
        if (phase === 'testing' && !this.runtime.studio) await this.runtime.stopQa(transaction.report);
        await this.runtime.drain();
        const previous = this.state.accepted;
        if (previous) {
          await this.runtime.images(previous, false);
          await this.runtime.install(previous);
          if (this.runtime.studio) await this.runtime.verify(previous);
        } else {
          await this.runtime.stopFirstCandidate(target);
        }
      }
    }
    await this.runtime.gate(false);
    delete this.state.transaction;
    this.save();
  }

  async run(options = {}) {
    // У студии уже есть работающий выпуск. Его сначала явно привязывают к stable.
    check(!!this.runtime.studio === (this.state.accepted?.mode === 'studio'),
      'Use the matching watcher or adopt the running studio release first.');
    // Пока проверяется указатель, снимок принятого выпуска не используется для удаления образов.
    try {
      unlinkSync(this.retentionSnapshot);
      syncDirectory(dirname(this.retentionSnapshot));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    this.productionHistory();
    try {
      return await this.runRelease(options);
    } finally {
      if (!this.state.transaction) {
        try {
          this.publishRetentionSnapshot();
        } catch (error) {
          if (!(error instanceof Error && typeof error.code === 'string')) throw error;
          console.log('Production release retention snapshot is unavailable.');
        }
      }
    }
  }

  async runRelease({ forceRetry = false, full = false } = {}) {
    if (this.state.transaction) {
      await this.recover();
      return 'Recovered the prior release transaction.';
    }
    const candidate = await this.registry.stable(this.state.latest);
    if (!isDeepStrictEqual(candidate, this.state.latest)) {
      this.state.latest = candidate;
      this.save();
    }
    const studio = this.runtime.studio;
    const config = studio ? candidate.manifestDigest : fingerprint(this.root, candidate.opencodeInputs);
    const accepted = this.state.accepted;
    const manifest = join(this.root, 'state', 'reference-suite', 'manifest.json');
    const corpus = !studio && statSync(manifest, { throwIfNoEntry: false })?.isFile() ? hexHash(readFileSync(manifest)) : null;
    const credentialsChanged = !accepted || accepted.fingerprint !== config;
    const same = accepted?.manifestDigest === candidate.manifestDigest;
    // Старый выпуск впервые получает привязку корпуса при обычной выкладке.
    const priorCorpus = accepted?.referenceManifestSha256 ?? null;
    const corpusChanged = accepted && priorCorpus !== corpus && (priorCorpus !== null || !same);
    if (same && !credentialsChanged && !corpusChanged && !full && !forceRetry) {
      return 'The stable release is already accepted.';
    }
    const failed = this.state.failed;
    if (!forceRetry && failed?.manifestDigest === candidate.manifestDigest && failed.fingerprint === config) {
      return 'The candidate was rejected. Use --force-retry after resolving the cause.';
    }
    if (accepted && await this.runtime.activeTurns()) return DEFERRED;
    const mode = studio ? 'studio' : full || credentialsChanged || corpusChanged ? 'public' : 'mini';
    const output = join(this.root, 'state', 'acceptance', candidate.manifestDigest.slice(7, 19) + '-' + randomBytes(5).toString('hex'));
    const transaction = {
      release: candidate, fingerprint: config, mode, phase: 'draining',
      referenceManifestSha256: corpus, report: studio ? null : join(output, 'acceptance.json'), startedAt: now(),
    };
    try {
      if (studio) {
        await this.runtime.images(accepted, false);
        await this.runtime.verify(accepted);
      }
      await this.runtime.images(candidate);
      if (accepted) transaction.phase = 'reserving';
      this.state.transaction = transaction;
      this.save();
      if (accepted) {
        if (!await this.runtime.gateWhenIdle()) {
          delete this.state.transaction;
          this.save();
          return DEFERRED;
        }
        transaction.phase = 'draining';
        this.save();
      } else {
        await this.runtime.gate(true);
      }
      await this.runtime.drain();
      if (studio) await this.runtime.backup(accepted, candidate);
      transaction.phase = 'installing';
      this.save();
      await this.runtime.install(candidate);
      if (!studio) await this.runtime.preflight();
      transaction.phase = 'testing';
      this.save();
      if (studio) await this.runtime.verify(candidate);
      else {
        await this.runtime.accept(candidate, mode, output);
        check(fingerprint(this.root, candidate.opencodeInputs) === config,
          'Provider configuration changed during acceptance.');
      }
      if (corpus !== null) {
        check(hexHash(readFileSync(manifest)) === corpus, 'Reference corpus changed during acceptance.');
      }
    } catch (error) {
      if (!studio && !(error instanceof ReleaseError) && !fileOrFormatError(error)) throw error;
      const detail = error instanceof ReleaseError ? error.message : invalidMetadata;
      if (studio && this.state.transaction && transaction.phase === 'draining') {
        // Резерв мог исчерпать диск. До смены образов разрешаем запросы ещё до записи ошибки.
        await this.runtime.gate(false);
        delete this.state.transaction;
      }
      if (transaction.phase !== 'reserving') this.failed(transaction, detail);
      if (this.state.transaction) await this.recover();
      throw new ReleaseError(detail);
    }
    if (accepted && !same) this.state.previous = accepted;
    const digest = candidate.manifestDigest;
    this.state.acceptedHistory = [digest, ...this.state.acceptedHistory.filter(prior => prior !== digest)].slice(0, 3);
    this.state.accepted = {
      ...candidate, fingerprint: config, referenceManifestSha256: corpus, mode, at: now(), report: transaction.report,
    };
    delete this.state.failed;
    transaction.phase = 'opening';
    this.save();
    await this.recover();
    if (studio) return 'Accepted studio release ' + candidate.revision + '.';
    return 'Accepted ' + candidate.revision + ' using ' + mode + ' browser QA.';
  }
}

function statusView(state) {
  for (const key of ['accepted', 'previous', 'failed', 'transaction']) {
    if (state[key] && typeof state[key] === 'object' && !Array.isArray(state[key])) delete state[key].fingerprint;
  }
  return state;
}

const usage = 'Usage: watch.mjs [--root DIR] [--docker-auth FILE] [--drain-seconds N] [--force-retry] [--full] [--status]';

export async function main(args = process.argv.slice(2)) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      root: { type: 'string', default: '/opt/pero-cad' },
      'docker-auth': { type: 'string', default: '/root/.docker/config.json' },
      'drain-seconds': { type: 'string', default: '1800' },
      'force-retry': { type: 'boolean' },
      full: { type: 'boolean' },
      status: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    } }));
    if (!/^[+-]?\d+$/u.test(values['drain-seconds'])) throw new TypeError('Invalid drain time.');
  } catch {
    console.error(usage);
    return 2;
  }
  if (values.help) {
    console.log(usage);
    return 0;
  }
  try {
    const root = realpathSync(values.root);
    const drainSeconds = Number(values['drain-seconds']);
    check(Number.isSafeInteger(drainSeconds) && drainSeconds > 0, 'Drain time must be positive.');
    const state = join(root, 'state');
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const registry = new Registry(values['docker-auth']);
    const runtime = new Runtime(root, drainSeconds);
    if (values.status) {
      console.log(JSON.stringify(statusView(new Watcher(root, registry, runtime).state), null, 2));
      return 0;
    }
    await withLock(join(state, 'watch.lock'), async locked => {
      if (!locked) {
        console.log('Another release check is running.');
        return;
      }
      console.log(await new Watcher(root, registry, runtime).run({ forceRetry: values['force-retry'], full: values.full }));
    });
    return 0;
  } catch (error) {
    console.log(error instanceof ReleaseError ? error.message : 'The release configuration, registry response, or state is invalid.');
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  process.exitCode = await main();
}
