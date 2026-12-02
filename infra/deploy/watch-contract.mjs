import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  closeSync, constants, existsSync, fchmodSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { get } from 'node:https';
import { basename, dirname, join } from 'node:path';

export const REGISTRY = 'ghcr.io';
export const NAMESPACE = 'belarusnoob';
export const REPOSITORY = `${NAMESPACE}/pero-cad-release`;
export const ORIGIN = `https://${REGISTRY}`;
export const SOURCE = 'https://github.com/belarusnoob/pero-cad';
export const PLATFORM = 'linux/amd64';
export const MEDIA = 'application/vnd.oci.image.manifest.v1+json';
export const RELEASE_TYPE = 'application/vnd.pero.cad.release.v1+json';
export const DIGEST = /^sha256:[0-9a-f]{64}(?![\s\S])/u;
export const REVISION = /^[0-9a-f]{40}(?![\s\S])/u;
export const CONTAINER_ID = /^[0-9a-f]{12,64}(?![\s\S])/u;
const payloadKeys = ['schemaVersion', 'revision', 'platform', 'web', 'opencode', 'opencodeInputs'];
const redirectCodes = new Set([301, 302, 303, 307, 308]);
const blobLimit = 16_384;
const utf8Json = new TextDecoder('utf-8', { fatal: true });
const utf8Text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export class ReleaseError extends Error {}

export function check(condition, message) {
  if (!condition) throw new ReleaseError(message);
}

export function now() {
  return new Date().toISOString().replace(/\.\d{3}Z$/u, '+00:00');
}

export function hexHash(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function hashBytes(data) {
  return `sha256:${hexHash(data)}`;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isDigest(value) {
  return typeof value === 'string' && DIGEST.test(value);
}

export function releaseData(value, { staging = false } = {}) {
  check(isObject(value) && Object.keys(value).length === payloadKeys.length &&
    payloadKeys.every(name => Object.hasOwn(value, name)), 'Unexpected release fields.');
  check(value.schemaVersion === 1 && value.platform === PLATFORM, 'Unsupported release format or platform.');
  check(typeof value.revision === 'string' && REVISION.test(value.revision), 'Invalid source revision.');
  const packageName = staging ? 'pero-cad-staging' : 'pero-cad';
  for (const name of ['web', 'opencode']) {
    const ref = value[name];
    const prefix = `${REGISTRY}/${NAMESPACE}/${packageName}-${name}@`;
    check(typeof ref === 'string' && ref.startsWith(prefix) && isDigest(ref.slice(prefix.length)),
      `The ${name} reference is outside the release contract.`);
  }
  check(isDigest(value.opencodeInputs), 'Invalid OpenCode input digest.');
  return value;
}

export function record(value, { staging = false } = {}) {
  check(isObject(value) && isDigest(value.manifestDigest), 'Invalid saved release record.');
  releaseData(Object.fromEntries(payloadKeys.map(name => [name, value[name]])), { staging });
  return value;
}

function decodeJson(bytes, message, integers = []) {
  try {
    const raw = utf8Json.decode(bytes);
    if (integers.length === 0) return JSON.parse(raw);
    return JSON.parse(raw, (key, value, context) => {
      if (typeof value === 'number' && integers.includes(key)) {
        check(Number.isSafeInteger(value) && /^-?(?:0|[1-9][0-9]*)$/u.test(context.source), message);
      }
      return value;
    });
  } catch {
    throw new ReleaseError(message);
  }
}

function http(url, headers, limit) {
  return new Promise((resolve, reject) => {
    const failed = () => reject(new ReleaseError('The registry request failed.'));
    const request = get(url, { agent: false, headers, signal: AbortSignal.timeout(25_000) }, response => {
      const { statusCode, headers: metadata } = response;
      response.on('error', failed);
      if (statusCode !== 200) {
        resolve([statusCode, metadata, Buffer.alloc(0)]);
        response.destroy();
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > limit) {
          reject(new ReleaseError('The registry response is too large.'));
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve([statusCode, metadata, Buffer.concat(chunks)]));
    });
    request.on('error', failed);
  });
}

function authFromDocker(authFile) {
  const message = 'GHCR read credentials are unavailable in the Docker configuration.';
  try {
    const auths = JSON.parse(utf8Text.decode(readFileSync(authFile))).auths;
    const entry = [auths[REGISTRY], auths[ORIGIN]].find(value => value &&
      (!isObject(value) || Object.keys(value).length > 0));
    const auth = entry?.auth;
    check(typeof auth === 'string', message);
    const decoded = Buffer.from(auth, 'base64');
    check(decoded.toString('base64') === auth && utf8Text.decode(decoded).includes(':'), message);
    return auth;
  } catch {
    throw new ReleaseError(message);
  }
}

function blobTarget(location, current) {
  let target;
  try {
    target = new URL(location, current);
  } catch {
    throw new ReleaseError('Unsafe blob redirect.');
  }
  check(target.protocol === 'https:' && target.hostname && !target.username && !target.password &&
    (target.port === '' || target.port === '443'), 'Unsafe blob redirect.');
  return target;
}

export class Registry {
  constructor(authFile, { request = http, staging = false } = {}) {
    this.authFile = authFile;
    this.staging = staging;
    this.repository = staging ? `${NAMESPACE}/pero-cad-staging-release` : REPOSITORY;
    this.pointer = staging ? 'staging' : 'stable';
    this.request = request;
    this.token = null;
  }

  async #send(url, headers, limit) {
    const result = await this.request(url, { ...headers }, limit);
    if (result[0] === 200) {
      check(result[2] instanceof Uint8Array, 'The registry response is invalid.');
      check(result[2].length <= limit, 'The registry response is too large.');
    }
    return result;
  }

  async login(challenge) {
    check(typeof challenge === 'string' && challenge.toLowerCase().startsWith('bearer '), 'Unsupported GHCR challenge.');
    const params = new Map();
    for (const [, name, value] of challenge.slice(7).matchAll(/([a-z][a-z_]+)="([^"\r\n]+)"/giu)) {
      const key = name.toLowerCase();
      check(!params.has(key), 'Unsupported GHCR challenge.');
      params.set(key, value);
    }
    const scope = `repository:${this.repository}:pull`;
    check(params.get('realm') === `${ORIGIN}/token` && params.get('service') === REGISTRY,
      'The registry offered an unexpected authorization origin.');
    check((params.get('scope') ?? scope) === scope, 'The registry offered an unexpected authorization scope.');
    const auth = authFromDocker(this.authFile);
    const query = new URLSearchParams({ service: REGISTRY, scope });
    const [code, , body] = await this.#send(`${ORIGIN}/token?${query}`, { Authorization: `Basic ${auth}` }, 32_768);
    check(code === 200, `GHCR authorization returned HTTP ${code}.`);
    const reply = decodeJson(body, 'Invalid GHCR authorization response.');
    const token = reply?.token || reply?.access_token;
    check(typeof token === 'string' && token.length < 16_000 && /^[A-Za-z0-9_.~+/=-]+(?![\s\S])/u.test(token),
      'Invalid GHCR authorization response.');
    this.token = token;
  }

  async fetch(path, limit, blob = false) {
    let url = `${ORIGIN}/v2/${this.repository}/${path}`;
    const headers = { Accept: blob ? 'application/octet-stream' : MEDIA };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    let [code, metadata, body] = await this.#send(url, headers, limit);
    if (code === 401) {
      await this.login(metadata['www-authenticate']);
      headers.Authorization = `Bearer ${this.token}`;
      [code, metadata, body] = await this.#send(url, headers, limit);
    }
    for (let hop = 0; hop < 4 && redirectCodes.has(code); hop += 1) {
      const { location } = metadata;
      check(blob && typeof location === 'string' && location, 'Unexpected registry redirect.');
      const target = blobTarget(location, url);
      if (target.hostname !== REGISTRY) delete headers.Authorization;
      url = target.href;
      [code, metadata, body] = await this.#send(url, headers, limit);
    }
    check(code === 200, `GHCR returned HTTP ${code}.`);
    return [metadata, body];
  }

  async stable(cached = null) {
    return this.atPointer(cached);
  }

  async atPointer(cached = null) {
    const [headers, raw] = await this.fetch(`manifests/${this.pointer}`, 262_144);
    const manifestDigest = headers['docker-content-digest'];
    check(isDigest(manifestDigest) && hashBytes(raw) === manifestDigest, 'GHCR manifest digest does not match its contents.');
    const manifest = decodeJson(raw, 'Unexpected OCI release artifact.', ['schemaVersion', 'size']);
    check(isObject(manifest) && manifest.schemaVersion === 2 && manifest.mediaType === MEDIA && manifest.artifactType === RELEASE_TYPE,
      'Unexpected OCI release artifact.');
    check(Array.isArray(manifest.layers) && manifest.layers.length === 1, 'The release must have one JSON layer.');
    const [layer] = manifest.layers;
    check(isObject(layer) && layer.mediaType === 'application/json' && Number.isSafeInteger(layer.size) &&
      layer.size > 0 && layer.size <= blobLimit && isDigest(layer.digest) &&
      layer.annotations?.['org.opencontainers.image.title'] === 'release.json', 'Unexpected OCI release layer.');
    if (cached?.manifestDigest === manifestDigest) return record(cached, { staging: this.staging });
    const [, bytes] = await this.fetch(`blobs/${layer.digest}`, blobLimit, true);
    check(bytes.length === layer.size && hashBytes(bytes) === layer.digest, 'GHCR release blob failed verification.');
    const data = releaseData(decodeJson(bytes, 'Unsupported release format or platform.', ['schemaVersion']), { staging: this.staging });
    const revision = manifest.annotations?.['org.opencontainers.image.revision'];
    check(revision == null || revision === data.revision, 'The release revision does not match the manifest.');
    return { manifestDigest, ...data };
  }
}

export function syncDirectory(path) {
  if (process.platform === 'win32') return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function atomic(path, contents, mode) {
  const folder = dirname(path);
  const temporary = join(folder, `.${basename(path)}-${randomBytes(12).toString('hex')}`);
  let fd = openSync(temporary, 'wx', 0o600);
  try {
    if (mode != null) fchmodSync(fd, mode);
    writeFileSync(fd, contents);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(temporary, path);
    syncDirectory(folder);
  } finally {
    if (fd !== null) closeSync(fd);
    try {
      unlinkSync(temporary);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

export function atomicJson(path, value, mode) {
  atomic(path, `${JSON.stringify(value, null, 2)}\n`, mode);
}

function stripEnvWhitespace(value) {
  return value.replace(/^[\p{White_Space}\x1c-\x1f]+|[\p{White_Space}\x1c-\x1f]+$/gu, '');
}

function encodeFingerprintValue(value) {
  // Python json.dumps по умолчанию экранировал Unicode до ASCII, включая суррогатные пары.
  return JSON.stringify(value).replace(/[\x7f-\uffff]/g, character =>
    `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function fingerprint(root, sidecarInputs) {
  const keyFile = join(root, 'state', 'fingerprint.key');
  if (!existsSync(keyFile)) atomic(keyFile, randomBytes(32));
  const key = readFileSync(keyFile);
  check(key.length === 32, 'Invalid provider fingerprint key.');
  const values = { opencodeInputs: sidecarInputs };
  for (const filename of ['go.env', 'web.env', 'opencode.env']) {
    const env = utf8Text.decode(readFileSync(join(root, 'secrets', filename)));
    for (const line of env.split(/\r\n|[\n\r\v\f\x1c-\x1e\u0085\u2028\u2029]/u)) {
      const equals = line.indexOf('=');
      if (equals === -1) continue;
      const name = stripEnvWhitespace(line.slice(0, equals));
      if (/^(?:OPENCODE_|PERO_OPENCODE_|PROVIDER_)/u.test(name)) {
        values[`${filename}/${name}`] = stripEnvWhitespace(line.slice(equals + 1));
      }
    }
  }
  const order = Object.keys(values).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const entries = order.map(name => `${encodeFingerprintValue(name)}: ${encodeFingerprintValue(values[name])}`);
  return createHmac('sha256', key).update(`{${entries.join(', ')}}`).digest('hex');
}

export async function withLock(path, callback) {
  const fd = openSync(path, 'a', 0o600);
  try {
    // Утилита блокирует общее открытое описание файла. Дескриптор остаётся жив в Node до завершения callback.
    const lock = spawnSync('flock', ['-n', '-E', '73', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
    check(!lock.error && (lock.status === 0 || lock.status === 73), 'Could not acquire the release lock.');
    return await callback(lock.status === 0);
  } finally {
    closeSync(fd);
  }
}
