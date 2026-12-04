import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { OfflinePackageRecord } from '../../packages/web-model/src/assembly-offline-contract.js';
import type { CadLabelLookup } from '../../packages/web-model/src/cad-label-types.js';
import { readAssemblyLabel, readOfflinePartLabel } from '../../apps/web/src/offline-label.js';

const io = vi.hoisted(() => ({
  listOfflinePackages: vi.fn(), readOfflineFile: vi.fn(), touchOfflinePackage: vi.fn(),
  readOfflineLabelOwner: vi.fn(async (accountKey: string): Promise<{ accountKey: string; generation: string } | null> =>
    ({ accountKey, generation: 'scope' })),
  hasOfflineLabelDenial: vi.fn().mockResolvedValue(false), recordOfflineLabelDecision: vi.fn().mockResolvedValue(true),
}));
vi.mock('../../apps/web/src/offline-assembly.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../apps/web/src/offline-assembly.js')>(),
  ...io,
}));

afterEach(() => vi.unstubAllGlobals());

const projectId = '2706cddc-26ba-4f20-9c52-20aa9b370514';
const revisionId = '420f8c23-84c0-4c62-9e45-eae16af34be0';
const partId = 'panel';
const key = (revision: string) => `p.${projectId}.${revision}.${createHash('sha256')
  .update(JSON.stringify([projectId, revision, partId])).digest('hex').slice(0, 32)}`;
const record: OfflinePackageRecord = {
  id: 'checked-copy', accountKey: 'b'.repeat(64), downloadedAt: 1,
  manifest: { format: 'pero-assembly-v1', files: [], assignment: {
    id: 'assigned', projectId, projectName: 'Шкаф', revision: { id: revisionId, number: 2 }, assignedAt: '2026-01-01T00:00:00Z',
  } },
};

it('переходит из бирки только к проверенному назначению этой редакции', async () => {
  io.listOfflinePackages.mockResolvedValue([record]);
  const scene = { units: 'mm', name: 'Шкаф', groups: [], modules: [{ id: 'body', name: 'Корпус' }], materials: [],
    panels: [{ id: partId, name: 'Полка', moduleId: 'body', materialId: 'board', plane: 'xy', min: [0, 0, 0], max: [120, 80, 18] }] };
  io.readOfflineFile.mockResolvedValue(new Blob([JSON.stringify(scene)]));
  const signal = new AbortController().signal;
  await expect(readOfflinePartLabel(key(revisionId), record.accountKey, 'https://cad.peromebel.by', signal)).resolves.toMatchObject({
    assignmentId: 'assigned', revisionId, label: { partId, number: '1', sizeMm: [120, 80, 18] },
  });
  expect(io.touchOfflinePackage).toHaveBeenCalledExactlyOnceWith(record, signal);
  io.readOfflineFile.mockClear();
  await expect(readOfflinePartLabel(key('e5a727c3-d40c-41d1-ae95-a889e04d3c7f'), record.accountKey,
    'https://cad.peromebel.by', signal)).rejects.toMatchObject({ status: 404 });
  expect(io.readOfflineFile).not.toHaveBeenCalled();
  expect(io.touchOfflinePackage).toHaveBeenCalledOnce();

  const mayRead = vi.fn(() => false);
  await expect(readOfflinePartLabel(key(revisionId), record.accountKey, 'https://cad.peromebel.by', signal, mayRead))
    .rejects.toMatchObject({ status: 404 });
  expect(mayRead).toHaveBeenCalledExactlyOnceWith('assigned', revisionId);
  expect(io.readOfflineFile).not.toHaveBeenCalled();
  expect(io.touchOfflinePackage).toHaveBeenCalledOnce();
});

const labelKey = key(revisionId);
const owner = { accountKey: record.accountKey, generation: 'scope' };
const assignmentLabel: CadLabelLookup = {
  projectId, revisionId, revisionNumber: 2, assignmentId: 'assigned',
  label: { kind: 'part', key: labelKey, partId, number: '1', name: 'Полка', drawingAvailable: true },
};

it.each([
  () => Promise.reject(new TypeError('Соединение прервано.')),
  () => Promise.resolve(Response.json({ error: 'Сервис временно недоступен.' }, { status: 503 })),
])('открывает сохранённую бирку после неподтверждённого сбоя API', async fetch => {
  vi.stubGlobal('fetch', fetch);
  const loadSaved = vi.fn(async () => assignmentLabel);
  const signal = new AbortController().signal;
  await expect(readAssemblyLabel(labelKey, signal, { accountKey: record.accountKey, offline: false, denied: new Set(), loadSaved }))
    .resolves.toEqual({ result: assignmentLabel, fromCache: true });
  expect(loadSaved).toHaveBeenCalledExactlyOnceWith(labelKey, signal);
});

it.each([[403, 403, {}], [404, 404, {}], [200, 409, {}], [200, 200, null], [204, 204, null]])(
  'сохраняет подтверждённый ответ HTTP %i при последующем обрыве связи', async (status, errorStatus, payload) => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(status === 204 ? new Response(null, { status }) : Response.json(payload, { status }))
      .mockRejectedValueOnce(new TypeError('Соединение прервано.'))
      .mockResolvedValueOnce(Response.json(assignmentLabel));
    vi.stubGlobal('fetch', fetch);
    const loadSaved = vi.fn(async () => assignmentLabel);
    const denied = new Set<string>();
    const signal = new AbortController().signal;
    const options = { accountKey: record.accountKey, offline: false, denied, loadSaved };
    await expect(readAssemblyLabel(labelKey, signal, options))
      .rejects.toMatchObject({ status: errorStatus });
    expect(io.recordOfflineLabelDecision).toHaveBeenLastCalledWith(owner, labelKey, 'deny', signal);
    await expect(readAssemblyLabel(labelKey, signal, options))
      .rejects.toMatchObject({ status: 404 });
    expect(loadSaved).not.toHaveBeenCalled();
    await expect(readAssemblyLabel(labelKey, signal, options))
      .resolves.toEqual({ result: assignmentLabel, fromCache: false });
    expect(io.recordOfflineLabelDecision).toHaveBeenLastCalledWith(owner, labelKey, 'allow', signal);
    await expect(readAssemblyLabel(labelKey, signal, { ...options, offline: true }))
      .resolves.toEqual({ result: assignmentLabel, fromCache: true });
  },
);

it('после нового запуска учитывает сохранённый отказ до открытия кеша', async () => {
  const loadSaved = vi.fn(async () => assignmentLabel);
  const signal = new AbortController().signal;
  io.hasOfflineLabelDenial.mockResolvedValueOnce(true);
  await expect(readAssemblyLabel(labelKey, signal, { accountKey: record.accountKey, offline: true, denied: new Set(), loadSaved }))
    .rejects.toMatchObject({ status: 404 });
  expect(io.hasOfflineLabelDenial).toHaveBeenLastCalledWith(owner, labelKey, signal);
  expect(loadSaved).not.toHaveBeenCalled();
});

it('проверяет запрет в пределах текущего входа при смене сеанса одного аккаунта', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({}, { status: 404 }))
    .mockRejectedValueOnce(new TypeError('Соединение прервано.'));
  vi.stubGlobal('fetch', fetch);
  const nextOwner = { ...owner, generation: 'next' };
  io.readOfflineLabelOwner.mockResolvedValueOnce(owner).mockResolvedValueOnce(nextOwner);
  const loadSaved = vi.fn(async () => assignmentLabel);
  const signal = new AbortController().signal;
  const options = { accountKey: record.accountKey, offline: false, denied: new Set<string>(), loadSaved };
  await expect(readAssemblyLabel(labelKey, signal, options)).rejects.toMatchObject({ status: 404 });
  expect(io.recordOfflineLabelDecision).toHaveBeenLastCalledWith(owner, labelKey, 'deny', signal);
  await expect(readAssemblyLabel(labelKey, signal, options)).resolves.toEqual({ result: assignmentLabel, fromCache: true });
  expect(io.hasOfflineLabelDenial).toHaveBeenLastCalledWith(nextOwner, labelKey, signal);
});

it('закрывает результат при отзыве доступа во время чтения комплекта', async () => {
  const loadSaved = vi.fn(async () => assignmentLabel);
  const signal = new AbortController().signal;
  io.hasOfflineLabelDenial.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await expect(readAssemblyLabel(labelKey, signal, { accountKey: record.accountKey, offline: true, denied: new Set(), loadSaved }))
    .rejects.toMatchObject({ status: 404 });
  expect(loadSaved).toHaveBeenCalledOnce();
});

it.each([[200, 'allow'], [401, 'expire']])('гасит поздний HTTP %i после смены сеанса сборщика', async (status, decision) => {
  vi.stubGlobal('fetch', async () => Response.json(assignmentLabel, { status }));
  io.recordOfflineLabelDecision.mockResolvedValueOnce(false);
  const loadSaved = vi.fn(async () => assignmentLabel);
  const signal = new AbortController().signal;
  await expect(readAssemblyLabel(labelKey, signal, { accountKey: record.accountKey, offline: false, denied: new Set(), loadSaved }))
    .rejects.toMatchObject({ status: 409, message: 'Сеанс сборщика изменился. Откройте бирку повторно.' });
  expect(io.recordOfflineLabelDecision).toHaveBeenLastCalledWith(owner, labelKey, decision, signal);
  expect(loadSaved).not.toHaveBeenCalled();
});

it('закрывает бирку до запроса, если комплект уже принадлежит другой учётной записи', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  io.readOfflineLabelOwner.mockResolvedValueOnce(null);
  const loadSaved = vi.fn(async () => assignmentLabel);
  const signal = new AbortController().signal;
  await expect(readAssemblyLabel(labelKey, signal, { accountKey: record.accountKey, offline: false, denied: new Set(), loadSaved }))
    .rejects.toMatchObject({ status: 409 });
  expect(fetch).not.toHaveBeenCalled();
  expect(loadSaved).not.toHaveBeenCalled();
});
