import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const workflows = {
  website: ['prepare-web', 'web-target'],
  'website-pull-request': ['load'],
  publish: ['load', 'probe-sidecar', 'publish'],
  retention: ['cleanup'],
};

for (const [workflow, expected] of Object.entries(workflows)) {
  test(`Запускает команды реестра ${workflow} через Node.js`, async () => {
    const source = await readFile(new URL(`../../.github/workflows/${workflow}.yml`, import.meta.url), 'utf8');
    let commands = source;
    if (workflow === 'website-pull-request') {
      assert.match(source, /prepare-web-browser\.sh "[\x24]ACCEPTANCE_SUITE" --archive\b/u);
      const preparation = await readFile(new URL('./prepare-web-browser.sh', import.meta.url), 'utf8');
      const archive = /^load_web_archive\(\) \(\r?\n([\s\S]*?)^\)$/mu.exec(preparation)?.[1];
      assert.ok(archive, 'Загрузка архива PR должна идти через общую подготовку браузерного стека');
      commands += '\n' + archive;
    }
    const operations = [...commands.matchAll(/\bnode\s+scripts\/ci\/registry\.mjs\s+([a-z-]+)\b/gu)];
    assert.deepEqual(operations.map(([, operation]) => operation).sort(), expected);
    assert.doesNotMatch(commands, /\bpython\b[^\r\n]*\bscripts\/ci\/registry\.py\b/u);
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
    "inputs.channel == 'staging' && github.event_name == 'push' && github.repository == 'BelarusNoob/pero-cad' && github.ref == 'refs/heads/staging'");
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
  const ordered = [step('web_target'), stagingCache, build, step('prepare'), step('pull'), browser, step('accepted')]
    .map(part => steps.indexOf(part));
  assert.ok(ordered.every((index, i) => index >= 0 && (i === 0 || ordered[i - 1] < index)),
    'Кэш, сборка, передача кандидата и браузерная приёмка должны идти в проверенном порядке');
});

test('проверяет текущий коммит до входа в GHCR и передаёт образ без промежуточного архива', async () => {
  const source = await readFile(new URL('../../.github/workflows/website.yml', import.meta.url), 'utf8');
  const job = source.split(/^  browser_shards:/mu)[0];
  const validate = /node scripts\/ci\/registry\.mjs web-target "\$\(git rev-parse HEAD\)" --channel "\$CHANNEL"/u.exec(job);
  const login = /docker --config "\$config" login ghcr\.io/u.exec(job);
  const build = /uses: docker\/build-push-action@/u.exec(job);
  assert.ok(validate && login && build && validate.index < login.index && login.index < build.index,
    'Проверка доверенного коммита должна предшествовать первому входу в GHCR и сборке');
  assert.equal([...job.matchAll(/\bdocker\b[^\r\n]*\blogin\b/gu)].length, 1);
  assert.doesNotMatch(job, /continue-on-error|if: \$\{\{ always\(\) \}\}|type=oci|web\.oci\.tar|--archive/u);
  assert.match(job, /outputs: type=image,name=\$\{\{ steps\.web_target\.outputs\.repository \}\},push=true,push-by-digest=true,name-canonical=true,oci-mediatypes=true,rewrite-timestamp=true/u);
  assert.match(job, /platforms: linux\/amd64\s+outputs: [^\r\n]+\s+provenance: false\s+sbom: false/u);
  assert.match(job, /SOURCE_DATE_EPOCH=0/u);
  assert.match(job, /install-registry-tools\.sh --oras-only/u);
  assert.match(job, /BUILT_WEB_DIGEST: \$\{\{ steps\.build\.outputs\.digest \}\}\s+run: \|\s+node scripts\/ci\/registry\.mjs prepare-web "\$GITHUB_SHA" --channel "\$CHANNEL" --digest "\$BUILT_WEB_DIGEST"/u);
});

test('Отключает удаление билдера только при сборке OCI на GitHub-hosted Ubuntu', async () => {
  const source = (await readFile(new URL('../../.github/workflows/website.yml', import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
  const image = source.split(/^  image:$/mu)[1]?.split(/^  [\w-]+:$/mu)[0] ?? '';
  assert.match(image, /^    runs-on: ubuntu-24\.04$/mu);

  const buildx = image.split(/^      - /mu).find(step => /^uses: docker\/setup-buildx-action@[a-f0-9]{40}\b/u.test(step));
  const inputs = buildx?.split(/^        with:\n/mu)[1]?.split(/^        \S/mu)[0] ?? '';
  assert.match(inputs, /^          cleanup: false$/mu, 'В параметрах Buildx для OCI должна быть явная настройка cleanup: false');
  assert.equal((source.match(/^ +cleanup:.*$/gmu) ?? []).length, 1, 'Настройка cleanup относится только к сборке OCI');
});


test('Устанавливает Skopeo только при отсутствии проверенного OpenCode', async () => {
  const source = await readFile(new URL('../../.github/workflows/publish.yml', import.meta.url), 'utf8');
  const steps = source.split(/^      - /mu).slice(1);
  const oras = steps.find(step => /run: bash scripts\/ci\/install-registry-tools\.sh --oras-only$/mu.test(step));
  const probe = steps.find(step => /registry\.mjs probe-sidecar\b/u.test(step));
  const skopeo = steps.find(step => /run: bash scripts\/ci\/install-registry-tools\.sh$/mu.test(step));
  const load = steps.find(step => /registry\.mjs load\b/u.test(step));
  assert.ok(oras, 'Для проверки существующего образа нужен только ORAS');
  assert.ok(probe && skopeo && load, 'Отсутствует этап публикации новой версии OpenCode');
  const sequence = [oras, probe, skopeo, load].map(step => steps.indexOf(step));
  assert.ok(sequence.every((index, i) => i === 0 || sequence[i - 1] < index));
  const guard = /^        if: (.+)$/mu;
  assert.equal(guard.exec(skopeo)?.[1], guard.exec(load)?.[1]);
  assert.match(guard.exec(skopeo)?.[1] ?? '', /sidecar\.outputs\.digest == ''/u);
  assert.doesNotMatch(source, /install-registry-tools\.sh --oras$/mu);
});

const entrypoint = fileURLToPath(new URL('./registry.mjs', import.meta.url));

test('Отделяет сборку зависимостей конвертера SKP от его исходников', async () => {
  const dockerfile = (await readFile(new URL('../../infra/Dockerfile.web', import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
  const dependencies = dockerfile.split(' AS skp-dependencies\n')[1]?.split('\nFROM ')[0] ?? '';
  const converter = dockerfile.split('FROM skp-dependencies AS skp\n')[1]?.split('\nFROM ')[0] ?? '';
  assert.match(dependencies, /^COPY crates\/skp-import\/Cargo\.toml crates\/skp-import\/Cargo\.lock \.\/$/mu);
  assert.match(dependencies, /^COPY crates\/skp-import\/skpwright\/ \.\/skpwright\/$/mu);
  assert.equal(dependencies.match(/^COPY /gmu)?.length, 2);
  assert.ok(dependencies.indexOf('COPY crates/skp-import/skpwright/') < dependencies.indexOf('cargo vendor'));
  assert.match(dependencies, /src\/main\.rs[\s\S]*src\/lib\.rs[\s\S]*cargo vendor --locked vendor[\s\S]*cargo build --release --offline --locked/u);
  assert.match(converter, /^COPY crates\/skp-import\/src\/ \.\/src\/$/mu);
  assert.match(converter, /touch src\/main\.rs src\/lib\.rs && cargo build --release --offline --locked/u);
  assert.doesNotMatch(converter, /cargo vendor/u);
  assert.match(converter, /-cf \/out\/pero-skp-import-source\.tar Cargo\.toml Cargo\.lock LICENSE NOTICE\.md README\.md src \.cargo\/config\.toml vendor skpwright[\s\S]*gzip -n/u);
});

function invokeRegistry(...args) {
  return spawnSync(process.execPath, [entrypoint, ...args], { encoding: 'utf8', env: { PATH: '' } });
}

test('Справка CLI перечисляет операции рабочих процессов', () => {
  const result = invokeRegistry('--help');
  assert.equal(result.status, 0, result.stderr);
  for (const command of new Set([...Object.values(workflows).flat(), 'pull-web'])) {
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
