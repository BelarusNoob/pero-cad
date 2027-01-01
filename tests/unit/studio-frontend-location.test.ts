import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';

const root = resolve('.');
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
const isSource = (path: string) => /\.(?:ts|tsx|mjs|cjs|js|json|ya?ml|html|sh)$/u.test(path) ||
  /(?:^|\/)(?:Dockerfile[^/]*|\.dockerignore)$/u.test(path);

test('исходники фронтенда лежат в apps/frontend, а не в studio/src', () => {
  expect(tracked.filter(path => path.startsWith('studio/src/'))).toEqual([]);
  for (const file of ['apps/frontend/index.html', 'apps/frontend/package.json', 'apps/frontend/tsconfig.json',
    'apps/frontend/portable.mjs', 'apps/frontend/view-pack.mjs', 'apps/frontend/README.md',
    'apps/frontend/src/main.tsx', 'apps/frontend/src/style.css', 'apps/frontend/src/scene/ArtifactView.tsx',
    'apps/frontend/src/live/Studio.tsx'])
    expect(tracked).toContain(file);
});

test('ни код, ни настройки, ни сценарии не ссылаются на прежние пути studio/src и studio/dist', () => {
  const stale = tracked.filter(path => isSource(path) && path !== 'package-lock.json' &&
      path !== 'tests/unit/studio-frontend-location.test.ts')
    .filter(path => /studio\/(?:src|dist)\b/u.test(readFileSync(resolve(root, path), 'utf8')));
  expect(stale).toEqual([]);
});

test('сервер раздаёт сборку фронтенда из apps/frontend/dist', () => {
  const config = readFileSync(resolve(root, 'apps/api/src/web/config.ts'), 'utf8');
  expect(config).toContain("resolve(root, 'apps/frontend/dist')");
  expect(config).not.toMatch(/studio\/dist/u);
});

test('закрытые каталоги студии не ссылаются на прежний studio/dist в списке корней раздачи', () => {
  // Относительный «../dist» из studio/ больше не существует: сборка теперь в apps/frontend/dist.
  const stale = tracked.filter(path => path.startsWith('studio/') && isSource(path))
    .filter(path => /['"`]\.\.\/(?:dist|public)\b/u.test(readFileSync(resolve(root, path), 'utf8')));
  expect(stale).toEqual([]);
  for (const file of ['studio/library/hardware-catalog.ts', 'studio/library/joint-catalog.ts'])
    expect(readFileSync(resolve(root, file), 'utf8')).toContain("'../../apps/frontend/dist'");
});
