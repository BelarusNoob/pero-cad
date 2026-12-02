import { createHash } from 'node:crypto';
import { get } from 'node:https';
import { isDeepStrictEqual } from 'node:util';
import {
  BUILDKIT_CACHE_TYPE, CACHE, check, DIGEST, DOCKER_IMAGE_TYPE, IMAGE_TYPE, jsonText, OPENCODE, OWNER,
  parseJson, RELEASE, REVISION, WEB,
} from './registry-contract.mjs';

export const PRODUCTION_RETENTION_URL = 'https://cad.peromebel.by/api/web/release-retention.json';
const retentionFingerprintDomain = 'pero-cad/production-retention/v1:';
const retentionFingerprintPattern = /^[0-9a-f]{64}(?![\s\S])/u;
const productionRetentionMaxAge = 15 * 60_000;
const snapshotBytes = 384;
const gracePeriod = 7 * 24 * 60 * 60_000;
const releasePackages = [RELEASE, WEB, OPENCODE];
const managedTags = {
  [RELEASE]: /^(?:(?:sha-|promoted-)[0-9a-f]{40}|stable)(?![\s\S])/u,
  [WEB]: /^(?:sha-[0-9a-f]{40}|ci-[0-9a-f]{40}-[1-9][0-9]*-[1-9][0-9]*)(?![\s\S])/u,
  [OPENCODE]: /^(?:sha-[0-9a-f]{40}|input-[0-9a-f]{64})(?![\s\S])/u,
};
const promotedTag = /^promoted-[0-9a-f]{40}(?![\s\S])/u;

export function versionPath(packageName) {
  check([...releasePackages, CACHE].includes(packageName), 'Unexpected package name');
  return `users/${OWNER}/packages/container/${packageName}/versions`;
}

export function parseVersion(version) {
  const { id, name, metadata, created_at: timestamp } = version;
  check(Number.isSafeInteger(id) && id > 0 && typeof name === 'string' && DIGEST.test(name),
    'Unexpected GHCR version metadata');
  check(metadata?.package_type === 'container', 'Unexpected GitHub Packages version type');
  const tags = metadata.container?.tags;
  check(Array.isArray(tags) && tags.every(tag => typeof tag === 'string' && tag.length > 0), 'Invalid GHCR tags');
  const match = typeof timestamp === 'string' &&
    /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.(\d{1,6}))?(?:Z|[+-]\d{2}:\d{2})(?![\s\S])/u.exec(timestamp);
  check(match, 'Package version timestamp is invalid or has no timezone');
  const date = new Date(`${match[1]}T00:00:00Z`);
  const created = Date.parse(timestamp);
  check(Number.isFinite(created) && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === match[1],
    'Invalid package version timestamp');
  const subMillisecond = Number(match[2]?.padEnd(6, '0').slice(3) ?? 0) / 1000;
  return [id, name, [...tags].sort(), created + subMillisecond];
}

export function onlyManaged(tags, packageName) {
  return tags.length > 0 && tags.every(tag => managedTags[packageName].test(tag));
}

export function retentionFingerprint(digest) {
  return createHash('sha256').update(retentionFingerprintDomain, 'ascii').update(digest, 'ascii').digest('hex');
}

export function requestProductionSnapshot(url, { timeout, maxBytes, headers }) {
  return new Promise((resolve, reject) => {
    // У одноразового агента нет proxyEnv и учётных данных. get не следует за редиректом.
    const request = get(url, { agent: false, headers, signal: AbortSignal.timeout(timeout) }, response => {
      const chunks = [];
      let bytes = 0;
      const finish = () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks, bytes) });
      response.on('data', chunk => {
        const part = chunk.subarray(0, maxBytes - bytes);
        chunks.push(part);
        bytes += part.length;
        if (bytes === maxBytes) {
          finish();
          response.destroy();
        }
      });
      response.on('end', finish);
      response.on('error', reject);
    });
    request.on('error', reject);
  });
}

export async function productionFingerprints(registry, now) {
  try {
    const { status, headers, body } = await registry.request(PRODUCTION_RETENTION_URL, {
      timeout: 5000,
      maxBytes: snapshotBytes + 1,
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
    });
    const contentType = headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
    const cacheControl = headers['cache-control']?.toLowerCase().split(',').map(directive => directive.trim());
    check(status === 200 && contentType === 'application/json' && cacheControl?.includes('no-store'),
      'Unexpected production retention response');
    const lastModified = headers['last-modified'];
    const modified = Date.parse(lastModified);
    const age = now - modified;
    check(new Date(modified).toUTCString() === lastModified && age >= -60_000 && age <= productionRetentionMaxAge,
      'Stale production retention snapshot');
    check(Buffer.isBuffer(body) && body.length <= snapshotBytes, 'Oversized production retention snapshot');
    const raw = jsonText(body);
    const value = parseJson(raw, ['version']);
    check(value && Object.hasOwn(value, 'fingerprints') && Object.keys(value).length === 2 && value.version === 1,
      'Unknown production retention format');
    // У допустимого документа два ключа, без вложенных объектов. JSON.parse сам теряет повторы.
    const fields = raw.match(/"(?:\\.|[^"\\])*"(?=[ \t\r\n]*:)/gs);
    check(fields?.length === 2, 'Duplicate production retention fields');
    const pins = value.fingerprints;
    check(Array.isArray(pins) && pins.length >= 1 && pins.length <= 3 &&
      pins.every(pin => typeof pin === 'string' && retentionFingerprintPattern.test(pin)) &&
      new Set(pins).size === pins.length, 'Invalid production retention fingerprints');
    return [pins, modified + productionRetentionMaxAge];
  } catch {
    return null;
  }
}

export function planRetention(snapshot, stableDigest, now, releaseReader, accepted) {
  const cutoff = now - gracePeriod;
  const releaseVersions = snapshot[RELEASE];
  const stableRows = releaseVersions.filter(row => row[2].includes('stable'));
  check(stableRows.length === 1 && stableRows[0][1] === stableDigest,
    'GHCR inventory does not agree with the stable release pointer');

  const audit = new Map();
  for (const [, digest, tags] of releaseVersions) {
    if (tags.length === 0) continue;
    const payload = releaseReader(digest);
    check(tags.includes(`sha-${payload.revision}`), `Missing immutable revision tag for release ${digest}`);
    const archiveMarkers = tags.filter(tag => promotedTag.test(tag));
    check(archiveMarkers.length === 0 || isDeepStrictEqual(archiveMarkers, [`promoted-${payload.revision}`]),
      `Archive marker does not match release ${digest}`);
    audit.set(digest, payload);
  }
  const knownDigests = new Set(releaseVersions.map(row => row[1]));
  const acceptedDigests = new Set(accepted);
  check(acceptedDigests.size >= 1 && acceptedDigests.size <= 3 && [...acceptedDigests].every(digest => knownDigests.has(digest)),
    'Production acceptance window does not match the release inventory');
  const protectedDigests = new Set([stableDigest, ...acceptedDigests]);
  const expired = { [RELEASE]: [], [WEB]: [], [OPENCODE]: [] };
  const referenced = { [WEB]: new Set(), [OPENCODE]: new Set() };
  const supersededImages = { [WEB]: new Set(), [OPENCODE]: new Set() };
  function rememberPair(images, payload) {
    images[WEB].add(payload.web.split('@', 2)[1]);
    images[OPENCODE].add(payload.opencode.split('@', 2)[1]);
  }

  for (const row of releaseVersions) {
    const [, digest, tags, created] = row;
    const superseded = tags.some(tag => promotedTag.test(tag));
    if (!protectedDigests.has(digest) && onlyManaged(tags, RELEASE) && (superseded || created <= cutoff)) {
      expired[RELEASE].push(row);
      if (superseded) rememberPair(supersededImages, audit.get(digest));
    } else {
      // Выпуск без тегов может оставаться закреплённым за пределами этого workflow.
      rememberPair(referenced, audit.get(digest) ?? releaseReader(digest));
    }
  }
  for (const packageName of [WEB, OPENCODE]) {
    const inventory = new Set(snapshot[packageName].map(row => row[1]));
    check([...referenced[packageName]].every(digest => inventory.has(digest)),
      `Registry inventory is missing images referenced by retained releases: ${packageName}`);
    for (const row of snapshot[packageName]) {
      const [, digest, tags, created] = row;
      if (!referenced[packageName].has(digest) && onlyManaged(tags, packageName) &&
          (supersededImages[packageName].has(digest) || created <= cutoff)) expired[packageName].push(row);
    }
  }
  return [expired, referenced];
}

function retentionWindowIsFresh(registry, validUntil) {
  if (Number.isFinite(validUntil) && registry.now() <= validUntil) return true;
  registry.log('Production acceptance window expired during the audit. Retention skipped the remaining deletions.');
  return false;
}

export async function cleanup(registry, apply, expectedRevision = null, { acceptedRevision = null } = {}) {
  registry.requireTrustedRef();
  if (acceptedRevision !== null) {
    if (!REVISION.test(acceptedRevision)) {
      registry.log('Production acceptance notification has no valid full revision. Retention skipped all deletions.');
      return null;
    }
    check(expectedRevision === null, 'Expected revision and production acceptance revision cannot both be supplied');
    expectedRevision = acceptedRevision;
  }
  if (expectedRevision !== null) check(REVISION.test(expectedRevision), 'Invalid release revision for retention');
  const stable = registry.resolve(RELEASE, 'stable', true);
  if (stable === null) {
    registry.log('No stable OCI release exists yet. Retention did not remove any versions.');
    return null;
  }
  if (expectedRevision !== null) {
    const { revision } = registry.readRelease(stable);
    if (revision !== expectedRevision) {
      registry.log(`Stable points to ${revision}. Skipping retention for completed run ${expectedRevision}.`);
      return null;
    }
    check(registry.resolve(RELEASE, `sha-${expectedRevision}`) === stable,
      "Stable does not match the completed run's immutable release");
  }
  const checkedAt = registry.now();
  const window = await registry.productionFingerprints(checkedAt);
  if (window === null) {
    registry.log('Production acceptance window is unavailable or stale. Retention skipped all deletions.');
    return null;
  }
  const [fingerprints, validUntil] = window;
  if (acceptedRevision !== null && retentionFingerprint(stable) !== fingerprints[0]) {
    registry.log('The stable release is not the current CT acceptance. Retention skipped all deletions.');
    return null;
  }
  const snapshot = Object.fromEntries(releasePackages.map(packageName => [packageName, registry.versions(packageName)]));
  const accepted = new Set(snapshot[RELEASE].map(row => row[1]).filter(digest => fingerprints.includes(retentionFingerprint(digest))));
  if (accepted.size !== fingerprints.length) {
    registry.log('A production acceptance pin is missing from the active registry. Retention skipped all deletions.');
    return null;
  }
  const [plan, referenced] = registry.planRetention(snapshot, stable, checkedAt, digest => registry.readRelease(digest), accepted);
  for (const [packageName, digests] of Object.entries(referenced)) {
    for (const digest of [...digests].sort()) {
      check(registry.resolve(packageName, digest) === digest, `Unreadable image referenced by a retained release: ${packageName}`);
    }
  }
  check(registry.resolve(RELEASE, 'stable') === stable, 'Stable changed during the retention audit');
  const rows = ['## GHCR release retention', '', `Stable digest ${stable}`,
    `Production releases pinned: ${accepted.size}`, '', '| Package | Version | Manifest | Layer bytes |',
    '| --- | ---: | --- | ---: |'];
  for (const [packageName, candidates] of Object.entries(plan)) {
    for (const [id, digest] of candidates) {
      const manifest = registry.manifestBytes(packageName, digest);
      const mediaTypes = packageName === RELEASE ? [IMAGE_TYPE] : [IMAGE_TYPE, DOCKER_IMAGE_TYPE];
      check(mediaTypes.includes(manifest.mediaType), `Unknown media type for ${packageName} ${digest}`);
      const size = manifest.layers.reduce((size, layer) => size + BigInt(layer.size), 0n);
      rows.push(`| ${packageName} | ${id} | ${digest} | ${size} |`);
    }
  }
  const count = Object.values(plan).reduce((sum, candidates) => sum + candidates.length, 0);
  rows.push('', `${apply ? 'Apply' : 'Dry run'}: ${count} eligible versions.`,
    'Layer sizes are manifest sizes. GHCR may share layers across retained images.');
  registry.annotateSummary(rows);

  const audit = { stable, validUntil };
  if (!apply || count === 0) return audit;
  check(Object.entries(snapshot).every(([packageName, inventory]) => isDeepStrictEqual(registry.versions(packageName), inventory)),
    'Registry inventory changed during the retention audit');
  for (const [packageName, candidates] of Object.entries(plan)) {
    if (packageName !== RELEASE && candidates.length > 0) {
      const expiredReleases = new Set(plan[RELEASE].map(row => row[0]));
      const expected = snapshot[RELEASE].filter(row => !expiredReleases.has(row[0]));
      check(isDeepStrictEqual(registry.versions(RELEASE), expected), 'Release inventory changed before dependent image cleanup');
    }
    for (const candidate of candidates) {
      const [id, digest] = candidate;
      const path = `${versionPath(packageName)}/${id}`;
      const current = parseVersion(parseJson(registry.github(path), ['id']));
      check(isDeepStrictEqual(current, candidate), `Package version ${id} changed after the audit`);
      check(registry.resolve(RELEASE, 'stable') === stable, 'Stable changed before a version deletion');
      if (!retentionWindowIsFresh(registry, validUntil)) return null;
      registry.github('--method', 'DELETE', path);
      registry.log(`Deleted ${packageName} ${id} ${digest}`);
    }
  }
  return audit;
}

export function cleanupBuildCache(registry, apply, audit = null) {
  registry.requireTrustedRef();
  if (apply && audit === null) return;
  const active = registry.resolve(CACHE, 'web', true);
  if (active === null) {
    registry.log('No private BuildKit cache is available.');
    return;
  }
  const inventory = registry.versions(CACHE);
  const tagged = inventory.filter(row => row[2].includes('web')).map(row => row[1]);
  check(isDeepStrictEqual(tagged, [active]), 'BuildKit cache inventory does not match its active tag');
  const cutoff = registry.now() - gracePeriod;
  const candidates = [];
  for (const row of inventory) {
    const [, digest, tags, created] = row;
    if (tags.length || digest === active || created > cutoff) continue;
    const manifest = registry.manifestBytes(CACHE, digest);
    if (manifest.mediaType === IMAGE_TYPE && manifest.config?.mediaType === BUILDKIT_CACHE_TYPE) {
      candidates.push([row, manifest.layers.reduce((size, layer) => size + BigInt(layer.size), 0n)]);
    }
  }
  registry.annotateSummary([
    '## Private BuildKit cache', `Active web cache ${active}`,
    `${apply ? 'Apply' : 'Dry run'}: ${candidates.length} expired untagged cache manifests.`,
    ...candidates.map(([[id, digest], bytes]) => `- Version ${id} ${digest}, ${bytes} layer bytes`),
  ]);
  if (!apply) return;
  for (const [candidate] of candidates) {
    const [id, digest] = candidate;
    check(registry.resolve(CACHE, 'web') === active, 'Active BuildKit cache changed during cleanup');
    const path = `${versionPath(CACHE)}/${id}`;
    check(isDeepStrictEqual(parseVersion(parseJson(registry.github(path), ['id'])), candidate),
      'BuildKit cache version changed after the audit');
    check(registry.resolve(RELEASE, 'stable') === audit.stable, 'Stable changed before a cache version deletion');
    if (!retentionWindowIsFresh(registry, audit.validUntil)) return;
    registry.github('--method', 'DELETE', path);
    registry.log(`Deleted ${CACHE} ${id} ${digest}`);
  }
}
