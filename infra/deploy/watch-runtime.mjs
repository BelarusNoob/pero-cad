import { AssertionError } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseAcceptanceEvidence, referenceInventory, verifyAcceptance, verifyReferenceSuite } from './watch-acceptance.mjs';
import { atomic, atomicJson, check, CONTAINER_ID, PLATFORM, record, ReleaseError, SOURCE } from './watch-contract.mjs';

const activeTurns = "FROM web_turns WHERE status IN ('queued', 'running')";
const activeImports = "FROM cad_import_jobs WHERE status IN ('queued', 'running')";
const importTableExists = String.raw`SELECT to_regclass('public.cad_import_jobs') IS NOT NULL AS import_table_exists
\gset`;
// В старой базе нет очереди студии. Каждый маркер хранится до окончания работы и сверки расходов.
const countStudio = String.raw`SELECT to_regclass('public.studio_dispatch') IS NOT NULL AS studio_table_exists
\gset
\if :studio_table_exists
SELECT count(*) AS studio_jobs FROM public.studio_dispatch WHERE workspace_id='pero-staging'
\gset
\else
\set studio_jobs 0
\endif
`;
function countActive(staging) {
  const extra = staging ? " + :'studio_jobs'::bigint" : '';
  return String.raw`${staging ? countStudio : ''}${importTableExists}
\if :import_table_exists
SELECT (SELECT count(*) ${activeTurns}) + (SELECT count(*) ${activeImports})${extra};
\else
SELECT count(*)${extra} ${activeTurns};
\endif
`;
}

// Входящий ход держит FOR SHARE до вставки и фиксации. После захвата шлюза
// отдельный запрос READ COMMITTED проверяет свежие ходы, импорты и задания студии.
const claimIdle = staging => String.raw`BEGIN ISOLATION LEVEL READ COMMITTED;
WITH locked_gate AS (
  SELECT singleton FROM web_release_gate WHERE singleton AND NOT paused
  FOR UPDATE SKIP LOCKED
)
SELECT EXISTS (SELECT 1 FROM locked_gate) AS gate_locked,
       EXISTS (SELECT 1 FROM web_release_gate WHERE singleton) AS gate_present
\gset
\if :gate_locked
${staging ? countStudio : ''}${importTableExists}
\if :import_table_exists
SELECT NOT EXISTS (SELECT 1 ${activeImports}) AS imports_idle
\gset
\else
\set imports_idle true
\endif
WITH claimed AS (
  UPDATE web_release_gate SET paused=true
  WHERE singleton ${staging ? "AND :'studio_jobs'::bigint = 0 " : ''}AND :'imports_idle'::boolean AND NOT EXISTS (SELECT 1 ${activeTurns})
  RETURNING singleton
)
SELECT CASE WHEN EXISTS (SELECT 1 FROM claimed) THEN 'claimed' ELSE 'busy' END;
\elif :gate_present
SELECT 'busy';
\else
SELECT 'missing';
\endif
COMMIT;
`;

const imageNames = ['web', 'opencode'];
const [imageOs, imageArch] = PLATFORM.split('/');
const releaseAcceptors = { parseAcceptanceEvidence, referenceInventory, verifyAcceptance, verifyReferenceSuite };
const moduleDirectory = fileURLToPath(new URL('.', import.meta.url));
const timerCell = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

function containerIds(output) {
  return output ? output.split(/\r?\n/u) : [];
}

export class Runtime {
  constructor(root, drainSeconds, {
    staging = false,
    env = process.env,
    run = spawnSync,
    monotonic = () => performance.now(),
    sleep = milliseconds => Atomics.wait(timerCell, 0, 0, milliseconds),
    scriptDirectory = moduleDirectory,
    acceptance = releaseAcceptors,
  } = {}) {
    this.root = root;
    this.drainSeconds = drainSeconds;
    this.staging = staging;
    this.file = join(root, 'state', 'release.env');
    this.run = run;
    this.monotonic = monotonic;
    this.sleep = sleep;
    this.scriptDirectory = scriptDirectory;
    this.acceptance = acceptance;
    const project = staging ? 'pero-cad-staging' : 'pero-cad';
    const compose = ['docker', 'compose', '--project-name', project];
    this.database = [...compose, '-f', 'db.compose.yaml'];
    this.compose = [...compose, '--env-file', this.file, '-f', 'db.compose.yaml', '-f', 'compose.yaml'];
    if (staging) this.compose.push('-f', 'staging.compose.yaml');
    this.env = { ...env };
    for (const name of ['CAD_WEB_IMAGE', 'CAD_OPENCODE_IMAGE', 'COMPOSE_FILE', 'COMPOSE_ENV_FILES', 'COMPOSE_PROJECT_NAME']) {
      delete this.env[name];
    }
  }

  // Заданный тайм-аут в секундах. null сохраняет ожидание до выхода процесса.
  execute([program, ...args], label, { timeout = 120, data, optional = false } = {}) {
    let result;
    try {
      result = this.run(program, args, {
        cwd: this.root,
        env: this.env,
        input: data,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore'],
        // Процесс может игнорировать SIGTERM даже после истечения тайм-аута.
        ...(timeout === null ? {} : { timeout: timeout * 1000, killSignal: 'SIGKILL' }),
        maxBuffer: Infinity,
      });
    } catch {
      throw new ReleaseError(`${label} could not finish.`);
    }
    const status = result.status ?? -osConstants.signals[result.signal];
    check(!result.error && Number.isInteger(status), `${label} could not finish.`);
    if (status !== 0) {
      check(optional, `${label} failed (exit ${status}).`);
      return null;
    }
    return result.stdout.trim();
  }

  pg(sql) {
    const args = [...this.database, 'exec', '-T', 'postgres', 'sh', '-ec',
      'exec psql -XqAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'];
    return this.execute(args, 'PostgreSQL release gate', { timeout: 25, data: sql });
  }

  gate(paused) {
    const result = this.pg(`SET lock_timeout='12s'; UPDATE web_release_gate SET paused=${paused ? 'true' : 'false'} WHERE singleton=true RETURNING paused;\n`);
    check(result === (paused ? 't' : 'f'), 'Apply migration 008 and initialize the singleton release gate.');
    if (!paused) rmSync(join(this.root, 'verification', 'owner-retry.json'), { force: true });
  }

  activeTurns() {
    const rows = this.pg(countActive(this.staging));
    check(typeof rows === 'string' && /^[0-9]+$/u.test(rows), 'Invalid active turn count.');
    const count = Number(rows);
    check(Number.isSafeInteger(count), 'Invalid active turn count.');
    return count;
  }

  gateWhenIdle() {
    const result = this.pg(claimIdle(this.staging));
    check(result === 'claimed' || result === 'busy', 'Apply migration 008 and initialize the singleton release gate.');
    return result === 'claimed';
  }

  drain() {
    const deadline = this.monotonic() + this.drainSeconds * 1000;
    while (this.activeTurns() !== 0) {
      check(this.monotonic() < deadline, 'Queued or running turns did not drain. Workers were left running.');
      this.sleep(3000);
    }
  }

  images(release, pull = true) {
    record(release, { staging: this.staging });
    for (const name of imageNames) {
      const ref = release[name];
      if (pull) this.execute(['docker', 'pull', '--platform', PLATFORM, ref], `Pull pinned ${name}`, { timeout: 900 });
      let raw = this.execute(['docker', 'image', 'inspect', ref], `Inspect pinned ${name}`, { optional: !pull });
      if (raw === null) {
        this.execute(['docker', 'pull', '--platform', PLATFORM, ref], `Recover pinned ${name}`, { timeout: 900 });
        raw = this.execute(['docker', 'image', 'inspect', ref], `Inspect recovered ${name}`);
      }
      const inspected = JSON.parse(raw);
      check(Array.isArray(inspected) && inspected.length === 1, `Expected one pinned ${name} image.`);
      const [image] = inspected;
      check(
        Array.isArray(image?.RepoDigests) && image.RepoDigests.includes(ref) &&
          image.Os === imageOs && image.Architecture === imageArch,
        `The local ${name} image does not match the pinned linux/amd64 digest.`,
      );
      const labels = image.Config?.Labels ?? {};
      const source = labels['org.opencontainers.image.source'];
      check(typeof source === 'string' && source.toLowerCase() === SOURCE, `Unexpected ${name} source.`);
      if (name === 'web') {
        check(labels['org.opencontainers.image.revision'] === release.revision, 'Unexpected web build revision.');
      } else {
        check(labels['io.pero.cad.opencode-inputs'] === release.opencodeInputs, 'Unexpected OpenCode build inputs.');
      }
    }
  }

  preflight() {
    const script = join(this.scriptDirectory, 'check-provider.mjs');
    check(statSync(script, { throwIfNoEntry: false })?.isFile(), 'The candidate provider preflight script is missing.');
    this.execute([...this.compose, 'exec', '-T', 'web', 'node', '--input-type=module'],
      'OpenCode Go preflight in the candidate web container', { timeout: 80, data: readFileSync(script, 'utf8') });
  }

  install(release) {
    record(release, { staging: this.staging });
    atomic(this.file, Buffer.from(`CAD_WEB_IMAGE=${release.web}\nCAD_OPENCODE_IMAGE=${release.opencode}\n`));
    this.execute([...this.compose, 'up', '-d', '--wait', '--wait-timeout', '120', '--no-build', '--pull', 'never'],
      'Start and health-check the pinned pair', { timeout: 180 });
    this.runningPair(release);
  }

  runningPair(release) {
    const running = {};
    for (const name of imageNames) {
      const ids = containerIds(this.execute([...this.compose, 'ps', '-q', name], `Identify running ${name}`));
      check(ids.length === 1 && CONTAINER_ID.test(ids[0]), `Expected one running ${name} container.`);
      const installed = this.execute(['docker', 'inspect', '--format', '{{.Config.Image}}', ids[0]], `Check running ${name}`);
      check(installed === release[name], `The running ${name} container has a different image.`);
      running[name] = ids[0];
    }
    return running;
  }

  stopFirstCandidate(release) {
    if (!existsSync(this.file)) return;
    for (const name of imageNames) {
      const ids = containerIds(this.execute([...this.compose, 'ps', '-q', name], `Identify first-release ${name}`));
      for (const container of ids) {
        check(CONTAINER_ID.test(container), 'Unexpected container identifier.');
        const ref = this.execute(['docker', 'inspect', '--format', '{{.Config.Image}}', container], 'Check candidate container');
        if (ref === release[name]) this.execute(['docker', 'stop', container], `Stop rejected ${name} container`);
      }
    }
  }

  stopQa(report) {
    const output = dirname(report);
    const runName = basename(output);
    check(dirname(output) === join(this.root, 'state', 'acceptance') && /^[a-f0-9]{12}-[a-f0-9]{10}$/u.test(runName),
      'Unexpected release acceptance directory.');
    const name = `pero-cad-release-qa-${runName}`;
    const existing = this.execute(['docker', 'container', 'inspect', name], 'Find the interrupted QA container', { optional: true });
    if (existing) this.execute(['docker', 'rm', '-f', name], 'Remove the interrupted QA container');
  }

  accept(release, mode, output) {
    try {
      const script = join(this.scriptDirectory, 'accept-release.sh');
      const manifest = readFileSync(join(this.root, 'state', 'reference-suite', 'manifest.json'));
      const inventoryFile = join(this.root, 'state', 'reference-inventory.json');
      const previous = existsSync(inventoryFile) ? JSON.parse(readFileSync(inventoryFile, 'utf8')) : {};
      const inventory = this.acceptance.referenceInventory(manifest, previous);
      mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
      mkdirSync(output, { mode: 0o700 });
      this.execute(['bash', script, this.root, release.web, mode, output], 'Browser release acceptance', { timeout: null });
      const summary = this.acceptance.parseAcceptanceEvidence(readFileSync(join(output, 'acceptance.json')), 'summary');
      this.acceptance.verifyAcceptance(summary, release, mode, { requireCurrent: true });
      const geometry = this.acceptance.parseAcceptanceEvidence(readFileSync(join(output, 'geometry.json')), 'geometry');
      this.acceptance.verifyReferenceSuite(summary, manifest, geometry);
      atomicJson(inventoryFile, inventory);
    } catch (error) {
      if (error instanceof AssertionError) throw new ReleaseError(error.message);
      throw error;
    }
  }
}
