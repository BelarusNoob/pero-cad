import { readFile } from 'node:fs/promises';
import { MantineProvider } from '@mantine/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { Scene } from '../../apps/web/src/types.js';
import type { ProductionChecks } from '../../packages/web-model/src/production-checks-types.js';

const webSource = (file: string) => readFile(new URL(`../../apps/web/src/${file}`, import.meta.url), 'utf8');

afterEach(() => vi.unstubAllGlobals());

it('показывает проверки выбранной редакции в кабинете владельца', async () => {
  const [owner, guest, assembler] = await Promise.all(['CadImport.tsx', 'CadReview.tsx', 'AssignedAssembly.tsx'].map(webSource));
  expect(owner.includes('Проверки модели')).toBe(true);
  expect(owner).toMatch(/<ProductionChecksDialog[\s\S]{0,140}revision=\{revision\}/u);
  expect(guest).not.toContain('ProductionChecksDialog');
  expect(assembler).not.toContain('ProductionChecksDialog');
});

it('использует маршрут выбранной редакции и отклоняет результат другой редакции', async () => {
  const { readProductionChecks } = await import('../../apps/web/src/production-checks-api.js');
  const result = { checks: [], findings: [] };
  const fetch = vi.fn(async () => Response.json({ revisionId: 'old', result }));
  vi.stubGlobal('fetch', fetch);
  const { signal } = new AbortController();
  await expect(readProductionChecks('owner/project', 'old', signal)).resolves.toEqual(result);
  expect(fetch).toHaveBeenLastCalledWith('/api/web/cad/projects/owner%2Fproject/revisions/old/production-checks',
    expect.objectContaining({ signal, cache: 'no-store', redirect: 'error' }));
  await expect(readProductionChecks('owner/project', 'new', signal)).rejects.toMatchObject({ status: 409 });
});

it('различает полноту проверки и показывает факты, номера деталей и информационную запись о кромке', async () => {
  const { ProductionChecksContent } = await import('../../apps/web/src/ProductionChecksDialog.js');
  const result: ProductionChecks = {
    checks: [
      { kind: 'overlap', coverage: 'partial', examined: 1, note: 'Гнутые панели не проверены.' },
      { kind: 'duplicate', coverage: 'checked', examined: 3 },
      { kind: 'fastener', coverage: 'unavailable', examined: 0, note: 'Данных о присадке нет.' },
      { kind: 'hinge-shelf', coverage: 'partial', examined: 1, note: 'Часть петель без привязки.' },
      { kind: 'edge', coverage: 'checked', examined: 2 },
    ],
    findings: [
      { kind: 'overlap', severity: 'warning', partIds: ['a', 'b'], message: 'Панели пересекаются.', volumeMm3: 250 },
      { kind: 'edge', severity: 'info', partIds: ['a'], message: 'Не указана кромка', contourIndex: 0, segmentIndex: 2 },
    ],
  };
  const part = { moduleId: 'test', materialId: 'mat', min: [0, 0, 0], max: [1, 1, 1], plane: 'xy' } as const;
  const scene: Scene = { name: 'Шкаф', units: 'mm', modules: [], materials: [], panels: [
    { ...part, min: [...part.min], max: [...part.max], id: 'a', name: 'Боковина', sourcePartNumber: 'A-7' },
    { ...part, min: [...part.min], max: [...part.max], id: 'b', name: 'Полка' },
  ] };
  const html = renderToStaticMarkup(createElement(MantineProvider, null, createElement(ProductionChecksContent, { result, scene })));
  const section = (kind: string) => html.match(new RegExp(`<section[^>]*data-production-check="${kind}"[^>]*>[\\s\\S]*?</section>`, 'u'))?.[0];

  expect(section('overlap')).toContain('Проверено частично');
  expect(section('overlap')).toContain('Гнутые панели не проверены.');
  expect(section('overlap')).toContain('№ A-7 · Боковина');
  expect(section('overlap')).toContain('№ 2 · Полка');
  expect(section('overlap')).toContain('250 мм³');
  expect(section('duplicate')).toContain('Замечаний нет');
  expect(section('fastener')).toContain('Нет проверенных данных');
  expect(section('fastener')).toContain('Данных о присадке нет.');
  expect(section('fastener')).not.toContain('Замечаний нет');
  expect(section('hinge-shelf')).not.toContain('Замечаний нет');
  expect(section('edge')).toContain('Не указана кромка');
  expect(section('edge')).toContain('Информация');
  expect(section('edge')).not.toContain('Предупреждение');
});
