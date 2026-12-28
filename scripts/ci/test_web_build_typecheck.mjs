import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const root = new URL('../../', import.meta.url);
const read = file => readFile(new URL(file, root), 'utf8');

test('Vite получает исходники согласования и все проекты из корневого tsconfig', async () => {
  const [dockerfile, ignore, config] = await Promise.all([
    'infra/Dockerfile.web', 'infra/Dockerfile.web.dockerignore', 'tsconfig.json',
  ].map(read));
  const sources = dockerfile.split(/FROM scratch AS sources\r?\n/u)[1]?.split('\nFROM ')[0];
  assert.ok(sources, 'Не найдена стадия подготовки исходников.');
  const rules = ignore.split(/\r?\n/u);
  assert.equal(rules[0], '**');
  assert.ok(!rules.includes('!scripts/**'), 'Весь каталог scripts попадает в контекст сборки.');
  const copies = sources.split(/\r?\n/u);
  const directories = new Set(JSON.parse(config).references.map(({ path }) => path.split('/')[0]));
  for (const directory of directories) {
    const input = directory === 'scripts' ? 'scripts/tsconfig.json' : directory + '/';
    const rule = input.endsWith('/') ? `!${input}**` : `!${input}`;
    assert.ok(rules.includes(`!${directory}/`) && rules.includes(rule), `В контексте сборки отсутствует ${input}`);
    assert.ok(copies.some(line => line.startsWith('COPY ') && line.endsWith(` ${input} /source/${directory}/`)),
      `На стадии sources отсутствует ${input}`);
  }
  assert.ok(rules.includes('!scripts/approval3d/**'));
  assert.ok(copies.includes('COPY scripts/approval3d/ /source/scripts/approval3d/'));
});

test('сборка CI использует Vite после выделенной обязательной проверки типов', async () => {
  const [dockerfile, checks, pushImage, pullRequestImage, stage, production, pullRequest] = await Promise.all([
    'infra/Dockerfile.web', '.github/workflows/checks.yml', '.github/workflows/website.yml',
    '.github/workflows/website-pull-request.yml', '.github/workflows/staging.yml',
    '.github/workflows/ci.yml', '.github/workflows/pull-request.yml',
  ].map(read));
  const site = dockerfile.split('FROM dependencies AS site\n')[1]?.split('\nFROM ')[0];
  assert.ok(site, 'Не найдена стадия сборки веб-приложения.');
  assert.match(site, /^ARG PERO_WEB_BUILD_TYPES=verify$/mu);
  assert.match(site, /verify\) npm run build --workspace @bazis\/web/u);
  assert.match(site, /checked-in-ci\) npm exec --offline --workspace @bazis\/web -- vite build/u);
  assert.equal(checks.match(/npm run typecheck --workspace @bazis\/web/gu)?.length, 1);
  for (const workflow of [pushImage, pullRequestImage]) {
    assert.match(workflow, /^\s+PERO_WEB_BUILD_TYPES=checked-in-ci$/mu);
    assert.match(workflow, /^\s+SOURCE_DATE_EPOCH=0$/mu);
  }
  for (const workflow of [stage, production]) {
    assert.match(workflow, /needs: \[checks, website\]/u);
    assert.match(workflow, /needs\.checks\.result == 'success' && needs\.website\.result == 'success'/u);
  }
  assert.match(pullRequest, /uses: \.\/\.github\/workflows\/checks\.yml/u);
  assert.match(pullRequest, /uses: \.\/\.github\/workflows\/website-pull-request\.yml/u);
});
