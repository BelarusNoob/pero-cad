import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const workflows = {
  website: ['prepare-web', 'pull-web'],
  'website-pull-request': ['load'],
  publish: ['load', 'probe-sidecar', 'publish'],
  retention: ['cleanup'],
};

for (const [workflow, expected] of Object.entries(workflows)) {
  test(`Запускает команды реестра ${workflow} через Node.js`, async () => {
    const source = await readFile(new URL(`../../.github/workflows/${workflow}.yml`, import.meta.url), 'utf8');
    const operations = [...source.matchAll(/\bnode\s+scripts\/ci\/registry\.mjs\s+([a-z-]+)\b/gu)];
    assert.deepEqual(operations.map(([, operation]) => operation).sort(), expected);
    assert.doesNotMatch(source, /\bpython\b[^\r\n]*\bscripts\/ci\/registry\.py\b/u);
  });
}

const entrypoint = fileURLToPath(new URL('./registry.mjs', import.meta.url));

function invokeRegistry(...args) {
  return spawnSync(process.execPath, [entrypoint, ...args], { encoding: 'utf8', env: { PATH: '' } });
}

test('Справка CLI перечисляет операции рабочих процессов', () => {
  const result = invokeRegistry('--help');
  assert.equal(result.status, 0, result.stderr);
  for (const command of new Set(Object.values(workflows).flat())) {
    assert.match(result.stdout, new RegExp(`\\b${command}\\b`, 'u'));
  }
});

test('Запрещает совместно указывать две причины для очистки реестра', () => {
  const revision = 'a'.repeat(40);
  const result = invokeRegistry('cleanup', '--apply', '--expected-revision', revision, '--accepted-revision', revision);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /expected-revision/u);
  assert.match(result.stderr, /accepted-revision/u);
});
