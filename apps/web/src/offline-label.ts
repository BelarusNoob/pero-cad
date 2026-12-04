import { parseCadLabelKey } from '../../../packages/web-model/src/cad-label-key.js';
import type { CadLabelLookup } from '../../../packages/web-model/src/cad-label-types.js';
import { ApiError } from './api';
import { createPartLabelSearch } from './label-search';
import { listOfflinePackages, readOfflineFile, touchOfflinePackage } from './offline-assembly';
import type { Scene } from './types';

export async function readOfflinePartLabel(key: string, accountKey: string | undefined, origin: string,
  signal: AbortSignal, mayRead?: (id: string, revisionId: string) => boolean): Promise<CadLabelLookup> {
  signal.throwIfAborted();
  const reference = parseCadLabelKey(key);
  if (!reference) throw new ApiError(404, 'Адрес бирки не распознан.');
  if (reference.kind !== 'part') throw new ApiError(404, 'Подключитесь к сети, чтобы открыть бирку остатка.');
  if (!accountKey) throw new ApiError(404, 'Редакция этой бирки не скачана.');
  const packages = await listOfflinePackages(accountKey);
  signal.throwIfAborted();
  const record = packages.find(item => item.manifest.assignment.projectId === reference.projectId &&
    item.manifest.assignment.revision.id === reference.revisionId &&
    (mayRead?.(item.manifest.assignment.id, reference.revisionId) ?? true));
  if (!record) throw new ApiError(404, 'Редакция этой бирки не скачана.');
  const asset = await readOfflineFile(record, 'scene.json', signal);
  const scene = JSON.parse(await asset.text()) as Scene;
  signal.throwIfAborted();
  const found = await createPartLabelSearch(scene, { projectId: reference.projectId, revisionId: reference.revisionId, origin })(key);
  signal.throwIfAborted();
  if (found.status !== 'found' || found.candidates.length !== 1) throw new ApiError(404, 'Деталь не найдена в скачанной редакции.');
  const part = found.candidates[0];
  const number = part.number ?? part.modelIndex?.toString();
  if (!number) throw new ApiError(404, 'Номер детали отсутствует в скачанной редакции.');
  await touchOfflinePackage(record, signal);
  return {
    projectId: reference.projectId,
    revisionId: reference.revisionId,
    revisionNumber: record.manifest.assignment.revision.number,
    assignmentId: record.manifest.assignment.id,
    label: { kind: 'part', key, partId: part.partId, number, name: part.name,
      groupName: part.groupName, sizeMm: part.sizeMm, drawingAvailable: part.drawingAvailable },
  };
}
