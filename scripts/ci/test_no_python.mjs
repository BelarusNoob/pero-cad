import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);

// Геометрическое ядро собирается независимо. Веб-образ и его CI остаются без Python.
function kernelSource(path) {
  return /^studio\/kernel\/(?:(?:pero_geometry|tests|examples)\/[a-z_][a-z0-9_]*\.py|requirements-(?:linux|win)-py312\.txt)$/u.test(path);
}

test('Вне отдельного геометрического ядра нет Python, в репозитории нет бинарных пакетов и кэша', () => {
  const files = tracked.filter(path => /\.(?:py|pyi|pyc|pyo|whl)$/iu.test(path) ||
    /(?:^|\/)(?:pyproject\.toml|Pipfile(?:\.lock)?|poetry\.lock|uv\.lock|requirements(?:[-_.][^\/]*)?\.txt)$/iu.test(path));
  assert.deepEqual(files.filter(path => !kernelSource(path)), []);
  assert.ok(kernelSource('studio/kernel/pero_geometry/scene.py'));
  for (const file of ['apps/api/model.py','studio/server/model.py','studio/kernel/pyproject.toml',
    'studio/kernel/tests/pkg.whl','studio/kernel/pero_geometry/cache.pyc','studio/kernel/../web/tools.py'])
    assert.ok(!kernelSource(file), file);
});

test('Веб-сборка получает серверные исходники студии из явного списка, фронтенд — из apps/frontend, содержимое ВМ и тестовые данные исключены', () => {
  const directories=['agent','library','provider','usage','server','kernel','kernel/runtime'];
  const docker = readFileSync(join(root, 'infra/Dockerfile.web'), 'utf8');
  assert.deepEqual(docker.split(/\r?\n/u).filter(line => /^COPY .*studio/iu.test(line)),
    ['COPY studio/package.json ./studio/',
      ...directories.map(dir=>'COPY studio/'+dir+'/*.ts /source/studio/'+dir+'/')]);
  assert.ok(docker.includes('COPY apps/frontend/package.json ./apps/frontend/'));
  assert.ok(docker.includes('COPY --from=site /app/apps/frontend/dist/ ./apps/frontend/dist/'));
  assert.match(docker,/--workspace @pero\/frontend -- vite build --base=\.\//u);
  for (const file of ['.dockerignore', 'infra/Dockerfile.web.dockerignore']) {
    const lines = readFileSync(join(root, file), 'utf8').split(/\r?\n/u)
      .map(line => line.trim()).filter(line => line && !line.startsWith('#'));
    // Последнее правило имеет приоритет. Последующий !**/*.py открыл бы исходники.
    const files=['!studio/', 'studio/**', '!studio/package.json',
      ...directories.flatMap(dir=>['!studio/'+dir+'/','studio/'+dir+'/**', '!studio/'+dir+'/*.ts']),
      'studio/**/node_modules','studio/**/dist','studio/**/.tmp','studio/**/.*'];
    assert.deepEqual(lines.slice(-files.length),files);
    // Исходники фронтенда приходят общим списком apps/, как и прежний веб-клиент.
    assert.ok(lines.includes('!apps/') && lines.includes('!apps/**'), file);
  }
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
