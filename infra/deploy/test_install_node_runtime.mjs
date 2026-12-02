import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const version = 'v22.23.5';
const image = 'node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb';
const id = 'a'.repeat(64);
const helper = fileURLToPath(new URL('./install-node-runtime.sh', import.meta.url));
const gitBash = 'C:/Program Files/Git/bin/bash.exe';
const bash = process.env.PERO_TEST_BASH || (process.platform === 'win32' && existsSync(gitBash) ? gitBash : 'bash');

function shellPath(path) {
  return path.replaceAll('\\', '/').replace(/^([a-z]):\//iu, (_, drive) => `/${drive.toLowerCase()}/`);
}

test('оба инсталлятора используют закреплённый Node.js для bootstrap и устанавливают служебные скрипты', async () => {
  const [production, staging] = await Promise.all(['watcher', 'staging'].map(name =>
    readFile(new URL(`./install-${name}.sh`, import.meta.url), 'utf8')));
  for (const script of [production, staging]) {
    assert.match(script, /node_runtime="\$\(bash "\$source_dir\/install-node-runtime\.sh" "\$root"\)"/u);
    assert.match(script, /\bcheck-provider\.mjs\b/u);
    assert.doesNotMatch(script, /\b(?:bootstrap-secrets|authorize-original-retry|check-provider)\.py\b/u);
  }
  assert.match(production, /"\$node_runtime" "\$source_dir\/bootstrap-secrets\.mjs"\r?\n/u);
  assert.match(production, /\bauthorize-original-retry\.mjs\b/u);
  assert.match(staging, /"\$node_runtime" "\$source_dir\/bootstrap-secrets\.mjs" --staging/u);
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pero-deploy-node-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = join(root, 'docker.log');
  const runtime = join(root, 'runtime');
  const release = join(runtime, `node-${version}`);
  const bin = join(release, 'bin');
  const installed = join(bin, 'node');
  const sentinel = join(root, 'executed');
  const script = String.raw`
set -euo pipefail
fixture_root=$2
docker_log=$3
fixture_version=$4
scenario=$5
fixture_id=$6
export PERO_RUNTIME_TEST_SENTINEL=$7
unsafe_path=$8
unsafe_mode=$9
stat() {
  if [[ -n "$unsafe_path" && "$#" == 4 && "$4" == "$unsafe_path" ]]; then
    uid="$(id -u)"
    if [[ "$scenario" == foreign-owner ]]; then uid=$((uid + 1)); fi
    printf '%s %s\n' "$uid" "$unsafe_mode"
  else
    command stat "$@"
  fi
}
docker() {
  printf '%s\n' "$*" >> "$docker_log"
  case "$1" in
    create)
      if [[ "$scenario" == malformed ]]; then printf '%s\n' foreign-container; else printf '%s\n' "$fixture_id"; fi
      ;;
    cp)
      [[ "$2" == "$fixture_id:/usr/local/bin/node" ]]
      if [[ "$scenario" == copy-fails ]]; then
        printf 'partial' > "$3"
        return 17
      fi
      printf '#!/usr/bin/env bash\necho %s\n' "$fixture_version" > "$3"
      ;;
    rm)
      [[ "$2" == "$fixture_id" ]]
      ;;
    *) return 99 ;;
  esac
}
source "$1"
if [[ "$scenario" == wrong-user ]]; then
  id() { echo 1000; }
  hostname() { echo pero-cad; }
  install_node_runtime_main /opt/pero-cad
elif [[ "$scenario" == wrong-host ]]; then
  id() { echo 0; }
  hostname() { echo pero-cad-staging; }
  install_node_runtime_main /opt/pero-cad
else
  install_node_runtime "$fixture_root"
fi`;
  function run(scenario = 'install', candidateVersion = version, unsafePath = '', unsafeMode = '') {
    return spawnSync(bash, ['--noprofile', '--norc', '-c', script, 'test',
      shellPath(helper), shellPath(root), shellPath(log), candidateVersion, scenario, id,
      shellPath(sentinel), shellPath(unsafePath), unsafeMode], {
      encoding: 'utf8', timeout: 15_000, windowsHide: true,
    });
  }
  async function calls() {
    return existsSync(log) ? (await readFile(log, 'utf8')).trim().split(/\r?\n/u) : [];
  }
  return { root, runtime, release, bin, installed, sentinel, run, calls };
}

test('копирует Node из закреплённого Docker-образа и повторно использует проверенный бинарник', async t => {
  const f = await fixture(t);
  const first = f.run();
  assert.equal(first.status, 0, first.stderr || first.error?.message);
  assert.equal(first.stdout.trim(), shellPath(f.installed));
  assert.deepEqual(await readdir(f.bin), ['node']);
  if (process.platform !== 'win32') assert.equal((await stat(f.installed)).mode & 0o777, 0o700);
  const calls = await f.calls();
  assert.equal(calls.length, 3);
  assert.equal(calls[0], `create --platform linux/amd64 --pull=missing ${image}`);
  assert(calls[1].startsWith(`cp ${id}:/usr/local/bin/node ${shellPath(f.bin)}/`));
  assert.equal(calls[2], `rm ${id}`);
  const second = f.run();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout.trim(), shellPath(f.installed));
  assert.deepEqual(await f.calls(), calls);
});

test('оставляет прежний бинарник при ошибке копирования или несоответствии версии', async t => {
  for (const [scenario, candidate] of [['copy-fails', version], ['install', 'v22.23.4']]) {
    await t.test(scenario, async entry => {
      const f = await fixture(entry);
      const rollback = '#!/usr/bin/env bash\necho v22.23.3\n';
      await mkdir(f.bin, { recursive: true });
      await writeFile(f.installed, rollback, { mode: 0o700 });
      const result = f.run(scenario, candidate);
      assert.equal(typeof result.status, 'number', result.error?.message);
      assert.notEqual(result.status, 0);
      assert.equal(result.stdout, '');
      assert.equal(await readFile(f.installed, 'utf8'), rollback);
      assert.deepEqual(await readdir(f.bin), ['node']);
      assert.equal((await f.calls()).at(-1), `rm ${id}`);
    });
  }
});

test('не исполняет имеющийся Node.js, когда звено пути доступно для посторонней записи или имеет чужого владельца', async t => {
  for (const [location, scenario, mode] of [
    ['root', 'install', '770'], ['runtime', 'install', '707'], ['release', 'install', '720'],
    ['bin', 'install', '702'], ['installed', 'install', '770'], ['installed', 'foreign-owner', '700'],
  ]) {
    await t.test(`${location} ${scenario} ${mode}`, async entry => {
      const f = await fixture(entry);
      const script = `#!/usr/bin/env bash\nprintf 'executed' > "$PERO_RUNTIME_TEST_SENTINEL"\necho ${version}\n`;
      await mkdir(f.bin, { recursive: true });
      await writeFile(f.installed, script, { mode: 0o700 });
      const useRealMode = process.platform !== 'win32' && scenario !== 'foreign-owner';
      if (useRealMode) await chmod(f[location], Number.parseInt(mode, 8));
      const result = f.run(scenario, version, useRealMode ? '' : f[location], mode);
      assert.equal(existsSync(f.sentinel), false, 'Небезопасный бинарник был запущен.');
      assert.equal(result.status, 1, result.stderr || result.error?.message);
      assert.match(result.stderr, /Unsafe Node runtime ownership or permissions/u);
      assert.deepEqual(await f.calls(), []);
      assert.equal(await readFile(f.installed, 'utf8'), script);
    });
  }
});

test('отклоняет чужой идентификатор контейнера и не вызывает удаление', async t => {
  const f = await fixture(t);
  const result = f.run('malformed');
  assert.equal(result.status, 1, result.stderr || result.error?.message);
  assert.equal(existsSync(f.installed), false);
  assert.equal((await f.calls()).length, 1);
});

test('сохраняет проверки пользователя root и имени CT до вызовов Docker', async t => {
  for (const scenario of ['wrong-user', 'wrong-host']) {
    await t.test(scenario, async entry => {
      const f = await fixture(entry);
      const result = f.run(scenario);
      assert.equal(result.status, 1, result.stderr || result.error?.message);
      assert.match(result.stderr, /as root/u);
      assert.deepEqual(await f.calls(), []);
    });
  }
});
