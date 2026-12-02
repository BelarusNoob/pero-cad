#!/usr/bin/env node
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { check, createRegistry, DIGEST, OPENCODE, registryRef, RELEASE, REPOSITORY, WEB } from './registry.mjs';
import { parseJson } from './registry-contract.mjs';

export const LEGACY = Object.freeze([
  {
    revision: 'bcacb0e37c582fb274559a7f8bc2b4246e4de77d', run: 45463228440, artifact: 14954041956,
    zipDigest: 'sha256:3a48c3972a2a95b7f8334dc1deefccc6fbc839c8367ba4dd0b07fbf19471e078',
    browser: 138691174869, publisher: 138694909778,
    webDigest: 'sha256:171ded2430c3ae01fb0fd48cb86d3493b80ec2165262b03bd67c25fc6df7c418',
    releaseDigest: 'sha256:1409e0b23563ff7009c93bb44c54f1112e8e1c6476f4f10207861382d866e80e',
  },
  {
    revision: 'f56ac6aac95d13e0b52d66b83d66e77fb6b61c65', run: 45465867114, artifact: 14954098538,
    zipDigest: 'sha256:da0cc8dfd2aa95cef471ea5401951d999a6f31f7e89e7f1a98f28d4d23e08cdd',
    browser: 138700478925, publisher: 138703346529,
    webDigest: 'sha256:de8cbb2578bcb6f0357a3447f6c10ba19fbbf96fc728d8858b723cf25c809a10',
    releaseDigest: 'sha256:71ef23a95b67b9a1900fbb4a4dc6d2e9c7a5a928f66329db8820e48401e93124',
  },
].map(entry => Object.freeze({ ...entry, name: `verified-web-${entry.revision}` })));

const api = `repos/${REPOSITORY}/actions`;

function successful(resource) {
  return resource?.status === 'completed' && resource?.conclusion === 'success';
}

export function createLegacyMigration({ env = process.env, registry = createRegistry({ env }) } = {}) {
  const migration = { removeCopy, run };

  function metadata(path) {
    return parseJson(registry.github(`${api}/${path}`), ['id', 'run_id', 'total_count', 'size_in_bytes']);
  }

  function originalArtifact(entry) {
    const inventory = metadata(`runs/${entry.run}/artifacts?per_page=100&name=${entry.name}`);
    const artifacts = inventory?.artifacts;
    const total = inventory?.total_count;
    check(Array.isArray(artifacts) && total === artifacts.length,
      `Incomplete Actions artifact inventory for run ${entry.run}`);
    check(artifacts.every(artifact => artifact && typeof artifact === 'object' && !Array.isArray(artifact)),
      `Invalid Actions artifact inventory for run ${entry.run}`);
    const matches = artifacts.filter(artifact => artifact.name === entry.name);
    if (matches.length === 0) return null;
    check(matches.length === 1, `Ambiguous artifact name in historical run ${entry.run}`);
    const [artifact] = matches;
    check(artifact.id === entry.artifact && artifact.digest === entry.zipDigest,
      `Actions artifact identity changed for run ${entry.run}`);
    check(Number.isSafeInteger(artifact.size_in_bytes) && artifact.size_in_bytes > 0, 'Invalid Actions artifact size');
    return artifact;
  }

  function verifyJob(runId, jobId, name, steps) {
    const job = metadata(`jobs/${jobId}`);
    check(job?.run_id === runId && job.name === name && successful(job), `Historical job ${jobId} was not successful`);
    for (const stepName of steps) {
      check(Array.isArray(job.steps) && job.steps.some(step => step?.name === stepName && successful(step)),
        `Historical job ${jobId} lacks a successful '${stepName}' step`);
    }
  }

  function publishedCopy(entry) {
    const historicalRun = metadata(`runs/${entry.run}`);
    check(historicalRun?.head_sha === entry.revision && historicalRun.head_branch === 'main' &&
      historicalRun.event === 'push' && historicalRun.path === '.github/workflows/ci.yml' && successful(historicalRun),
      `Run ${entry.run} was not a successful main push for the pinned revision`);
    verifyJob(entry.run, entry.browser, 'Browser acceptance on the web image', [
      'Exercise two distinct reference images in the actual browser',
      'Preserve the tested archive for the trusted publish job',
    ]);
    verifyJob(entry.run, entry.publisher, 'Publish the verified OCI pair', [
      'Retrieve the browser-tested archive', 'Publish immutable objects and advance stable',
    ]);
    // Закреплённые digest сверены с журналами именно этих задач. Для чтения
    // исторических метаданных доступны полномочия текущего workflow.
    const webRef = registryRef(WEB, entry.webDigest);
    const tag = `sha-${entry.revision}`;
    check(registry.resolve(RELEASE, tag) === entry.releaseDigest, `Immutable release changed for ${entry.revision}`);
    const release = registry.readRelease(entry.releaseDigest);
    check(release.revision === entry.revision && release.web === webRef,
      `GHCR release does not reference the browser image for ${entry.revision}`);
    check(registry.resolve(WEB, tag) === entry.webDigest, `Immutable web tag changed for ${entry.revision}`);
    registry.remoteImageLabels(WEB, entry.webDigest, { revision: entry.revision });
    const opencodeDigest = release.opencode.split('@', 2)[1];
    check(DIGEST.test(opencodeDigest) && registry.resolve(OPENCODE, opencodeDigest) === opencodeDigest, 'OpenCode image is unavailable');
    return entry.webDigest;
  }

  function removeCopy(entry) {
    check(LEGACY.includes(entry), 'Unknown pinned Actions artifact');
    const artifact = originalArtifact(entry);
    if (artifact === null) {
      registry.log(`Artifact ${entry.artifact} for run ${entry.run} is already absent.`);
      return;
    }
    const digest = publishedCopy(entry);
    const current = originalArtifact(entry);
    if (current === null) {
      registry.log(`Artifact ${entry.artifact} expired during the audit.`);
      return;
    }
    check(isDeepStrictEqual(current, artifact), `Artifact ${entry.artifact} changed during the audit`);
    registry.github('--method', 'DELETE', `${api}/artifacts/${entry.artifact}`);
    registry.log(`Deleted artifact ${entry.artifact} (${artifact.size_in_bytes} bytes) after GHCR verified ${digest}.`);
  }

  function run() {
    registry.requireTrustedRef();
    check(env.GITHUB_EVENT_NAME === 'push', 'Legacy Actions archive cleanup requires a trusted main push');
    const failures = [];
    for (const entry of LEGACY) {
      try {
        migration.removeCopy(entry);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push(`Preserved artifact ${entry.artifact}: ${message}`);
      }
    }
    if (failures.length > 0) throw new Error(failures.join('\n'));
  }

  return migration;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    createLegacyMigration().run();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
