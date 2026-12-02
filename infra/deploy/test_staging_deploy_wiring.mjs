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
