import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';

const read = (file: string) => readFileSync(resolve(file), 'utf8');

test('новая студия собирается отдельно и не подменяет действующий веб-клиент', () => {
  const root = JSON.parse(read('package.json'));
  expect(root.workspaces).toContain('studio');
  const studio = JSON.parse(read('studio/package.json'));
  expect(studio.name).toBe('@pero/studio');
  expect(studio.scripts.build).toContain('vite build');
  expect(studio.dependencies).toHaveProperty('react');
  expect(JSON.parse(read('package-lock.json')).packages.studio.name).toBe(studio.name);
  const dockerfile = read('infra/Dockerfile.web');
  expect(dockerfile.split('npm ci')[0]).toContain('COPY studio/package.json ./studio/');
  const runtime=dockerfile.split('\nFROM ').at(-1)!;
  expect(runtime).not.toContain('COPY studio/src');
  expect(runtime).toContain('COPY --from=site /app/studio/dist/ ./studio/dist/');
  expect(runtime).toContain('COPY --from=site /app/apps/web/dist/ ./apps/web/dist/');
  expect(dockerfile).toContain('--workspace @pero/studio -- vite build --base=./');
  expect(read('apps/web/index.html')).not.toContain('studio/src');
});
