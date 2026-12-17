import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const deployment = new URL('./', import.meta.url);

test('Инсталлятор и systemd запускают staging watcher из закреплённого Node', () => {
  const service = readFileSync(new URL('pero-cad-staging-watch.service', deployment), 'utf8');
  assert.match(service, /ExecStart=\/opt\/pero-cad-staging\/runtime\/node-v22\.23\.5\/bin\/node \/opt\/pero-cad-staging\/deploy\/staging-watch\.mjs/u);
  const installer = readFileSync(new URL('install-staging.sh', deployment), 'utf8');
  for (const name of ['staging-watch.mjs', 'watch-contract.mjs', 'watch-runtime.mjs', 'watch-acceptance.mjs']) {
    assert.ok(installer.includes(name), 'Отсутствует ' + name);
  }
  assert.doesNotMatch(installer, /\b(?:staging_watch|watch)\.py\b/u);
});

test('Подключает фирменные шрифты из отдельного каталога staging только для чтения', () => {
  const installer = readFileSync(new URL('install-staging.sh', deployment), 'utf8');
  const compose = readFileSync(new URL('staging.compose.yaml', deployment), 'utf8');
  assert.match(installer, /install -d -m 750 -o root -g 1000 "\$root\/brand-fonts"/u);
  assert.match(compose, /^      BAZIS_WEB_BRAND_FONTS_ROOT: \/run\/pero-brand-fonts\s*$/mu);
  assert.match(compose, /^      - \.\/brand-fonts:\/run\/pero-brand-fonts:ro\s*$/mu);
});

test('Открывает для чтения только каталог обезличенного индекса на стенде CAD', () => {
  const compose = readFileSync(new URL('staging.compose.yaml', deployment), 'utf8');
  assert.ok(compose.includes('./knowledge:/run/pero-knowledge:ro'));
  assert.ok(compose.includes('PERO_CONSTRUCTION_INDEX: /run/pero-knowledge/index.json'));
  assert.ok(!readFileSync(new URL('compose.yaml', deployment), 'utf8').includes('pero-knowledge'));
});

test('Оба домена сжимают выдачу GLB и ZIP назначения в полных GET-ответах', () => {
  for (const name of ['edge.Caddyfile', 'staging-edge.Caddyfile']) {
    const config = readFileSync(new URL(name, deployment), 'utf8');
    const route = /@cad_transfer\s*\{([^}]+)\}/u.exec(config)?.[1] ?? '';
    assert.match(route, /^\s*method GET\s*$/mu, name);
    assert.match(route, /^\s*not header Range \*\s*$/mu, name);
    assert.ok(route.split(/\r?\n/u).some(line => line.trim() ===
      'path_regexp ^/api/web/(.+/glb|assembly/assignments/[^/]+/revisions/[^/]+/offline)$'), name);
    const responses = /encode @cad_transfer zstd gzip\s*\{\s*match\s*\{([^}]+)\}/u.exec(config)?.[1] ?? '';
    assert.match(responses, /^\s*status 200\s*$/mu, name);
    assert.deepEqual([...responses.matchAll(/^\s*header Content-Type (\S+)\s*$/gmu)].map(item => item[1]),
      ['model/gltf-binary*', 'application/zip*'], name);
  }
});
