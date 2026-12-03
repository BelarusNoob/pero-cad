import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { CadLabelIndex, CadLabelLookup } from '../../packages/web-model/src/cad-label-types.js';

const projectId = 'c0bf0779-3e2e-4323-bf98-a619f31d634f';
const revisionId = '15bc3d01-f0a4-4d27-988e-522de7ebb0b9';
const target = { projectId, revisionId };
const partKey = `p.${projectId}.${revisionId}.${'a'.repeat(32)}`;
const offcutKey = `o.${projectId}.${revisionId}.${'b'.repeat(32)}`;
const index: CadLabelIndex = {
  revisionId, revisionNumber: 3,
  parts: [{ kind: 'part', key: partKey, partId: 'side', number: '12', name: 'Фигурная полка',
    groupName: 'Верхний блок', sizeMm: [600, 500, 18], drawingAvailable: true }],
  offcuts: [{ kind: 'offcut', key: offcutKey, number: '1', stockLabel: 'Лист № 1',
    materialName: 'Берёза', sizeMm: [783, 504, 18], grain: 'x', cuttingVersion: 4 }],
  currentOffcuts: { cuttingVersion: 4, count: 1 },
};

vi.mock('../../apps/web/src/QrCode.js', () => ({ QrCode: ({ value, label }: { value: string; label: string }) =>
  createElement('svg', { 'aria-label': label, 'data-value': value }) }));

afterEach(() => vi.unstubAllGlobals());

it('выдаёт бирки выбранной редакции только для запрошенной версии карты', async () => {
  const { readCadLabels, issueCadOffcuts } = await import('../../apps/web/src/cad-label-api.js');
  const fetch = vi.fn(async () => Response.json(index));
  vi.stubGlobal('fetch', fetch);
  const { signal } = new AbortController();
  const path = `/api/web/cad/projects/${projectId}/revisions/${revisionId}/labels`;

  await expect(readCadLabels(target, signal)).resolves.toEqual(index);
  expect(fetch).toHaveBeenLastCalledWith(path,
    expect.objectContaining({ signal, cache: 'no-store', redirect: 'error' }));
  await expect(issueCadOffcuts(target, 4, signal)).resolves.toEqual(index);
  expect(fetch).toHaveBeenLastCalledWith(`${path}/offcuts`,
    expect.objectContaining({ method: 'POST', signal, body: JSON.stringify({ cuttingVersion: 4 }) }));
  await expect(issueCadOffcuts(target, 5, signal)).rejects.toMatchObject({ status: 409 });
  await expect(readCadLabels({ ...target, revisionId: projectId }, signal)).rejects.toMatchObject({ status: 409 });
});

it('открывает только точную запрошенную бирку и оставляет QR на домене приложения', async () => {
  const { cadLabelUrl, readCadLabel } = await import('../../apps/web/src/cad-label-api.js');
  const reply: CadLabelLookup = { projectId, revisionId, revisionNumber: 3, label: index.parts[0] };
  const fetch = vi.fn(async () => Response.json(reply));
  vi.stubGlobal('fetch', fetch);
  const { signal } = new AbortController();

  await expect(readCadLabel(partKey, signal)).resolves.toEqual(reply);
  expect(fetch).toHaveBeenCalledWith(`/api/web/cad/labels/${partKey}`,
    expect.objectContaining({ signal, cache: 'no-store', redirect: 'error' }));
  await expect(readCadLabel(offcutKey, signal)).rejects.toMatchObject({ status: 409 });
  fetch.mockImplementationOnce(async () => Response.json({ ...reply, revisionId: projectId }));
  await expect(readCadLabel(partKey, signal)).rejects.toMatchObject({ status: 409 });
  expect(cadLabelUrl(partKey, 'https://cad.example.test/?cad=one#review=guest-key'))
    .toBe(`https://cad.example.test/?label=${partKey}`);
});

it('выводит на печать номер, редакцию, габариты, материал и сохранённую версию остатка', async () => {
  const { CadPrintableLabel } = await import('../../apps/web/src/CadLabelsDialog.js');
  const render = (record: CadLabelIndex['parts'][number] | CadLabelIndex['offcuts'][number]) => renderToStaticMarkup(
    createElement(CadPrintableLabel, { record, number: 3, origin: 'https://cad.example.test' }));

  const part = render(index.parts[0]);
  expect(part).toContain('Деталь № 12');
  expect(part).toContain('Фигурная полка');
  expect(part).toContain('Верхний блок');
  expect(part).toContain('600 × 500 × 18 мм');
  expect(part).toContain('Редакция 03');
  expect(part).toContain(`https://cad.example.test/?label=${partKey}`);

  const offcut = render(index.offcuts[0]);
  expect(offcut).toContain('Остаток № 1');
  expect(offcut).toContain('Берёза');
  expect(offcut).toContain('783 × 504 × 18 мм');
  expect(offcut).toContain('Карта 4');
  expect(offcut).toContain('Текстура вдоль X');
  expect(offcut).toContain(`https://cad.example.test/?label=${offcutKey}`);
});
