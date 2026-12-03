import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);

test('В репозитории отсутствуют Python-файлы и манифесты Python-пакетов', () => {
  const files = tracked.filter(path => /\.(?:py|pyi|pyc|pyo|whl)$/iu.test(path) ||
    /(?:^|\/)(?:pyproject\.toml|Pipfile(?:\.lock)?|poetry\.lock|uv\.lock|requirements(?:[-_.][^\/]*)?\.txt)$/iu.test(path));
  assert.deepEqual(files, []);
});

const command = /(?:^|[\s\/'"=:])(?:python(?:3(?:\.\d+)?)?|pip(?:3(?:\.\d+)?)?)(?=$|[\s'":@])/u;
const setup = /\b(?:actions\/setup-python@|(?:lib)?python(?:3(?:\.\d+)?)?-[a-z][\w-]*\b)/u;

function invokingPython(line) {
  return !/^\s*(?:#|\/\/|\/\*|\*)/u.test(line) && (command.test(line) || setup.test(line));
}

test('Определяет возврат Python через Action, контейнер и системный пакет', () => {
  const lines = [
    'uses: actions/setup-python@v5',
    'FROM python:3.12-slim',
    'RUN apt-get install -y python3-minimal',
    'const child = spawn("/usr/bin/python3", args);',
    'RUN pip3 install -r requirements.txt',
  ];
  assert.deepEqual(lines.filter(invokingPython), lines);
  assert.equal(invokingPython('run: node --test scripts/ci/test_no_python.mjs'), false);
});

test('CI, сборка и сервисы не запускают Python или pip', () => {
  const entrypoints = tracked.filter(path => path.startsWith('.github/workflows/') || /(?:^|\/)package\.json$/u.test(path) ||
    (/^(?:infra|scripts)\//u.test(path) &&
      /(?:Dockerfile(?:\.[^/]+)?|\.(?:sh|service|timer|mjs|js|cjs|ts))$/u.test(path) &&
      !/\/(?:test_[^/]+|[^/]+\.test)\.[cm]?[jt]s$/u.test(path)));
  const uses = [];
  for (const path of entrypoints) {
    for (const [index, line] of readFileSync(join(root, path),'utf8').split(/\r?\n/u).entries()) {
      if (invokingPython(line)) uses.push(path + ':' + (index + 1));
    }
  }
  assert.deepEqual(uses, []);
});

const runtimeImage = process.env.PERO_CAD_RUNTIME_IMAGE;
test('В файловой системе контейнера отсутствуют среда и исходники Python', { skip: !runtimeImage }, () => {
  const checkRuntime = String.raw`
    for executable in python python3 pip pip3; do
      if command -v "$executable" >/dev/null; then
        printf 'Найдена команда Python %s\n' "$executable" >&2
        exit 1
      fi
    done
    artifact=$(find / -xdev \( -iname '*.py' -o -iname '*.pyi' -o -iname '*.pyc' \
      -o -iname '*.pyo' -o -iname '*.whl' -o -name 'pyproject.toml' -o -name 'libpython*.so*' \
      -o -path '*/bin/python[0-9.]*' -o -path '*/bin/pip[0-9.]*' \) -print -quit)
    if [ -n "$artifact" ]; then
      printf 'Найден файл Python %s\n' "$artifact" >&2
      exit 1
    fi
  `;
  const result = spawnSync('docker', [
    'run', '--rm', '--pull', 'never', '--network', 'none', '--read-only', '--user', '0:0',
    '--entrypoint', '/bin/sh', runtimeImage, '-ec', checkRuntime,
  ], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.trim());
});
