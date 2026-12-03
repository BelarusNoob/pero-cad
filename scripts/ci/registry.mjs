#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { inspectArchive } from './registry-archive.mjs';
import {
  ARTIFACT_TYPE, CHANNELS, check, descriptorDigest, DIGEST, DOCKER_IMAGE_TYPE, IMAGE_TYPE, imageLabels,
  parseJson, PLATFORM, REGISTRY, registryRef, REPOSITORY, REVISION, RUN_NUMBER, sha256, SOURCE, STAGED_TAG,
} from './registry-contract.mjs';
import {
  cleanup, cleanupBuildCache, parseVersion, planRetention, productionFingerprints,
  requestProductionSnapshot, versionPath,
} from './registry-retention.mjs';

export { inspectArchive } from './registry-archive.mjs';
export {
  ARTIFACT_TYPE, BUILDKIT_CACHE_TYPE, CACHE, CHANNELS, check, DIGEST, DOCKER_IMAGE_TYPE, IMAGE_TYPE, imageLabels,
  OPENCODE, OPENCODE_INPUTS_LABEL, PLATFORM, REGISTRY, registryRef, RELEASE, REPOSITORY, REVISION, sha256, SOURCE, WEB,
} from './registry-contract.mjs';
export {
  onlyManaged, parseVersion, planRetention, PRODUCTION_RETENTION_URL, retentionFingerprint, versionPath,
} from './registry-retention.mjs';

const ociConfigType = 'application/vnd.oci.image.config.v1+json';
const dockerConfigType = 'application/vnd.docker.container.image.v1+json';
const localRegistryImage = 'registry:2@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373';
const buildInputs = [
  'infra/Dockerfile.opencode',
  'infra/Dockerfile.opencode.dockerignore',
  'infra/opencode-free.json',
  'infra/opencode/LICENSE',
  'infra/opencode/package-lock.json',
  'infra/opencode/package.json',
];

function runCommand(program, args, { cwd, timeout = 900_000, missingManifest, allowFailure = false } = {}) {
  const result = spawnSync(program, args, { cwd, timeout, maxBuffer: 64 * 1024 ** 2, windowsHide: true });
  if (result.error) throw new Error(`${program} failed: ${result.error.message}`, { cause: result.error });
  if (result.status !== 0 && !allowFailure) {
    const error = result.stderr.toString().trim();
    // Учитываем только отсутствие запрошенного объекта. Ошибки разрешений и соединения прерывают сборку.
    if (missingManifest && error.includes(missingManifest) &&
        (error.endsWith(': not found') || error.includes('MANIFEST_UNKNOWN') || error.includes('NAME_UNKNOWN'))) return null;
    const reason = error.slice(-3000) || result.signal || `exit ${result.status}`;
    throw new Error(`${[program, ...args].join(' ')} failed: ${reason}`);
  }
  return result.stdout;
}

function temporaryDirectory(prefix, work) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  try {
    return work(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function isLocalRegistryHealthy(port) {
  return new Promise(resolve => {
    const request = get({ hostname: '127.0.0.1', port, path: '/v2/', agent: false, signal: AbortSignal.timeout(1000) }, response => {
      resolve(response.statusCode === 200);
      response.destroy();
    });
    request.on('error', () => resolve(false));
  });
}

export function sidecarInputs() {
  const hash = createHash('sha256').update(PLATFORM).update('\0');
  for (const name of [...buildInputs].sort()) {
    const contents = createHash('sha256').update(readFileSync(name)).digest();
    hash.update(name).update('\0').update(contents);
  }
  return `sha256:${hash.digest('hex')}`;
}

export function createRegistry({
  env = process.env, now = Date.now, run = runCommand, request = requestProductionSnapshot, log = console.log,
} = {}) {
  const registry = {
    now, run, request, log, wait, isLocalRegistryHealthy,
    output, annotateSummary, runOras, resolve, inspectArchive, loadImage, pullCheckedImage, sidecarInputs,
    remoteImageLabels, probeSidecar, github, head, requireTrustedRef, manifestBytes, readBlob, readRelease,
    tagImmutable, uploadImage, requireReleaseRun, stageWeb, webTarget, prepareWeb, pullWeb, verifyStagedWeb, publish, versions, planRetention,
    productionFingerprints: checkedAt => productionFingerprints(registry, checkedAt),
    cleanup: (...args) => cleanup(registry, ...args),
    cleanupBuildCache: (...args) => cleanupBuildCache(registry, ...args),
  };

  function requiredEnv(name) {
    const value = env[name];
    check(typeof value === 'string' && value.length > 0, `Missing ${name}`);
    return value;
  }

  function output(name, value) {
    const line = `${name}=${value}`;
    registry.log(line);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${line}\n`, 'utf8');
  }

  function annotateSummary(lines) {
    const summary = lines.join('\n');
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`, 'utf8');
    registry.log(summary);
  }

  function runOras(args, options) {
    return registry.run('oras', [...args, '--registry-config', requiredEnv('REGISTRY_AUTH_FILE')], options);
  }

  function resolve(packageName, tagOrDigest, optional = false) {
    const ref = registryRef(packageName, tagOrDigest);
    const result = registry.runOras(['resolve', ref], { missingManifest: optional ? ref : undefined });
    if (result === null) return null;
    const digest = result.toString().trim();
    check(DIGEST.test(digest), `Invalid digest returned for ${ref}`);
    return digest;
  }

  async function loadImage(path, dockerTag, revision, inputs = null) {
    const [digest, configDigest, config] = registry.inspectArchive(path);
    imageLabels(config, revision, inputs);
    const storage = parseJson(registry.run('docker', ['info', '--format', '{{json .DriverStatus}}']));
    const containerd = Array.isArray(storage) &&
      storage.some(driver => isDeepStrictEqual(driver, ['driver-type', 'io.containerd.snapshotter.v1']));
    if (containerd) {
      const imported = registry.run('docker', ['load', '--input', path]).toString();
      // Docker выводит идентификатор конфигурации или манифеста в зависимости от версии API.
      const imageID = /Loaded image ID: (sha256:[0-9a-f]{64})(?![0-9a-f])/u.exec(imported)?.[1] ?? digest;
      check(imageID === digest || imageID === configDigest, 'Docker imported an unexpected image');
      registry.run('docker', ['tag', imageID, dockerTag]);
      const loaded = registry.run('docker', ['image', 'inspect', '--format', '{{.Id}}', dockerTag]).toString().trim();
      check(loaded === digest || loaded === configDigest, 'Smoke tests would run a different image than the OCI archive');
    } else {
      await registry.pullCheckedImage(path, dockerTag, digest);
    }
    registry.output('digest', digest);
  }

  async function pullCheckedImage(path, dockerTag, digest) {
    const container = registry.run('docker', ['run', '-d', '-p', '127.0.0.1::5000', localRegistryImage]).toString().trim();
    try {
      const address = registry.run('docker', ['port', container, '5000/tcp']).toString().trim();
      const port = Number(/^127\.0\.0\.1:(\d{1,5})(?![\s\S])/u.exec(address)?.[1]);
      check(port > 0 && port <= 65535, 'Local OCI registry needs a loopback port');
      let healthy = false;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        healthy = await registry.isLocalRegistryHealthy(port);
        if (healthy) break;
        await registry.wait(500);
      }
      check(healthy, 'Local OCI registry did not become healthy');
      const repository = `${address}/pero/ci`;
      registry.run('skopeo', ['copy', '--preserve-digests', '--dest-tls-verify=false', `oci-archive:${path}`,
        `docker://${repository}:checked`]);
      const reference = `${repository}@${digest}`;
      registry.run('docker', ['pull', reference]);
      registry.run('docker', ['tag', reference, dockerTag]);
      const digests = parseJson(registry.run('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', dockerTag]));
      check(Array.isArray(digests) && digests.includes(reference),
        'Smoke tests would run a different digest than the OCI archive');
    } finally {
      registry.run('docker', ['rm', '-fv', container], { timeout: 30_000, allowFailure: true });
    }
  }

  function remoteImageLabels(packageName, digest, { revision = null, inputs = null, ociOnly = false } = {}) {
    const manifest = registry.manifestBytes(packageName, digest);
    check((manifest.mediaType === IMAGE_TYPE || !ociOnly && manifest.mediaType === DOCKER_IMAGE_TYPE) && !manifest.artifactType,
      `Invalid image manifest for ${registryRef(packageName, digest)}`);
    const configType = manifest.config?.mediaType;
    check(configType === ociConfigType || !ociOnly && configType === dockerConfigType, 'Unexpected image config media type');
    const config = parseJson(registry.readBlob(packageName, manifest.config, 1_000_000));
    return imageLabels(config, revision, inputs);
  }

  function probeSidecar(revision, channel = 'production') {
    const { opencode: packageName } = CHANNELS[channel];
    const inputs = registry.sidecarInputs();
    let existing = registry.resolve(packageName, inputs.replace('sha256:', 'input-'), true);
    // Предыдущий запуск мог загрузить архив до сбоя при установке тега входов.
    if (existing === null) existing = registry.resolve(packageName, `sha-${revision}`, true);
    if (existing !== null) registry.remoteImageLabels(packageName, existing, { inputs });
    registry.output('inputs', inputs);
    registry.output('digest', existing ?? '');
  }

  function github(...args) {
    return registry.run('gh', ['api', '-H', 'Accept: application/vnd.github+json',
      '-H', 'X-GitHub-Api-Version: 2022-11-28', ...args]);
  }

  function head(channel = 'production') {
    const { branch } = CHANNELS[channel];
    const ref = parseJson(registry.github(`repos/${REPOSITORY}/git/ref/heads/${branch}`));
    const revision = ref.object?.sha;
    check(typeof revision === 'string' && REVISION.test(revision), `GitHub returned an invalid ${branch} HEAD`);
    return revision;
  }

  function requireTrustedRef(channel = 'production') {
    check(Object.hasOwn(CHANNELS, channel), 'Unexpected release channel');
    const { branch } = CHANNELS[channel];
    check(env.GITHUB_REPOSITORY?.toLowerCase() === REPOSITORY.toLowerCase(),
      'Registry writes are restricted to the CAD repository');
    check(env.GITHUB_REF === `refs/heads/${branch}`, `Registry writes are restricted to the ${branch} branch`);
  }

  function manifestBytes(packageName, digest) {
    const ref = registryRef(packageName, digest);
    const raw = temporaryDirectory('pero-manifest-', directory => {
      const path = join(directory, 'manifest.json');
      registry.runOras(['manifest', 'fetch', '--output', path, ref]);
      return readFileSync(path);
    });
    check(sha256(raw) === digest, `Registry manifest verification failed for ${ref}`);
    const manifest = parseJson(raw, ['size']);
    check(manifest?.schemaVersion === 2 && Array.isArray(manifest.layers), `Invalid manifest for ${ref}`);
    for (const layer of manifest.layers) descriptorDigest(layer);
    return manifest;
  }

  function readBlob(packageName, descriptor, limit) {
    const digest = descriptorDigest(descriptor);
    const ref = registryRef(packageName, digest);
    check(descriptor.size <= limit, `Unexpected blob size for ${ref}`);
    const raw = temporaryDirectory('pero-registry-blob-', directory => {
      const path = join(directory, 'blob');
      registry.runOras(['blob', 'fetch', '--output', path, ref]);
      const file = statSync(path);
      check(file.isFile() && file.size === descriptor.size, `Registry blob digest mismatch for ${packageName}`);
      return readFileSync(path);
    });
    check(raw.length === descriptor.size && sha256(raw) === digest, `Registry blob digest mismatch for ${packageName}`);
    return raw;
  }

  function readRelease(digest, channel = 'production') {
    const target = CHANNELS[channel];
    const manifest = registry.manifestBytes(target.release, digest);
    check(manifest.mediaType === IMAGE_TYPE && manifest.artifactType === ARTIFACT_TYPE, 'Unknown release manifest format');
    check(manifest.layers.length === 1, 'A release manifest must contain one JSON layer');
    const [layer] = manifest.layers;
    check(layer.mediaType === 'application/json' && layer.size <= 16_384, 'Unexpected release layer type or size');
    check(layer.annotations?.['org.opencontainers.image.title'] === 'release.json', 'The release layer is not named release.json');
    const data = parseJson(registry.readBlob(target.release, layer, 16_384), ['schemaVersion']);
    const fields = ['schemaVersion', 'revision', 'platform', 'web', 'opencode', 'opencodeInputs'];
    check(data && Object.keys(data).length === fields.length && fields.every(field => Object.hasOwn(data, field)),
      'Invalid release payload fields');
    check(data.schemaVersion === 1, 'Unknown release schema');
    check(data.platform === PLATFORM, 'Invalid release platform');
    check(typeof data.revision === 'string' && REVISION.test(data.revision), 'Invalid release revision');
    check(typeof data.opencodeInputs === 'string' && DIGEST.test(data.opencodeInputs), 'Invalid OpenCode inputs in release');
    for (const key of ['web', 'opencode']) {
      const prefix = `${REGISTRY}/${target[key]}@`;
      const ref = data[key];
      check(typeof ref === 'string' && ref.startsWith(prefix) && DIGEST.test(ref.slice(prefix.length)),
        `Unexpected image reference in release: ${key}`);
    }
    return data;
  }

  function tagImmutable(packageName, digest, tag) {
    const previous = registry.resolve(packageName, tag, true);
    if (previous === null) {
      registry.runOras(['tag', registryRef(packageName, digest), tag]);
    } else {
      check(previous === digest, `${registryRef(packageName, tag)} already identifies another manifest`);
    }
  }

  function uploadImage(path, packageName, tag, digest) {
    const previous = registry.resolve(packageName, tag, true);
    if (previous === null) {
      registry.run('skopeo', ['copy', '--preserve-digests', '--dest-authfile', requiredEnv('REGISTRY_AUTH_FILE'),
        `oci-archive:${path}`, `docker://${registryRef(packageName, tag)}`]);
    } else {
      check(previous === digest, `Immutable image ${registryRef(packageName, tag)} conflicts with the verified build`);
    }
    check(registry.resolve(packageName, tag) === digest, `GHCR did not store the verified digest for ${packageName}`);
  }

  function requireReleaseRun(revision, channel = 'production') {
    registry.requireTrustedRef(channel);
    const { branch } = CHANNELS[channel];
    check(env.GITHUB_EVENT_NAME === 'push', `Image publication requires a trusted ${branch} push`);
    check(REVISION.test(revision) && revision === env.GITHUB_SHA, 'Image revision and workflow revision differ');
  }

  function webCandidate(revision, channel) {
    registry.requireReleaseRun(revision, channel);
    const runID = requiredEnv('GITHUB_RUN_ID');
    const attempt = requiredEnv('GITHUB_RUN_ATTEMPT');
    check(RUN_NUMBER.test(runID) && RUN_NUMBER.test(attempt), 'Invalid workflow run identity');
    return { packageName: CHANNELS[channel].web, tag: `ci-${revision}-${runID}-${attempt}` };
  }

  function stageWeb(revision, archive, verifiedDigest, channel = 'production') {
    check(DIGEST.test(verifiedDigest), 'Missing browser-verified web digest');
    const { packageName, tag } = webCandidate(revision, channel);
    const [digest, , config] = registry.inspectArchive(archive);
    imageLabels(config, revision);
    check(digest === verifiedDigest, 'Web archive differs from the image accepted by browser CI');
    registry.uploadImage(archive, packageName, tag, digest);
    registry.output('tag', tag);
  }

  function webTarget(revision, channel = 'production') {
    const { packageName } = webCandidate(revision, channel);
    registry.output('repository', `${REGISTRY}/${packageName}`);
  }

  function prepareWeb(revision, digest, channel = 'production') {
    const { packageName, tag } = webCandidate(revision, channel);
    check(DIGEST.test(digest), 'Invalid web candidate digest');
    registry.remoteImageLabels(packageName, digest, { revision, ociOnly: true });
    registry.tagImmutable(packageName, digest, tag);
    check(registry.resolve(packageName, tag) === digest, `GHCR did not store the verified digest for ${packageName}`);
    registry.output('tag', tag);
    registry.output('digest', digest);
  }

  function verifyWebRun(revision, tag, digest) {
    const match = STAGED_TAG.exec(tag);
    const attempt = env.GITHUB_RUN_ATTEMPT ?? '';
    check(match && match[1] === revision && match[2] === env.GITHUB_RUN_ID &&
      RUN_NUMBER.test(attempt) && BigInt(match[3]) <= BigInt(attempt), 'Web staging tag does not belong to this workflow run');
    check(DIGEST.test(digest), 'Missing browser-verified web digest');
  }

  function pullWeb(revision, tag, digest, channel = 'production') {
    registry.requireReleaseRun(revision, channel);
    verifyWebRun(revision, tag, digest);
    const reference = registryRef(CHANNELS[channel].web, digest);
    registry.run('docker', ['pull', '--platform', PLATFORM, reference]);
    const image = parseJson(registry.run('docker', ['image', 'inspect', '--format', '{{json .}}', reference]));
    check(Array.isArray(image.RepoDigests) && image.RepoDigests.includes(reference), 'Docker imported an unexpected web digest');
    imageLabels({ os: image.Os, architecture: image.Architecture, config: image.Config }, revision);
    registry.output('image', reference);
  }

  function verifyStagedWeb(revision, tag, digest, channel = 'production') {
    const { web: packageName } = CHANNELS[channel];
    verifyWebRun(revision, tag, digest);
    check(registry.resolve(packageName, tag) === digest, 'Staged web manifest differs from the image accepted by browser CI');
    registry.remoteImageLabels(packageName, digest, { revision });
    return digest;
  }

  function publish({ revision, webStage, webDigest: browserDigest, opencodeArchive = null,
    opencodeDigest: testedOpencode, opencodeInputs, channel = 'production' }) {
    const target = CHANNELS[channel];
    registry.requireReleaseRun(revision, channel);
    const superseded = `${target.branch} has advanced. No release was promoted.`;
    if (registry.head(channel) !== revision) {
      registry.log(superseded);
      return;
    }
    const webDigest = registry.verifyStagedWeb(revision, webStage, browserDigest, channel);
    const inputs = registry.sidecarInputs();
    check(inputs === opencodeInputs, 'OpenCode inputs changed during the workflow');
    const tag = `sha-${revision}`;
    if (opencodeArchive !== null) {
      const [digest, , config] = registry.inspectArchive(opencodeArchive);
      imageLabels(config, revision, inputs);
      check(digest === testedOpencode, 'OpenCode archive differs from the tested image');
      registry.uploadImage(opencodeArchive, target.opencode, tag, digest);
    } else {
      check(DIGEST.test(testedOpencode), 'Missing tested OpenCode digest');
      registry.remoteImageLabels(target.opencode, testedOpencode, { inputs });
    }
    registry.tagImmutable(target.opencode, testedOpencode, inputs.replace('sha256:', 'input-'));
    registry.tagImmutable(target.web, webDigest, tag);
    check(registry.resolve(target.web, tag) === webDigest, 'The immutable web tag did not preserve the tested digest');

    const data = {
      schemaVersion: 1, revision, platform: PLATFORM,
      web: registryRef(target.web, webDigest), opencode: registryRef(target.opencode, testedOpencode), opencodeInputs: inputs,
    };
    let digest = registry.resolve(target.release, tag, true);
    if (digest === null) {
      temporaryDirectory('pero-release-', directory => {
        writeFileSync(join(directory, 'release.json'), `${JSON.stringify(data, null, 2)}\n`, 'utf8');
        registry.runOras(['push', registryRef(target.release, tag), '--artifact-type', ARTIFACT_TYPE,
          '--annotation', `org.opencontainers.image.source=${SOURCE}`,
          '--annotation', `org.opencontainers.image.revision=${revision}`, 'release.json:application/json'], { cwd: directory });
      });
      digest = registry.resolve(target.release, tag);
    }
    check(isDeepStrictEqual(registry.readRelease(digest, channel), data), 'The immutable release does not match the verified pair');
    for (const [packageName, child] of [[target.web, webDigest], [target.opencode, testedOpencode]]) {
      check(registry.resolve(packageName, child) === child, `The release image ${packageName} is not readable`);
    }

    const previous = registry.resolve(target.release, target.pointer, true);
    if (previous === digest) {
      registry.log(`The verified release ${digest} is already tagged ${target.pointer}.`);
      return;
    }
    if (previous !== null && channel === 'production') {
      const { revision: stableRevision } = registry.readRelease(previous);
      check(registry.resolve(target.release, `sha-${stableRevision}`) === previous, 'Current stable lacks its immutable release tag');
      // Тег создаётся только для выпуска, на который ранее указывал stable.
      registry.tagImmutable(target.release, previous, `promoted-${stableRevision}`);
    }
    if (registry.head(channel) !== revision) {
      registry.log(superseded);
      return;
    }
    registry.annotateSummary([
      `## Release ${revision}`, '', `- Web ${data.web}`, `- OpenCode ${data.opencode}`,
      `- Release manifest ${registryRef(target.release, digest)}`,
    ]);
    registry.runOras(['tag', registryRef(target.release, digest), target.pointer]);
  }

  function versions(packageName) {
    const pages = parseJson(registry.github('--paginate', '--slurp', `${versionPath(packageName)}?state=active&per_page=100`), ['id']);
    check(Array.isArray(pages) && pages.every(Array.isArray), `Could not audit complete version history for ${packageName}`);
    const result = pages.flat().map(parseVersion).sort((a, b) => a[0] - b[0]);
    check(new Set(result.map(row => row[0])).size === result.length && new Set(result.map(row => row[1])).size === result.length,
      `Duplicate package version in registry inventory for ${packageName}`);
    return result;
  }

  return registry;
}

const channelOption = { type: 'string', default: 'production' };
const commands = {
  load: {
    positional: ['archive', 'docker_tag', 'revision'],
    options: { 'opencode-inputs': { type: 'string' } },
    usage: 'load [--opencode-inputs OPENCODE_INPUTS] archive docker_tag revision',
  },
  'probe-sidecar': {
    positional: ['revision'], options: { channel: channelOption },
    usage: 'probe-sidecar [--channel {production,staging}] revision',
  },
  'stage-web': {
    positional: ['revision'], options: { channel: channelOption, archive: { type: 'string' }, digest: { type: 'string' } },
    required: ['archive', 'digest'], usage: 'stage-web [--channel {production,staging}] --archive ARCHIVE --digest DIGEST revision',
  },
  'web-target': {
    positional: ['revision'], options: { channel: channelOption },
    usage: 'web-target [--channel {production,staging}] revision',
  },
  'prepare-web': {
    positional: ['revision'], options: { channel: channelOption, digest: { type: 'string' } },
    required: ['digest'], usage: 'prepare-web [--channel {production,staging}] --digest DIGEST revision',
  },
  'pull-web': {
    positional: ['revision'], options: { channel: channelOption, 'web-stage': { type: 'string' }, digest: { type: 'string' } },
    required: ['web-stage', 'digest'], usage: 'pull-web [--channel {production,staging}] --web-stage WEB_STAGE --digest DIGEST revision',
  },
  publish: {
    positional: ['revision'], options: {
      channel: channelOption, 'web-stage': { type: 'string' }, 'web-digest': { type: 'string' },
      'opencode-archive': { type: 'string' }, 'opencode-digest': { type: 'string' }, 'opencode-inputs': { type: 'string' },
    },
    required: ['web-stage', 'web-digest', 'opencode-digest', 'opencode-inputs'],
    usage: 'publish [--channel {production,staging}] --web-stage WEB_STAGE --web-digest WEB_DIGEST ' +
      '[--opencode-archive OPENCODE_ARCHIVE] --opencode-digest OPENCODE_DIGEST --opencode-inputs OPENCODE_INPUTS revision',
  },
  cleanup: {
    positional: [], options: {
      apply: { type: 'boolean', default: false }, 'expected-revision': { type: 'string' }, 'accepted-revision': { type: 'string' },
    },
    usage: 'cleanup [--apply] [--expected-revision EXPECTED_REVISION | --accepted-revision ACCEPTED_REVISION]',
  },
};
const usage = `usage: registry.mjs [-h] {${Object.keys(commands).join(',')}} ...`;
const help = `${usage}\n\nVerify an OCI build, then publish or retain accepted paired CAD releases.\n\n${
  Object.values(commands).map(command => `  ${command.usage}`).join('\n')}`;

class UsageError extends Error {}

function parseCli(action, args) {
  if (!Object.hasOwn(commands, action)) throw new UsageError(action ? `Unknown action ${action}` : 'An action is required');
  const spec = commands[action];
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: { ...spec.options, help: { type: 'boolean', short: 'h' } } });
  } catch (error) {
    throw new UsageError(error.message);
  }
  const { values, positionals } = parsed;
  if (values.help) return parsed;
  if (positionals.length !== spec.positional.length) {
    throw new UsageError(`Expected ${spec.positional.join(' ') || 'no positional arguments'} for ${action}`);
  }
  const missing = (spec.required ?? []).filter(option => values[option] === undefined);
  if (missing.length) throw new UsageError(`Required options: ${missing.map(option => `--${option}`).join(', ')}`);
  if (values.channel !== undefined && !Object.hasOwn(CHANNELS, values.channel)) {
    throw new UsageError('--channel must be production or staging');
  }
  if (values['expected-revision'] !== undefined && values['accepted-revision'] !== undefined) {
    throw new UsageError('--expected-revision and --accepted-revision cannot both be supplied');
  }
  return parsed;
}

export async function main(argv = process.argv.slice(2), registry = createRegistry()) {
  const [action, ...args] = argv;
  if (action === '--help' || action === '-h') {
    registry.log(help);
    return;
  }
  const { values, positionals } = parseCli(action, args);
  if (values.help) {
    registry.log(`usage: registry.mjs ${commands[action].usage}`);
    return;
  }
  const [revision] = positionals;
  switch (action) {
    case 'load':
      await registry.loadImage(...positionals, values['opencode-inputs']);
      break;
    case 'probe-sidecar':
      registry.probeSidecar(revision, values.channel);
      break;
    case 'stage-web':
      registry.stageWeb(revision, values.archive, values.digest, values.channel);
      break;
    case 'web-target':
      registry.webTarget(revision, values.channel);
      break;
    case 'prepare-web':
      registry.prepareWeb(revision, values.digest, values.channel);
      break;
    case 'pull-web':
      registry.pullWeb(revision, values['web-stage'], values.digest, values.channel);
      break;
    case 'publish':
      registry.publish({
        revision, channel: values.channel, webStage: values['web-stage'], webDigest: values['web-digest'],
        opencodeArchive: values['opencode-archive'], opencodeDigest: values['opencode-digest'],
        opencodeInputs: values['opencode-inputs'],
      });
      break;
    case 'cleanup': {
      const audit = await registry.cleanup(values.apply, values['expected-revision'], { acceptedRevision: values['accepted-revision'] });
      const unconditionalAudit = !values.apply && values['expected-revision'] === undefined && values['accepted-revision'] === undefined;
      if (audit !== null || unconditionalAudit) registry.cleanupBuildCache(values.apply, audit);
      break;
    }
  }
}

if (process.argv[1] && pathToFileURL(resolvePath(process.argv[1])).href === import.meta.url) {
  try {
    await main();
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${usage}\nregistry.mjs: error: ${error.message}\n`);
      process.exitCode = 2;
    } else {
      process.stderr.write(`CAD registry: ${error.message}\n`);
      process.exitCode = 1;
    }
  }
}
