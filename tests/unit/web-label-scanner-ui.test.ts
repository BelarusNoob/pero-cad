import { MantineProvider } from '@mantine/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { PartLabelCandidate } from '../../apps/web/src/label-scan-types.js';

const left: PartLabelCandidate = {
  partId: 'side-left', number: '01.02', name: 'Боковина', groupName: 'Нижний блок', sizeMm: [800, 570, 18], drawingAvailable: true,
};
const right: PartLabelCandidate = {
  partId: 'side-right', number: '01.02', name: 'Боковина', groupName: 'Верхний блок', sizeMm: [490, 570, 18], drawingAvailable: true,
};

it('показывает для совпавших позиций оба блока и размера и ждёт выбора', async () => {
  const { LabelScanResults } = await import('../../apps/web/src/LabelScanDialog.js');
  const choose = vi.fn();
  const open = vi.fn();
  const render = (selected?: string) => renderToStaticMarkup(createElement(MantineProvider, null,
    createElement(LabelScanResults, { state: { status: 'found', candidates: [left, right] }, selected, onSelect: choose, onOpen: open })));
  const pending = render();
  expect(pending).toContain('Найденные детали');
  expect(pending).toContain('№ 01.02 · Боковина');
  expect(pending).toContain('Нижний блок');
  expect(pending).toContain('800 × 570 × 18 мм');
  expect(pending).toContain('Верхний блок');
  expect(pending).toContain('490 × 570 × 18 мм');
  expect(pending).toMatch(/<button[^>]+disabled=""[^>]*>.*Открыть деталь/u);
  expect(render(right.partId)).not.toMatch(/<button[^>]+disabled=""[^>]*>.*Открыть деталь/u);
  expect(choose).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it('сообщает об остатках и о бирках другой редакции без действия открытия детали', async () => {
  const { LabelScanResults } = await import('../../apps/web/src/LabelScanDialog.js');
  const render = (status: 'different-revision' | 'offcut') => renderToStaticMarkup(createElement(MantineProvider, null,
    createElement(LabelScanResults, { state: { status }, onSelect: vi.fn(), onOpen: vi.fn() })));
  expect(render('offcut')).toContain('Это бирка остатка.');
  expect(render('different-revision')).toContain('Бирка относится к другому проекту или редакции.');
  expect(render('offcut')).not.toContain('Открыть деталь');
  expect(render('different-revision')).not.toContain('Открыть деталь');
});

it('показывает, когда деталь можно открыть только в 3D', async () => {
  const { LabelScanResults } = await import('../../apps/web/src/LabelScanDialog.js');
  const preview = { ...left, drawingAvailable: false };
  const html = renderToStaticMarkup(createElement(MantineProvider, null,
    createElement(LabelScanResults, { state: { status: 'found', candidates: [preview] }, selected: preview.partId,
      onSelect: vi.fn(), onOpen: vi.fn() })));
  expect(html).toContain('Чертёж недоступен');
  expect(html).toContain('Открыть деталь');
});

it('показывает разные номера дерева для одинаковых деталей без позиции БАЗИС', async () => {
  const { LabelScanResults } = await import('../../apps/web/src/LabelScanDialog.js');
  const first = { ...left, number: undefined, modelIndex: 2 };
  const second = { ...left, partId: 'side-copy', number: undefined, modelIndex: 5 };
  const html = renderToStaticMarkup(createElement(MantineProvider, null,
    createElement(LabelScanResults, { state: { status: 'found', candidates: [first, second] },
      onSelect: vi.fn(), onOpen: vi.fn() })));
  expect(html).toContain('№ 2 · Боковина');
  expect(html).toContain('№ 5 · Боковина');
});
