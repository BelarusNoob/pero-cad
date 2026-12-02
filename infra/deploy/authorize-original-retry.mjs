import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, rename, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const rootPath = '/opt/pero-cad';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const sha = /^[a-f0-9]{40}$/u;
const imageRef = /^ghcr\.io\/belarusnoob\/pero-cad-web@sha256:[a-f0-9]{64}$/u;
const expiryFormat = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/u;
const ttl = 40 * 60_000;
const maxPermitLifetime = 60 * 60_000;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function parseJson(bytes, message) {
  try {
    return JSON.parse(bytes.toString());
  } catch {
    throw new Error(message);
  }
}

function parseExpiry(value) {
  if (typeof value !== 'string' || !expiryFormat.test(value)) return NaN;
  const day = value.slice(0, 10);
  const midnight = new Date(`${day}T00:00:00.000Z`);
  // Date.parse может перенести несуществующий день в следующий месяц.
  if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== day) return NaN;
  return Date.parse(value);
}

function hasContents(value) {
  if (Array.isArray(value)) return value.length !== 0;
  if (value !== null && typeof value === 'object') return Object.keys(value).length !== 0;
  return Boolean(value);
}

function readOriginal(run, project, turn) {
  const query = `SELECT json_build_object('owner',p.owner_key,'hash',t.request_hash,'text',t.request->>'text','model',t.request->>'modelId',
      'status',t.status,'generation',coalesce((t.request->>'retryGeneration')::integer,0),
      'revisions',(SELECT count(*) FROM web_revisions r WHERE r.project_id=p.id),
      'paused',(SELECT paused FROM web_release_gate WHERE singleton),
      'files',coalesce((SELECT json_agg(json_build_object('name',a.name,'sha256',encode(sha256(a.bytes),'hex'))
             ORDER BY a.position) FROM web_attachments a WHERE a.turn_id=t.id),'[]'::json))
      FROM web_turns t JOIN web_projects p ON p.id=t.project_id WHERE t.id='${turn}' AND p.id='${project}'
      AND t.request->>'kind'='chat' AND NOT p.is_demo;`;
  let output;
  try {
    output = run('docker', ['exec', 'pero-cad-postgres-1', 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
      '-U', 'pero', '-d', 'pero_cad', '-c', query], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    throw new Error('Could not read the pinned original from PostgreSQL.');
  }
  check(output.trim(), 'The original employee message does not exist.');
  return parseJson(output, 'Invalid original record from PostgreSQL.');
}

async function loadActivePermit(path) {
  try {
    return parseJson(await readFile(path), 'Invalid existing retry authorization.');
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function writePermit(path, permit, chown) {
  const temporary = join(dirname(path), `.original-${randomUUID()}`);
  const handle = await open(temporary, 'wx', 0o640);
  try {
    try {
      await chown(handle, 0, 1000);
      await handle.chmod(0o640);
      await handle.writeFile(JSON.stringify(permit), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function authorizeOriginalRetry({ revision, project, turn, generation, caseKey }, {
  root = rootPath,
  host = hostname(),
  uid = process.getuid?.(),
  run = execFileSync,
  now = Date.now,
  chown = (handle, owner, group) => handle.chown(owner, group),
} = {}) {
  check(host === 'pero-cad' && uid === 0, 'Use the CT115 deployment operator.');
  check(sha.test(revision) && uuid.test(project) && uuid.test(turn) && Number.isSafeInteger(generation) && generation >= 0,
    'Invalid pinned original identity.');
  const { transaction } = parseJson(await readFile(join(root, 'state', 'watch.json')), 'Invalid release transaction.');
  const release = transaction?.release;
  check(transaction?.phase === 'testing' && release?.revision === revision, 'The requested candidate is not in public acceptance.');
  const image = release.web;
  check(typeof image === 'string' && imageRef.test(image), 'Invalid candidate image.');
  const fixtures = join(root, 'state', 'reference-suite');
  const manifest = parseJson(await readFile(join(fixtures, 'manifest.json')), 'Invalid private acceptance corpus.');
  const matches = manifest?.cases?.filter(candidate => candidate.key === caseKey);
  check(typeof caseKey === 'string' && matches?.length === 1, 'The approved case is not in the private acceptance corpus.');
  const approved = matches[0];

  const stored = readOriginal(run, project, turn);
  check(stored?.paused === true && stored.status === 'failed' && stored.generation === generation && stored.revisions === 0,
    'The original is no longer the approved failed generation.');
  check(typeof stored.owner === 'string' && stored.owner.startsWith('employee:') && stored.owner !== 'employee:acceptance',
    "Only the named employee's original can receive this allowance.");
  check(stored.model === 'opencode-go/glm-5.3-flash', 'The original request selected a different model.');
  const files = approved.files.map(({ name, sha256 }) => ({ name, sha256 }));
  check(typeof stored.text === 'string' && stored.text.replaceAll('\r\n', '\n') === approved.prompt.replaceAll('\r\n', '\n') &&
    isDeepStrictEqual(stored.files, files), 'Original message text, sources or attachment order differ from the approved case.');

  const created = now();
  const expiresAt = new Date(created + ttl).toISOString();
  const original = { turnId: turn, generation };
  const permit = {
    version: 1,
    image,
    projectId: project,
    ...original,
    expiresAt,
    ownerSha256: sha256(stored.owner),
    requestHash: stored.hash,
    sourceHashes: files.map(file => file.sha256),
    expected: approved.expected,
  };
  if (hasContents(approved.signedDimensions)) permit.signedDimensions = approved.signedDimensions;
  if (approved.visibleProof) {
    const name = approved.visibleProof;
    check(typeof name === 'string' && name !== '.' && name !== '..' && basename(name) === name,
      'The evidence must reside beside the case manifest.');
    const source = await readFile(join(fixtures, name));
    check(sha256(source) === approved.visibleProofSha256, 'Visible evidence has changed.');
    permit.visibleProof = parseJson(source, 'Invalid visible evidence.');
  }
  check(!['frozenProjection', 'stereoProof', 'shelfProof'].some(key => hasContents(approved[key])),
    'This original needs additional before-publication checks.');

  const destination = join(root, 'verification', 'owner-retry.json');
  const active = await loadActivePermit(destination);
  if (active !== undefined) {
    check(Object.entries(permit).every(([key, value]) => key === 'expiresAt' || isDeepStrictEqual(active?.[key], value)),
      'A different original is already awaiting verification.');
    const expiry = parseExpiry(active.expiresAt);
    check(Number.isFinite(expiry) && expiry - created <= maxPermitLifetime, 'Invalid existing expiry.');
    if (expiry > created) return { status: 'already-armed', ...original, expiresAt: active.expiresAt };
  }
  await writePermit(destination, permit, chown);
  return { status: 'armed', ...original, expiresAt };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      revision: { type: 'string' }, project: { type: 'string' }, turn: { type: 'string' },
      generation: { type: 'string' }, case: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) console.log('Usage: authorize-original-retry.mjs --revision SHA --project UUID --turn UUID --generation N --case KEY');
    else {
      const { revision, project, turn } = values;
      const generation = /^[+-]?\d+$/u.test(values.generation) ? Number(values.generation) : NaN;
      const result = await authorizeOriginalRetry({ revision, project, turn, generation, caseKey: values.case });
      console.log(JSON.stringify(result));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
