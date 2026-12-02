import { spawnSync } from 'node:child_process';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { check, descriptorDigest, IMAGE_TYPE, parseJson, sha256 } from './registry-contract.mjs';

const maxMetadataBytes = 1_000_000;
const gnuRegularEntry = /^-\S{9}\s+-?\d+\/-?\d+\s+(\d+)\s+\S+\s+\S+\s+(.+)$/u;
const bsdRegularEntry = /^-\S{9}\+?\s+\d+\s+-?\d+\s+-?\d+\s+(\d+)\s+\S+\s+\d+\s+\S+\s+(.+)$/u;
const compressionFlags = [
  [Buffer.from('1f8b', 'hex'), '-z'],
  [Buffer.from('BZh'), '-j'],
  [Buffer.from('fd377a585a00', 'hex'), '-J'],
];

function tar(path, args, name) {
  const file = openSync(path, 'r');
  try {
    check(fstatSync(file).isFile(), 'Expected a local OCI archive file');
    // GNU tar при чтении stdin требует указать формат сжатия. Зондирование не двигает позицию файла.
    const header = Buffer.alloc(6);
    const length = readSync(file, header, 0, header.length, 0);
    const format = compressionFlags.find(([signature]) =>
      length >= signature.length && header.subarray(0, signature.length).equals(signature));
    const result = spawnSync('tar', format ? [format[1], ...args] : args, {
      env: { ...process.env, LC_ALL: 'C', TAR_OPTIONS: '' },
      maxBuffer: maxMetadataBytes + 1,
      stdio: [file, 'pipe', 'pipe'],
      timeout: 900_000,
      windowsHide: true,
    });
    if (result.error) throw new Error(`Could not read OCI archive member ${name}: ${result.error.message}`);
    check(result.status === 0, `Could not read OCI archive member ${name}: ${result.stderr.toString().trim().slice(-3000)}`);
    return result.stdout;
  } finally {
    closeSync(file);
  }
}

function readMember(path, name) {
  // Читаем только метаданные и выводим нужный файл в stdout. GNU tar на CI и bsdtar
  // на Windows показывают разные поля владельца, обе формы содержат тип и размер.
  const listing = tar(path, ['--numeric-owner', '-tvf', '-', '--', name], name).toString().trimEnd();
  const entry = gnuRegularEntry.exec(listing) ?? bsdRegularEntry.exec(listing);
  const size = entry ? Number(entry[1]) : NaN;
  check(entry?.[2] === name && Number.isSafeInteger(size) && size <= maxMetadataBytes,
    `Invalid OCI archive file ${name}`);
  const bytes = tar(path, ['-xOf', '-', '--', name], name);
  check(bytes.length === size, `Invalid OCI archive file ${name}`);
  return bytes;
}

export function inspectArchive(path) {
  function blob(descriptor, integerFields = []) {
    const digest = descriptorDigest(descriptor);
    const raw = readMember(path, `blobs/sha256/${digest.slice('sha256:'.length)}`);
    check(raw.length === descriptor.size && sha256(raw) === digest, 'OCI archive blob mismatch');
    return parseJson(raw, integerFields);
  }

  const index = parseJson(readMember(path, 'index.json'), ['size']);
  check(Array.isArray(index?.manifests) && index.manifests.length === 1,
    'Expected a single linux/amd64 image in the OCI archive');
  const [descriptor] = index.manifests;
  check(descriptor?.mediaType === IMAGE_TYPE, 'Expected an OCI image, without an index or attestations');
  const manifest = blob(descriptor, ['size']);
  check(manifest?.mediaType === IMAGE_TYPE && !manifest.artifactType, 'Invalid OCI image manifest');
  const config = blob(manifest.config);
  return [descriptor.digest, manifest.config.digest, config];
}
