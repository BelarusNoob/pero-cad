import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createRegistry, OPENCODE, registryRef, RELEASE, REPOSITORY, WEB } from './registry.mjs';

const api = `repos/${REPOSITORY}/actions`;
const opencode = `sha256:${'3'.repeat(64)}`;
const trustedEnv = {
  GITHUB_REPOSITORY: REPOSITORY, GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'push',
};
const succeeded = { status: 'completed', conclusion: 'success' };

test('workflow запускает миграцию старых архивов и её тесты на Node.js', async () => {
  const [retention, ci, checks] = await Promise.all(['retention', 'ci', 'checks'].map(name =>
    readFile(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8')));
  const legacyJob = retention.split('  remove-legacy-archives:')[1];
  assert.match(legacyJob, /node scripts\/ci\/legacy_artifacts\.mjs/u);
  assert.match(legacyJob, /node --test scripts\/ci\/test_legacy_artifacts\.mjs/u);
  assert.match(legacyJob, /actions\/setup-node@[0-9a-f]{40}/u);
  assert.match(legacyJob, /node-version: "22\.23\.5"/u);
  assert.match(retention, /- 'scripts\/ci\/legacy_artifacts\.mjs'/u);
  assert.match(ci, /- 'scripts\/ci\/legacy_artifacts\.mjs'/u);
  assert.match(ci, /- 'scripts\/ci\/test_legacy_artifacts\.mjs'/u);
  assert.match(checks, /node --test [^\r\n]*scripts\/ci\/test_legacy_artifacts\.mjs/u);
  assert.doesNotMatch(retention + ci + checks, /(?:test_)?legacy_artifacts\.py/u);
});

async function fixture(t, env = trustedEnv) {
  const { createLegacyMigration, LEGACY } = await import('./legacy_artifacts.mjs');
  const [entry] = LEGACY;
  const registry = createRegistry({ env, log() {}, run: program => assert.fail(`Неожиданный запуск ${program}`) });
  const migration = createLegacyMigration({ registry, env });
  const artifact = { id: entry.artifact, name: entry.name, digest: entry.zipDigest, size_in_bytes: 162346120 };
  const inventory = { total_count: 1, artifacts: [artifact] };
  const listPath = `${api}/runs/${entry.run}/artifacts?per_page=100&name=${entry.name}`;
  const runPath = `${api}/runs/${entry.run}`;
  const browserPath = `${api}/jobs/${entry.browser}`;
  const publisherPath = `${api}/jobs/${entry.publisher}`;
  const deletePath = `${api}/artifacts/${entry.artifact}`;
  const responses = new Map([
    [listPath, inventory],
    [runPath, { ...succeeded, head_sha: entry.revision, head_branch: 'main', event: 'push', path: '.github/workflows/ci.yml' }],
    [browserPath, {
      ...succeeded, run_id: entry.run, name: 'Browser acceptance on the web image', steps: [
        { ...succeeded, name: 'Exercise two distinct reference images in the actual browser' },
        { ...succeeded, name: 'Preserve the tested archive for the trusted publish job' },
      ],
    }],
    [publisherPath, {
      ...succeeded, run_id: entry.run, name: 'Publish the verified OCI pair', steps: [
        { ...succeeded, name: 'Retrieve the browser-tested archive' },
        { ...succeeded, name: 'Publish immutable objects and advance stable' },
      ],
    }],
  ]);
  const ref = `sha-${entry.revision}`;
  const digests = new Map([[RELEASE, entry.releaseDigest], [WEB, entry.webDigest], [OPENCODE, opencode]]);
  const events = [];
  const gh = t.mock.method(registry, 'github', (...args) => {
    events.push(['gh', ...args]);
    if (args[0] === '--method') {
      assert.deepEqual(args, ['--method', 'DELETE', deletePath]);
      return Buffer.alloc(0);
    }
    assert.equal(args.length, 1);
    const response = responses.get(args[0]);
    assert(response, `Неожиданный запрос ${args[0]}`);
    return Buffer.from(JSON.stringify(typeof response === 'function' ? response() : response));
  });
  const reads = t.mock.method(registry, 'resolve', (packageName, tag) => {
    events.push(['resolve', packageName, tag]);
    assert.equal(tag, packageName === OPENCODE ? opencode : ref);
    return digests.get(packageName);
  });
  t.mock.method(registry, 'readRelease', digest => {
    events.push(['readRelease', digest]);
    assert.equal(digest, entry.releaseDigest);
    return { revision: entry.revision, web: registryRef(WEB, entry.webDigest), opencode: registryRef(OPENCODE, opencode) };
  });
  t.mock.method(registry, 'remoteImageLabels', (packageName, digest, options) => {
    events.push(['remoteImageLabels', packageName, digest, options]);
  });
  return {
    migration, LEGACY, entry, artifact, inventory, responses, digests, events, gh, reads,
    listPath, runPath, browserPath, publisherPath, deletePath, ref,
  };
}

test('пропускает отсутствующий архив до проверки GHCR', async t => {
  const f = await fixture(t);
  f.responses.set(f.listPath, { total_count: 0, artifacts: [] });
  f.migration.removeCopy(f.entry);
  assert.deepEqual(f.events, [['gh', f.listPath]]);
});

test('удаляет только закреплённый архив после подтверждения исторических jobs, OCI и повторной сверки', async t => {
  const f = await fixture(t);
  f.migration.removeCopy(f.entry);
  assert.deepEqual(f.events, [
    ['gh', f.listPath], ['gh', f.runPath], ['gh', f.browserPath], ['gh', f.publisherPath],
    ['resolve', RELEASE, f.ref], ['readRelease', f.entry.releaseDigest], ['resolve', WEB, f.ref],
    ['remoteImageLabels', WEB, f.entry.webDigest, { revision: f.entry.revision }], ['resolve', OPENCODE, opencode],
    ['gh', f.listPath], ['gh', '--method', 'DELETE', f.deletePath],
  ]);
});

test('не удаляет архив при несовпадении закреплённого OCI релиза', async t => {
  const f = await fixture(t);
  f.digests.set(RELEASE, `sha256:${'8'.repeat(64)}`);
  assert.throws(() => f.migration.removeCopy(f.entry), /Immutable release changed/u);
  assert.equal(f.events.at(-1)[0], 'resolve');
});

test('не обращается к GHCR, если обязательный шаг исторического job не был успешным', async t => {
  const f = await fixture(t);
  f.responses.get(f.browserPath).steps[1].conclusion = 'skipped';
  assert.throws(() => f.migration.removeCopy(f.entry), /lacks a successful/u);
  assert.equal(f.reads.mock.callCount(), 0);
  assert.equal(f.events.at(-1)[1], f.browserPath);
});

test('отклоняет неполный, неоднозначный или ошибочный инвентарь', async t => {
  for (const [label, change, error] of [
    ['неполная страница', list => { list.total_count = 2; }, /Incomplete Actions artifact inventory/u],
    ['количество меньше списка', list => { list.total_count = 0; }, /Incomplete Actions artifact inventory/u],
    ['одноимённый архив', list => { list.artifacts.push({ ...list.artifacts[0] }); list.total_count = 2; }, /Ambiguous artifact name/u],
    ['изменившийся ID', list => { list.artifacts[0].id += 1; }, /Actions artifact identity changed/u],
    ['изменившийся digest', list => { list.artifacts[0].digest = opencode; }, /Actions artifact identity changed/u],
    ['неверный размер', list => { list.artifacts[0].size_in_bytes = 0; }, /Invalid Actions artifact size/u],
  ]) {
    await t.test(label, async scenario => {
      const f = await fixture(scenario);
      change(f.inventory);
      assert.throws(() => f.migration.removeCopy(f.entry), error);
      assert.deepEqual(f.events, [['gh', f.listPath]]);
    });
  }
});

test('отменяет удаление при изменении метаданных или истечении срока архива во время аудита', async t => {
  for (const expired of [false, true]) {
    await t.test(expired ? 'архив отсутствует' : 'архив изменился', async scenario => {
      const f = await fixture(scenario);
      let reads = 0;
      f.responses.set(f.listPath, () => {
        reads += 1;
        if (reads === 1) return f.inventory;
        if (expired) return { total_count: 0, artifacts: [] };
        return { total_count: 1, artifacts: [{ ...f.artifact, created_at: '2026-11-25T18:43:00Z' }] };
      });
      if (expired) f.migration.removeCopy(f.entry);
      else assert.throws(() => f.migration.removeCopy(f.entry), /changed during the audit/u);
      assert.equal(reads, 2);
      assert.equal(f.events.some(event => event.includes('DELETE')), false);
    });
  }
});

test('принимает только доверенный push в main', async t => {
  for (const invalid of [
    { GITHUB_REPOSITORY: 'another/repository' }, { GITHUB_REF: 'refs/heads/staging' }, { GITHUB_EVENT_NAME: 'workflow_run' },
  ]) {
    await t.test(Object.values(invalid)[0], async scenario => {
      const f = await fixture(scenario, { ...trustedEnv, ...invalid });
      assert.throws(() => f.migration.run(), /restricted|trusted main push/u);
      assert.deepEqual(f.events, []);
    });
  }
});

test('сохраняет независимый результат каждого закреплённого архива', async t => {
  const f = await fixture(t);
  const [first, second] = f.LEGACY;
  const attempts = t.mock.method(f.migration, 'removeCopy', entry => {
    if (entry === first) throw new Error('Проверочная ошибка readback');
  });
  assert.throws(() => f.migration.run(), new RegExp(`Preserved artifact ${first.artifact}: Проверочная ошибка readback`, 'u'));
  assert.deepEqual(attempts.mock.calls.map(call => call.arguments), [[first], [second]]);
});
