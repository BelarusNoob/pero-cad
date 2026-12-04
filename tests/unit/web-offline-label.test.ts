import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { OfflinePackageRecord } from '../../packages/web-model/src/assembly-offline-contract.js';
import { readOfflinePartLabel } from '../../apps/web/src/offline-label.js';

const io = vi.hoisted(() => ({ listOfflinePackages: vi.fn(), readOfflineFile: vi.fn(), touchOfflinePackage: vi.fn() }));
vi.mock('../../apps/web/src/offline-assembly.js', () => io);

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
