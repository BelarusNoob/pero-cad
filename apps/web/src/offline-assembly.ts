import { useEffect, useState } from 'react';
import type { OfflineAssignment, OfflinePackageRecord } from '../../../packages/web-model/src/assembly-offline-contract';
import { ApiError, request } from './api';
import { assemblyFeedbackApi } from './assembly-feedback-api';
import { syncAssemblyFeedback } from './assembly-feedback-sync';
import { isOfflineAssignment, offlineContentLength, readVerifiedOfflineBundle, sameOfflineAssignment } from './offline-assembly-bundle';
import {
  claimOfflineSync, clearDeniedOfflineOwner, discardOfflinePackage, listOfflinePackages, pendingOfflineAssemblyFeedback, promoteOfflinePackage,
  reconcileOfflinePackages, releaseOfflineSync, renewOfflineSync, settleOfflineAssemblyFeedback, startOfflinePackage, watchOfflineStorage, writeOfflineBlock,
} from './offline-assembly-storage';

export { listOfflinePackages, readOfflineFile, readOfflineIdentity, setOfflineIdentity } from './offline-assembly-storage';

export type OfflinePackageProgress = {
  assignmentId: string;
  revisionId: string;
  receivedBytes: number;
  totalBytes?: number;
};

export type OfflineAssemblyState = {
  packages: OfflinePackageRecord[];
  progress?: OfflinePackageProgress;
};

type State = OfflineAssemblyState & { accountKey: string };
const empty: OfflineAssemblyState = { packages: [] };
const assignmentsPath = '/assembly/assignments';
const requestPolicy = { redirect: 'error', cache: 'no-store', mode: 'same-origin' } as const;

function accessDenied(error: unknown): error is ApiError {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

async function currentAssignments(signal: AbortSignal) {
  const response = await fetch(`/api/web${assignmentsPath}`, { signal, ...requestPolicy });
  if (response.status !== 200 || response.headers.has('Content-Range')) throw new ApiError(response.status, 'Список назначений недоступен.');
  const value: unknown = await response.json();
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 1 || !('assignments' in value) ||
      !Array.isArray(value.assignments) || !value.assignments.every(isOfflineAssignment)) throw new Error('Список назначений недоступен.');
  const assignments: OfflineAssignment[] = value.assignments;
  const present = new Set(assignments.map(assignment => assignment.id));
  if (present.size !== assignments.length) throw new Error('Список назначений содержит дубликаты.');
  return { assignments, present };
}

type Lease = NonNullable<Awaited<ReturnType<typeof claimOfflineSync>>>;

async function download(assignment: OfflineAssignment, lease: Lease, signal: AbortSignal, progress: (value: OfflinePackageProgress) => void) {
  const id = await startOfflinePackage(lease);
  try {
    signal.throwIfAborted();
    const path = `${assignmentsPath}/${encodeURIComponent(assignment.id)}`;
    const response = await fetch(`/api/web${path}/revisions/${encodeURIComponent(assignment.revision.id)}/offline`, { signal, ...requestPolicy });
    if (!response.ok) throw new ApiError(response.status, 'Не удалось скачать комплект.');
    const totalBytes = offlineContentLength(response);
    const report = (receivedBytes: number) => progress({ assignmentId: assignment.id, revisionId: assignment.revision.id, receivedBytes, totalBytes });
    report(0);
    let updated = 0;
    const manifest = await readVerifiedOfflineBundle(response, assignment, signal, (file, index, blob) => {
      signal.throwIfAborted();
      return writeOfflineBlock(lease, id, file, index, blob);
    }, received => {
      const now = performance.now();
      if (now - updated >= 200 || received === totalBytes) { updated = now; report(received); }
    });
    const live = await request<{ assignment: unknown }>(path, { signal, ...requestPolicy });
    if (!isOfflineAssignment(live.assignment) || !sameOfflineAssignment(live.assignment, manifest.assignment)) {
      throw new ApiError(409, 'Редакция назначения уже сменилась.');
    }
    await promoteOfflinePackage(lease, id, manifest, signal);
  } catch (error) {
    // Завершение аренды также очищает незавершённый пакет, если первый вызов не удался.
    await discardOfflinePackage(lease, id).catch(() => undefined);
    throw error;
  }
}

export async function synchronizeOfflineAssemblies(accountKey: string, signal: AbortSignal,
  onProgress: (progress?: OfflinePackageProgress) => void, onAccessDenied?: (error: ApiError) => void) {
  const lease = await claimOfflineSync(accountKey);
  if (!lease) return;
  const work = new AbortController();
  const abort = () => work.abort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const timer = setInterval(() => { void renewOfflineSync(lease).catch(error => work.abort(error)); }, 30_000);
  try {
    work.signal.throwIfAborted();
    const { assignments, present } = await currentAssignments(work.signal);
    await reconcileOfflinePackages(lease, present, work.signal);
    const feedback = await pendingOfflineAssemblyFeedback(lease, work.signal);
    try {
      await syncAssemblyFeedback(feedback, work.signal, {
        send: assemblyFeedbackApi.send,
        settle: (entry, state, signal) => settleOfflineAssemblyFeedback(lease, entry.operationId, state, signal),
      });
    } catch (error) {
      if (work.signal.aborted || accessDenied(error)) throw error;
      // Замечание остаётся в очереди до подтверждения. Комплекты обновляются независимо.
    }
    const downloaded = new Map((await listOfflinePackages(accountKey)).map(item => [item.manifest.assignment.id, item.manifest.assignment]));
    for (const assignment of assignments) {
      work.signal.throwIfAborted();
      const cached = downloaded.get(assignment.id);
      if (cached && sameOfflineAssignment(cached, assignment)) continue;
      try { await download(assignment, lease, work.signal, onProgress); }
      catch (error) {
        if (work.signal.aborted || (error instanceof DOMException && error.name === 'AbortError') || accessDenied(error)) throw error;
      } finally { onProgress(undefined); }
    }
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
    let pending = false;

    function refreshPackages() {
      const id = ++refreshId;
      void listOfflinePackages(key).then(packages => {
        if (current && id === refreshId) setState(previous => ({ accountKey: key, packages, progress: previous?.accountKey === key ? previous.progress : undefined }));
      }, () => {
        if (current && id === refreshId) setState(undefined);
      });
    }

    function schedule() {
      if (!current || !canSync || !navigator.onLine || document.hidden) return;
      if (running) { pending = true; return; }
      const controller = new AbortController();
      running = controller;
      void synchronizeOfflineAssemblies(key, controller.signal, progress => {
        if (current && !controller.signal.aborted) setState(previous => ({ accountKey: key,
          packages: previous?.accountKey === key ? previous.packages : [], progress }));
      }, error => {
        if (current && !controller.signal.aborted) onAccessDenied?.(error);
      }).catch(() => undefined).finally(() => {
        if (!current) return;
        running = undefined;
        refreshPackages();
        if (pending) { pending = false; schedule(); }
      });
    }

    function pause() {
      running?.abort();
      if (current) setState(previous => previous?.accountKey === key && previous.progress ? { ...previous, progress: undefined } : previous);
    }

    const unwatch = watchOfflineStorage(() => { refreshPackages(); schedule(); });
    refreshPackages();
    schedule();
    const timer = canSync ? window.setInterval(schedule, 45_000) : undefined;
    window.addEventListener('online', schedule);
    window.addEventListener('offline', pause);
    document.addEventListener('visibilitychange', schedule);
    return () => {
      current = false;
      unwatch();
      running?.abort();
      if (timer !== undefined) window.clearInterval(timer);
      window.removeEventListener('online', schedule);
      window.removeEventListener('offline', pause);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [accountKey, canSync, onAccessDenied]);

  if (state?.accountKey !== accountKey || !state) return empty;
  return { packages: state.packages, progress: canSync ? state.progress : undefined };
}
