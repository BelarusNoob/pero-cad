import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const web = new URL('../../apps/web/', import.meta.url);
const source = (name: string) => readFileSync(new URL('src/' + name, web), 'utf8');

it('использует закреплённые версии готовых компонентов Mantine', () => {
  const pkg = JSON.parse(readFileSync(new URL('package.json', web), 'utf8')) as { dependencies: Record<string, string> };
  expect(pkg.dependencies['@mantine/core']).toBe('9.8.3');
  expect(pkg.dependencies['@mantine/hooks']).toBe('9.8.3');
});

it('даёт гостю и кабинету общую тему PERO', async () => {
  expect(source('main.tsx')).toMatch(/<PeroAppearanceProvider>\s*<Site\s*\/>\s*<\/PeroAppearanceProvider>/u);
  expect(source('CadReview.tsx')).toMatch(/usePeroAppearance\(\)/u);
  expect(source('App.tsx')).toMatch(/usePeroAppearance\(\)/u);
  const { isDarkAppearance } = await import('../../apps/web/src/appearance.js');
  expect(isDarkAppearance('dark', false)).toBe(true);
  expect(isDarkAppearance('light', true)).toBe(false);
  expect(isDarkAppearance('system', true)).toBe(true);
  expect(isDarkAppearance('system', false)).toBe(false);
});

it('монтирует оболочку и диалоги через Mantine', () => {
  expect(source('App.tsx')).toMatch(/<AppShell\b/u);
  expect(source('App.tsx')).toMatch(/<Menu\b/u);
  expect(source('Dialog.tsx')).toMatch(/<Modal\b/u);
  expect(source('Dialog.tsx')).not.toMatch(/<dialog\b/u);
});
