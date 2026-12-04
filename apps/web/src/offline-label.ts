import { parseCadLabelKey } from '../../../packages/web-model/src/cad-label-key.js';
import type { CadLabelLookup } from '../../../packages/web-model/src/cad-label-types.js';
import { ApiError, unconfirmedResponse } from './api';
import { readCadLabel } from './cad-label-api';
import { createPartLabelSearch } from './label-search';
import { hasOfflineLabelDenial, listOfflinePackages, readOfflineFile, readOfflineLabelOwner, recordOfflineLabelDecision, touchOfflinePackage,
  withOfflineRequestTimeout } from './offline-assembly';
import type { Scene } from './types';

export type CadLabelRead = { result: CadLabelLookup; fromCache: boolean };
type AssemblyLabelReadOptions = {
  accountKey: string;
  offline: boolean;
  denied: Set<string>;
  loadSaved: (key: string, signal: AbortSignal) => Promise<CadLabelLookup>;
};
const labelSessionChanged = () => new ApiError(409, 'Сеанс сборщика изменился. Откройте бирку повторно.');

export async function readAssemblyLabel(key: string, signal: AbortSignal,
  { accountKey, offline, denied, loadSaved }: AssemblyLabelReadOptions): Promise<CadLabelRead> {
  const owner = await readOfflineLabelOwner(accountKey, signal).catch(() => undefined);
  signal.throwIfAborted();
  if (owner === null) throw labelSessionChanged();
  const decisionKey = owner && JSON.stringify([owner.generation, key]);
  const persist = async (decision: 'allow' | 'deny' | 'expire') => {
    if (!owner) return;
    const applied = await recordOfflineLabelDecision(owner, key, decision, signal).catch(() => undefined);
    signal.throwIfAborted();
    if (applied === false) throw labelSessionChanged();
  };
  let live: CadLabelLookup | undefined;
  if (!offline) {
    try {
      live = await withOfflineRequestTimeout(signal, active => readCadLabel(key, active), 10_000);
    } catch (failure) {
      signal.throwIfAborted();
      const completedResponse = failure instanceof ApiError && failure.status >= 200 && failure.status < 300;
      if (completedResponse || !unconfirmedResponse(failure)) {
        if (decisionKey) denied.add(decisionKey);
        await persist(failure instanceof ApiError && failure.status === 401 ? 'expire' : 'deny');
        signal.throwIfAborted();
        throw failure;
      }
    }
  }
  if (live) {
    await persist('allow');
    signal.throwIfAborted();
    if (decisionKey) denied.delete(decisionKey);
    return { result: live, fromCache: false };
  }
  if (!owner || !decisionKey || denied.has(decisionKey) || await hasOfflineLabelDenial(owner, key, signal)) {
    throw new ApiError(404, 'Бирка недоступна.');
  }
  const result = await loadSaved(key, signal);
  if (denied.has(decisionKey) || await hasOfflineLabelDenial(owner, key, signal)) throw new ApiError(404, 'Бирка недоступна.');
  return { result, fromCache: true };
}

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
