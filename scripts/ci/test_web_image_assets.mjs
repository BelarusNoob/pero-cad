import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);
const catalog = 'packages/web-model/assets';

test('Отделяет каталог от исходников и поставляет его связанным слоем OCI', () => {
  const dockerfile = readFileSync(new URL('infra/Dockerfile.web', root), 'utf8').replaceAll('\r\n', '\n');
  const source = dockerfile.split('FROM scratch AS sources\n')[1]?.split('\nFROM ')[0];
  const site = dockerfile.split(' AS site\n')[1]?.split('\nFROM ')[0];
  const runtime = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '));
  assert.match(source ?? '', /^COPY --exclude=web-model\/assets packages\/ \/source\/packages\/$/mu);
  assert.doesNotMatch(site ?? '', /web-model\/assets/u);
  assert.match(runtime, /^COPY --link packages\/web-model\/assets\/ \/app\/packages\/web-model\/assets\/$/mu);
});

const fingerprint = String.raw`
  const { createHash } = require('node:crypto');
  const { readdirSync, readFileSync } = require('node:fs');
  const { extname, join, relative, sep } = require('node:path');
  const root = process.argv[1];
  const paths = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/')).sort();
  const digest = createHash('sha256');
  const groups = new Set();
  let samples = 0;
  for (const path of paths) {
    const extension = extname(path);
    const group = path.split('/')[0] + '/' + extension;
    digest.update(path).update('\0');
    // Проверяем содержимое метаданных, основных текстур и образец каждого формата в каталоге.
    if (path.includes('/') && extension !== '.json' && groups.has(group)) continue;
    groups.add(group);
    digest.update(createHash('sha256').update(readFileSync(join(root, path))).digest());
    samples++;
  }
  console.log(JSON.stringify({ files: paths.length, samples, sha256: digest.digest('hex') }));
`;

function snapshot(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const image = process.env.PERO_CAD_RUNTIME_IMAGE;
test('Образ содержит исходный каталог по пути, который читает API', { skip: !image }, () => {
  const args = ['--input-type=commonjs', '-e', fingerprint];
  const source = snapshot(process.execPath, [...args, fileURLToPath(new URL(catalog, root))]);
  assert.ok(source.files > 0 && source.samples > 0);
  const installed = snapshot('docker', [
    'run', '--rm', '--pull', 'never', '--network', 'none', '--read-only',
    '--entrypoint', 'node', image, ...args, '/app/' + catalog,
  ]);
  assert.deepEqual(installed, source);
});
