import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const source = (name: string) => readFileSync(new URL('../../apps/web/src/' + name, import.meta.url), 'utf8');

it('использует мобильную Mantine-панель, сохраняя селекторы CAD-просмотра', () => {
  const view = source('ModelView.tsx');
  expect(/<Drawer\b/u.test(view)).toBe(true);
  for (const selector of ['viewport-host', 'details-button', 'part-options']) expect(view.includes(selector)).toBe(true);
});

it('использует готовые элементы Mantine в мобильном конструкторе', () => {
  const planner = source('CadPlanner.tsx');
  expect(/<(?:Tabs|Drawer)\b/u.test(planner)).toBe(true);
  expect(planner.includes('PlannerEditor')).toBe(true);
});
