import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';

const read = (file: string) => readFileSync(resolve(file), 'utf8');

test('фронтенд студии — отдельный пакет apps/frontend, серверная часть студии остаётся в studio', () => {
  const root = JSON.parse(read('package.json'));
  for (const workspace of ['apps/*', 'studio']) expect(root.workspaces).toContain(workspace);
  expect(root.scripts['frontend:dev']).toBe('npm run dev --workspace @pero/frontend');
  expect(root.scripts['frontend:build']).toBe('npm run build --workspace @pero/frontend');
  expect(root.scripts['studio:build']).toBeUndefined();
  const frontend = JSON.parse(read('apps/frontend/package.json'));
  expect(frontend.name).toBe('@pero/frontend');
  expect(frontend.scripts.build).toContain('vite build');
  expect(frontend.scripts.portable).toContain('portable.mjs');
  for (const dependency of ['react', 'react-dom', 'three', 'lucide-react'])
    expect(frontend.dependencies).toHaveProperty(dependency);
  expect(frontend.devDependencies).toHaveProperty('vite');
  const studio = JSON.parse(read('studio/package.json'));
  expect(studio.name).toBe('@pero/studio');
  // Сервер, агент и ядро студии не собирают интерфейс.
  for (const dependency of ['react', 'react-dom', 'lucide-react'])
    expect(studio.dependencies ?? {}).not.toHaveProperty(dependency);
  for (const dependency of ['vite', '@types/react', '@types/react-dom'])
    expect(studio.devDependencies ?? {}).not.toHaveProperty(dependency);
  for (const dependency of ['fastify', 'pg', 'sharp', 'zod', 'three'])
    expect(studio.dependencies).toHaveProperty(dependency);
  const lock = JSON.parse(read('package-lock.json')).packages;
  expect(lock['apps/frontend'].name).toBe('@pero/frontend');
  expect(lock['node_modules/@pero/frontend']).toMatchObject({ resolved: 'apps/frontend', link: true });
  expect(lock.studio.name).toBe('@pero/studio');
  expect(JSON.parse(read('apps/frontend/tsconfig.json')).extends).toBe('../../tsconfig.base.json');
});

test('образ сайта собирает фронтенд из apps/frontend и раздаёт apps/frontend/dist', () => {
  const dockerfile = read('infra/Dockerfile.web');
  expect(dockerfile.split('npm ci')[0]).toContain('COPY apps/frontend/package.json ./apps/frontend/');
  expect(dockerfile.split('npm ci')[0]).toContain('COPY studio/package.json ./studio/');
  const runtime=dockerfile.split('\nFROM ').at(-1)!;
  expect(runtime).not.toMatch(/studio\/(?:src|dist)/u);
  expect(runtime).toContain('COPY --from=site /app/apps/frontend/dist/ ./apps/frontend/dist/');
  expect(runtime).toContain('COPY --from=site /app/apps/web/dist/ ./apps/web/dist/');
  expect(dockerfile).toContain('--workspace @pero/frontend -- vite build --base=./');
  expect(dockerfile).not.toMatch(/studio\/(?:src|dist)|@pero\/studio -- vite/u);
  expect(read('apps/web/index.html')).not.toMatch(/studio\/src/u);
});
