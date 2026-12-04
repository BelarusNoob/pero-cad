import { useEffect, useState } from 'react';
import {
  offlineArchiveFormatHeader, offlineGzipAssemblySvg, type OfflineAssignment, type OfflinePackageRecord,
} from '../../../packages/web-model/src/assembly-offline-contract';
import { ApiError, request, unconfirmedResponse } from './api';
import { assemblyFeedbackApi } from './assembly-feedback-api';
import { syncAssemblyFeedback } from './assembly-feedback-sync';
import {
  createOfflineAssemblySvgDecoder, isOfflineAssignment, offlineContentLength, offlineNetworkTimeout, offlineNetworkWaitMs,
  readVerifiedOfflineBundle, sameOfflineAssignment,
} from './offline-assembly-bundle';
import {
  claimOfflineSync, clearDeniedOfflineOwner, discardOfflinePackage, listOfflinePackages, pendingOfflineAssemblyFeedback, promoteOfflinePackage,
  readOfflineCache, reconcileOfflinePackages, releaseOfflineSync, renewOfflineSync, settleOfflineAssemblyFeedback, startOfflinePackage,
  watchOfflineStorage, writeOfflineBlock, type OfflinePackageSuppression,
} from './offline-assembly-storage';

export { hasOfflineLabelDenial, listOfflinePackages, readOfflineFile, readOfflineIdentity, readOfflineLabelOwner, recordOfflineLabelDecision,
  removeOfflinePackage, requestOfflinePackage, setOfflineIdentity, touchOfflinePackage, type OfflinePackageSuppression } from './offline-assembly-storage';

export type OfflinePackageProgress = {
  assignmentId: string;
  revisionId: string;
  receivedBytes: number;
  totalBytes?: number;
};

export type OfflineAssemblyState = {
  packages: OfflinePackageRecord[];
  suppressed: OfflinePackageSuppression[];
  progress?: OfflinePackageProgress;
  storageFull?: boolean;
};

type State = OfflineAssemblyState & { accountKey: string };
const empty: OfflineAssemblyState = { packages: [], suppressed: [] };
const assignmentsPath = '/assembly/assignments';
const syncLockName = 'pero-offline-assembly-sync-v1';
const requestPolicy = { redirect: 'error', cache: 'no-store', mode: 'same-origin' } as const;

function accessDenied(error: unknown): error is ApiError {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

export async function withOfflineRequestTimeout<T>(signal: AbortSignal, read: (signal: AbortSignal) => Promise<T>,
  waitMs = offlineNetworkWaitMs): Promise<T> {
  signal.throwIfAborted();
  const deadline = new AbortController();
  const requestSignal = AbortSignal.any([signal, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(offlineNetworkTimeout()), waitMs);
  try {
    const value = await read(requestSignal);
    requestSignal.throwIfAborted();
    return value;
  } catch (error) {
    signal.throwIfAborted();
    // Подтверждённый ответ сервера имеет приоритет над таймаутом чтения его тела.
    if (unconfirmedResponse(error)) requestSignal.throwIfAborted();
    deadline.abort(error);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function currentAssignments(signal: AbortSignal) {
  const response = await fetch(`/api/web${assignmentsPath}`, { signal, ...requestPolicy });
  if (response.status !== 200 || response.headers.has('Content-Range')) throw new ApiError(response.status, 'Список назначений недоступен.');
  const value: unknown = await response.json();
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 1 || !('assignments' in value) ||
      !Array.isArray(value.assignments) || !value.assignments.every(isOfflineAssignment)) throw new Error('Список назначений недоступен.');
  const assignments: OfflineAssignment[] = value.assignments;
  const present = new Map(assignments.map(assignment => [assignment.id, assignment.revision.id]));
  if (present.size !== assignments.length) throw new Error('Список назначений содержит дубликаты.');
  return { assignments, present };
}

type Lease = NonNullable<Awaited<ReturnType<typeof claimOfflineSync>>>;

async function download(assignment: OfflineAssignment, lease: Lease, signal: AbortSignal, progress: (value: OfflinePackageProgress) => void) {
  const id = await startOfflinePackage(lease, assignment, signal);
  if (!id) return;
  let response: Response | undefined;
  try {
    signal.throwIfAborted();
    let totalBytes: number | undefined;
    const report = (receivedBytes: number) => progress({ assignmentId: assignment.id, revisionId: assignment.revision.id, receivedBytes, totalBytes });
    report(0);
    const path = `${assignmentsPath}/${encodeURIComponent(assignment.id)}`;
    const decoder = createOfflineAssemblySvgDecoder();
    const archive = decoder ? { headers: { [offlineArchiveFormatHeader]: offlineGzipAssemblySvg } } : undefined;
    if (decoder) void decoder.readable.cancel().catch(() => undefined);
    response = await withOfflineRequestTimeout(signal, active =>
      fetch(`/api/web${path}/revisions/${encodeURIComponent(assignment.revision.id)}/offline`,
        { signal: active, ...requestPolicy, ...archive }));
    if (!response.ok) throw new ApiError(response.status, 'Не удалось скачать комплект.');
    totalBytes = offlineContentLength(response);
    if (totalBytes !== undefined) report(0);
    let updated = 0;
    const manifest = await readVerifiedOfflineBundle(response, assignment, signal, (file, index, blob) => {
      signal.throwIfAborted();
      return writeOfflineBlock(lease, id, file, index, blob);
    }, received => {
      const now = performance.now();
      if (now - updated >= 200 || received === totalBytes) { updated = now; report(received); }
    });
    const live = await withOfflineRequestTimeout(signal, active => request<{ assignment: unknown }>(path, { signal: active, ...requestPolicy }));
    if (!isOfflineAssignment(live.assignment) || !sameOfflineAssignment(live.assignment, manifest.assignment)) {
      throw new ApiError(409, 'Редакция назначения уже сменилась.');
    }
    await promoteOfflinePackage(lease, id, manifest, signal);
  } catch (error) {
    void response?.body?.cancel(error).catch(() => undefined);
    // Завершение аренды также очищает незавершённый пакет, если первый вызов не удался.
    await discardOfflinePackage(lease, id).catch(() => undefined);
    throw error;
  }
}

export async function synchronizeOfflineAssemblies(accountKey: string, signal: AbortSignal,
  onProgress: (progress?: OfflinePackageProgress) => void, onAccessDenied?: (error: ApiError) => void): Promise<boolean | undefined> {
  signal.throwIfAborted();
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks) return syncWithLease(accountKey, false, signal, onProgress, onAccessDenied);
  return locks.request(syncLockName, { mode: 'exclusive', ifAvailable: true }, lock => {
    if (!lock) return;
    signal.throwIfAborted();
    return syncWithLease(accountKey, true, signal, onProgress, onAccessDenied);
  });
}

async function syncWithLease(accountKey: string, browserLock: boolean, signal: AbortSignal,
  onProgress: (progress?: OfflinePackageProgress) => void, onAccessDenied?: (error: ApiError) => void) {
  const lease = await claimOfflineSync(accountKey, browserLock, signal);
  if (!lease) return;
  const work = new AbortController();
  const abort = () => work.abort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const timer = setInterval(() => { void renewOfflineSync(lease).catch(error => work.abort(error)); }, 30_000);
  try {
    work.signal.throwIfAborted();
    const { assignments, present } = await withOfflineRequestTimeout(work.signal, currentAssignments);
    await reconcileOfflinePackages(lease, present, work.signal);
    const feedback = await pendingOfflineAssemblyFeedback(lease, work.signal);
    try {
      await syncAssemblyFeedback(feedback, work.signal, {
        send: (entry, signal) => withOfflineRequestTimeout(signal, active => assemblyFeedbackApi.send(entry, active)),
        settle: (entry, state, signal) => settleOfflineAssemblyFeedback(lease, entry.operationId, state, signal),
      });
    } catch (error) {
      if (work.signal.aborted || accessDenied(error)) throw error;
      // Замечание остаётся в очереди до подтверждения. Комплекты обновляются независимо.
    }
    const downloaded = new Map((await listOfflinePackages(accountKey)).map(item => [item.manifest.assignment.id, item.manifest.assignment]));
    let storageFull = false;
    for (const assignment of assignments) {
      work.signal.throwIfAborted();
      const cached = downloaded.get(assignment.id);
      if (cached && sameOfflineAssignment(cached, assignment)) continue;
      try { await download(assignment, lease, work.signal, onProgress); }
      catch (error) {
        if (work.signal.aborted || (error instanceof DOMException && error.name === 'AbortError') || accessDenied(error)) throw error;
        if (error instanceof DOMException && error.name === 'QuotaExceededError') storageFull = true;
      } finally { onProgress(undefined); }
    }
    return storageFull;
  } catch (error) {
    if (!work.signal.aborted && accessDenied(error) && await clearDeniedOfflineOwner(lease, work.signal) && !work.signal.aborted) {
      onAccessDenied?.(error);
    }
    throw error;
  } finally {
    clearInterval(timer);
    signal.removeEventListener('abort', abort);
    await releaseOfflineSync(lease);
  }
}

export function useOfflineAssemblies(accountKey: string | undefined, canSync: boolean, onAccessDenied?: (error: ApiError) => void): OfflineAssemblyState {
  const [state, setState] = useState<State>();
  useEffect(() => {
    if (!accountKey) return;
    const key = accountKey;
    let current = true;
    let refreshId = 0;
    let running: AbortController | undefined;
    let downloading: OfflinePackageProgress | undefined;
    let pending = false;
    let leavingPage = false;

    function update(changes: Partial<OfflineAssemblyState>) {
      if (!current) return;
      setState(previous => ({ ...(previous?.accountKey === key ? previous : empty), accountKey: key, ...changes }));
    }

    function refreshPackages() {
      const id = ++refreshId;
      void readOfflineCache(key).then(cache => {
        if (!current || id !== refreshId) return;
        if (cache.suppressed.some(row => row.assignmentId === downloading?.assignmentId && row.revisionId === downloading.revisionId)) {
          pause();
        }
        update(cache);
      }, () => {
        if (current && id === refreshId) setState(undefined);
      });
    }

    function schedule() {
      if (!current || leavingPage || !canSync || !navigator.onLine || document.hidden) return;
      if (running) { pending = true; return; }
      const controller = new AbortController();
      running = controller;
      void synchronizeOfflineAssemblies(key, controller.signal, progress => {
        if (!controller.signal.aborted) {
          downloading = progress;
          update({ progress });
        }
      }, error => {
        if (current && !controller.signal.aborted) onAccessDenied?.(error);
      }).then(storageFull => {
        if (!controller.signal.aborted && storageFull !== undefined) update({ storageFull });
      }).catch(() => undefined).finally(() => {
        if (!current) return;
        running = undefined;
        downloading = undefined;
        refreshPackages();
        if (pending) { pending = false; schedule(); }
      });
    }

    function pause() {
      running?.abort();
      downloading = undefined;
      update({ progress: undefined });
    }

    function refreshVisible() {
      if (document.hidden) return;
      refreshPackages();
      schedule();
    }

    function onPageHide() {
      leavingPage = true;
      pending = false;
      pause();
    }

    function onPageShow() {
      leavingPage = false;
      refreshVisible();
    }

    let serviceWorker: ServiceWorkerContainer | undefined;
    try { serviceWorker = navigator.serviceWorker; } catch { /* Сверка через события сети остаётся доступна. */ }
    function onWorkerMessage(event: MessageEvent<unknown>) {
      const controller = serviceWorker?.controller;
      if (!controller || event.source !== controller) return;
      const data = event.data;
      if (data && typeof data === 'object' && Object.keys(data).length === 1 && 'type' in data &&
          data.type === 'assembly-assignment') schedule();
    }

    const unwatch = watchOfflineStorage(() => { refreshPackages(); schedule(); });
    refreshPackages();
    schedule();
    const timer = window.setInterval(refreshVisible, 45_000);
    window.addEventListener('online', refreshVisible);
    window.addEventListener('offline', pause);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', refreshVisible);
    serviceWorker?.addEventListener('message', onWorkerMessage);
    return () => {
      current = false;
      unwatch();
      running?.abort();
      window.clearInterval(timer);
      window.removeEventListener('online', refreshVisible);
      window.removeEventListener('offline', pause);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', refreshVisible);
      serviceWorker?.removeEventListener('message', onWorkerMessage);
    };
  }, [accountKey, canSync, onAccessDenied]);

  if (state?.accountKey !== accountKey || !state) return empty;
  return { packages: state.packages, suppressed: state.suppressed, progress: canSync ? state.progress : undefined, storageFull: state.storageFull };
}
