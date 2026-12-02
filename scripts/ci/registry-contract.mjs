import { createHash } from 'node:crypto';

export const OWNER = 'BelarusNoob';
export const REPOSITORY = `${OWNER}/pero-cad`;
export const SOURCE = `https://github.com/${REPOSITORY}`;
export const REGISTRY = `ghcr.io/${OWNER.toLowerCase()}`;
export const WEB = 'pero-cad-web';
export const OPENCODE = 'pero-cad-opencode';
export const RELEASE = 'pero-cad-release';
export const CACHE = 'pero-cad-buildcache';

export const CHANNELS = {
  production: { branch: 'main', web: WEB, opencode: OPENCODE, release: RELEASE, pointer: 'stable' },
  staging: {
    branch: 'staging',
    web: 'pero-cad-staging-web',
    opencode: 'pero-cad-staging-opencode',
    release: 'pero-cad-staging-release',
    pointer: 'staging',
  },
};

export const PLATFORM = 'linux/amd64';
const [platformOS, platformArchitecture] = PLATFORM.split('/');
export const ARTIFACT_TYPE = 'application/vnd.pero.cad.release.v1+json';
export const IMAGE_TYPE = 'application/vnd.oci.image.manifest.v1+json';
export const DOCKER_IMAGE_TYPE = 'application/vnd.docker.distribution.manifest.v2+json';
export const BUILDKIT_CACHE_TYPE = 'application/vnd.buildkit.cacheconfig.v0';
export const OPENCODE_INPUTS_LABEL = 'io.pero.cad.opencode-inputs';

// Обычный $ в JavaScript допускает перевод строки в конце значения.
export const REVISION = /^[0-9a-f]{40}(?![\s\S])/u;
export const DIGEST = /^sha256:[0-9a-f]{64}(?![\s\S])/u;
export const RUN_NUMBER = /^[1-9][0-9]*(?![\s\S])/u;
export const STAGED_TAG = /^ci-([0-9a-f]{40})-([1-9][0-9]*)-([1-9][0-9]*)(?![\s\S])/u;

export function check(condition, message) {
  if (!condition) throw new Error(message);
}

export function sha256(data) {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

export function registryRef(packageName, tagOrDigest) {
  return `${REGISTRY}/${packageName}${DIGEST.test(tagOrDigest) ? '@' : ':'}${tagOrDigest}`;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

export function jsonText(raw) {
  return typeof raw === 'string' ? raw : utf8.decode(raw);
}

export function parseJson(raw, integerFields = []) {
  const text = jsonText(raw);
  if (integerFields.length === 0) return JSON.parse(text);
  return JSON.parse(text, (name, value, context) => {
    if (typeof value === 'number' && integerFields.includes(name)) {
      check(Number.isSafeInteger(value) && /^-?(?:0|[1-9][0-9]*)$/u.test(context.source),
        `Invalid integer field ${name}`);
    }
    return value;
  });
}

export function descriptorDigest(descriptor) {
  const digest = descriptor?.digest;
  check(typeof digest === 'string' && DIGEST.test(digest), 'Invalid OCI descriptor digest');
  check(Number.isSafeInteger(descriptor.size) && descriptor.size >= 0, 'Invalid OCI descriptor size');
  return digest;
}

export function imageLabels(config, revision = null, inputs = null) {
  check(config?.os === platformOS && config?.architecture === platformArchitecture, 'Unexpected image platform');
  const labels = config.config?.Labels;
  check(labels?.['org.opencontainers.image.source'] === SOURCE, 'Unexpected image source repository');
  const builtRevision = labels['org.opencontainers.image.revision'];
  check(typeof builtRevision === 'string' && REVISION.test(builtRevision), 'Missing immutable source revision on image');
  if (revision !== null) check(builtRevision === revision, 'Image was built from another revision');
  if (inputs !== null) check(labels[OPENCODE_INPUTS_LABEL] === inputs, 'OpenCode build inputs do not match');
  return builtRevision;
}
