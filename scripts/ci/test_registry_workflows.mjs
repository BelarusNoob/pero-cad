import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const workflows = {
  website: ['load', 'stage-web'],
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

test('Защищает отдельный кэш BuildKit для staging условиями доверенного запуска', async () => {
  const source = await readFile(new URL('../../.github/workflows/website.yml', import.meta.url), 'utf8');
  const steps = source.split(/^      - /mu).slice(1);
  const step = id => steps.find(part => new RegExp(`^(?: {8})?id: ${id}$`, 'mu').test(part));
  const stagingCache = step('staging_cache');
  assert.ok(stagingCache, 'В workflow отсутствует отдельный кэш staging');
  const guard = /^        if: (.+)$/mu;
  assert.equal(guard.exec(stagingCache)?.[1],
    "inputs.stage && inputs.channel == 'staging' && github.event_name == 'push' && github.repository == 'BelarusNoob/pero-cad' && github.ref == 'refs/heads/staging'");
  assert.equal(guard.exec(stagingCache)?.[1], guard.exec(step('staging_registry'))?.[1]);
  assert.doesNotMatch(stagingCache, /github\.token|secrets\.|docker .+login|ghcr\.io|GITHUB_ENV/u);

  assert.match(stagingCache, /read=type=gha,version=2,scope=pero-cad-staging-web-linux-amd64-v1,timeout=20s/u);
  assert.match(stagingCache, /write=type=gha,version=2,scope=pero-cad-staging-web-linux-amd64-v1,mode=max,timeout=60s,ignore-error=true/u);
  const production = step('registry');
  assert.match(production, /inputs.channel == 'production'.*github.ref == 'refs\/heads\/main'/u);
  assert.match(production, /ref=ghcr\.io\/belarusnoob\/pero-cad-buildcache:web/u);

  const build = steps.find(part => /uses: docker\/build-push-action@/u.test(part));
  assert.ok(build);
  assert.match(build, /cache-from: \$\{\{ steps\.registry\.outputs\.read \|\| steps\.staging_cache\.outputs\.read \}\}/u);
  assert.match(build, /cache-to: \$\{\{ steps\.registry\.outputs\.write \|\| steps\.staging_cache\.outputs\.write \}\}/u);
  const browser = steps.find(part => /bash scripts\/ci\/run-web-acceptance\.sh\b/u.test(part));
  const ordered = [stagingCache, build, step('load'), browser, step('staging_registry'), step('stage')].map(part => steps.indexOf(part));
  assert.ok(ordered.every((index, i) => index >= 0 && (i === 0 || ordered[i - 1] < index)),
    'Загрузка, приёмка и публикация должны следовать за сборкой в исходном порядке');
  assert.match(step('stage'), /^        if: steps\.registry\.outcome == 'success' \|\| steps\.staging_registry\.outcome == 'success'$/mu);
});

const entrypoint = fileURLToPath(new URL('./registry.mjs', import.meta.url));

function invokeRegistry(...args) {
  return spawnSync(process.execPath, [entrypoint, ...args], { encoding: 'utf8', env: { PATH: '' } });
}

test('Справка CLI перечисляет пять перенесённых операций', () => {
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
