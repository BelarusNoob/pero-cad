import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const installer = fileURLToPath(new URL('./install-registry-tools.sh', import.meta.url));
const orasDigest = '6cdc692f929100feb08aa8de584d02f7bcc30ec7d88bc2adc2054d782db57c64';
const commands = {
  curl: String.raw`#!/usr/bin/env bash
set -euo pipefail
url=''
output=''
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    https://*) url=$1 ;;
    --output) output=$2; shift ;;
  esac
  shift
done
[[ -n "$url" && -n "$output" ]]
if [[ ! -s "$PERO_DOWNLOAD_PROBE" ]]; then
  printf '%s\n' "$url" > "$PERO_DOWNLOAD_PROBE"
  exit 22
fi
printf '%s\n' "$url" >> "$PERO_DOWNLOAD_PROBE"
printf 'test archive' > "$output"
`,
  sha256sum: String.raw`#!/usr/bin/env bash
set -euo pipefail
[[ "$#" == 1 && "$1" == --check ]]
cat > "$PERO_DOWNLOAD_CHECKSUM"
`,
  tar: String.raw`#!/usr/bin/env bash
set -euo pipefail
[[ "$#" == 5 && "$1" == -xzf && "$3" == -C && "$5" == oras ]]
[[ -d "$4" && "$(cat -- "$2")" == 'test archive' ]]
printf '%s\n' '#!/usr/bin/env bash' 'exit 0' > "$4/oras"
chmod 700 "$4/oras"
`,
  sudo: '#!/usr/bin/env bash\nexit 1\n',
};

test('заново получает подписанный URL при повторе и устанавливает проверенный ORAS', { skip: process.platform === 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pero-registry-tools-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const log = join(root, 'requests');
  const checksum = join(root, 'checksum');
  const githubPath = join(root, 'github-path');
  const installed = join(root, 'pero-registry-bin');
  await mkdir(bin);
  await Promise.all(Object.entries(commands).map(([name, body]) => writeFile(join(bin, name), body, { mode: 0o700 })));
  await writeFile(githubPath, 'existing\n');
  const result = spawnSync('bash', ['--noprofile', '--norc', '-c', String.raw`
    set -euo pipefail
    for tool in curl sha256sum tar sudo; do
      [[ "$(command -v "$tool")" == "$1/$tool" ]]
    done
    exec bash "$2" --oras-only
  `, 'fixture', bin, installer], {
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, RUNNER_TEMP: root, GITHUB_PATH: githubPath,
      PERO_DOWNLOAD_PROBE: log, PERO_DOWNLOAD_CHECKSUM: checksum },
    encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  const requests = (await readFile(log, 'utf8')).trimEnd().split('\n');
  assert.equal(requests.length, 2);
  const [first, second] = requests.map(value => new URL(value));
  assert.equal(first.origin + first.pathname, second.origin + second.pathname);
  assert(first.searchParams.get('pero_attempt'));
  assert(second.searchParams.get('pero_attempt'));
  assert.notEqual(first.searchParams.get('pero_attempt'), second.searchParams.get('pero_attempt'));
  assert.equal(await readFile(checksum, 'utf8'), `${orasDigest}  ${join(root, 'oras_1.3.0_linux_amd64.tar.gz')}\n`);
  assert.equal(await readFile(githubPath, 'utf8'), `existing\n${installed}\n`);
  assert.equal((await stat(join(installed, 'oras'))).mode & 0o777, 0o700);
});
