import { ActionIcon, Alert, Button, Drawer, Group, Loader, Stack, Text, Title } from '@mantine/core';
import { ArrowLeft, ClipboardList, FilePenLine, Layers, MessageSquare, ScanLine } from 'lucide-react';
import { lazy, Suspense, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { offlineTexturePath } from '../../../packages/web-model/src/assembly-offline-contract.js';
import type { OfflinePackageRecord } from '../../../packages/web-model/src/assembly-offline-contract.js';
import { ApiError, errorText, request, unconfirmedResponse } from './api';
import { AssemblyDocumentsDialog } from './AssemblyDocumentsDialog';
import { AssemblyFeedbackDialog } from './AssemblyFeedbackDialog';
import { exactOfflineAssignment, readOfflineAssemblyJson } from './assembly-offline-assets';
import { ownerArchivedImage } from './decor-assets';
import type { ArchivedAppearance } from './decor-assets';
import { quantity, revisionNumber } from './format';
import { ImportMachiningNotice } from './ImportMachiningNotice';
import type { PartLabelCandidate } from './label-scan-types';
import type { CompactWorkspaceActions } from './ModelView';
import { ModelToolsAside, ModelWorkspaceLayout, useCompactWorkspace } from './ModelWorkspaceLayout';
import { readOfflineFile, touchOfflinePackage, withOfflineRequestTimeout } from './offline-assembly';
import type { OfflinePackageProgress } from './offline-assembly';
import { isOfflineAssignment } from './offline-assembly-bundle';
import { PartDrawingDialog } from './PartDrawingDialog';
import type { PartDrawingTarget } from './part-drawing-api';
import { ProductionSheetDialog } from './ProductionSheetDialog';
import { usePwaInstall } from './pwa-install';
import type { Scene } from './types';
import type { SessionExpired } from './use-cad-read';
import { useArchivedTextures } from './use-decor-images';
import { loadModelView } from './Workspace';
import './assigned-assembly.css';

export type TrackAssignmentRequest = (signal: AbortSignal) => () => boolean;

export type AssemblyAssignment = {
  id: string;
  projectId: string;
  projectName: string;
  revision: { id: string; number: number };
  assignedAt: string;
};

const collectionPath = '/assembly/assignments';
const assignmentPath = (id: string) => `${collectionPath}/${encodeURIComponent(id)}`;
const accessWaitMs = 10_000;
const ModelView = lazy(loadModelView);
const LabelScanDialog = lazy(() => import('./LabelScanDialog').then(module => ({ default: module.LabelScanDialog })));

export function readAssignments(signal: AbortSignal) {
  return withOfflineRequestTimeout(signal, async read => {
    const result = await request<{ assignments: AssemblyAssignment[] }>(collectionPath, { signal: read, redirect: 'error' });
    if (!Array.isArray(result.assignments) || !result.assignments.every(isOfflineAssignment))
      throw new ApiError(200, 'Не удалось прочитать список назначений.');
    return result;
  }, accessWaitMs);
}

function accessDenied(failure: unknown): failure is ApiError {
  return failure instanceof ApiError && [401, 403, 404, 410].includes(failure.status);
}

async function readAssemblyGlb(path: string, signal: AbortSignal) {
  const response = await fetch('/api/web' + path, { signal, mode: 'same-origin', cache: 'no-store', redirect: 'error' });
  if (!response.ok) throw new ApiError(response.status, 'Не удалось загрузить назначенную модель.');
  return response.arrayBuffer();
}

function ModelLoading() {
  return <div className="pero-access-loading" role="status"><Loader size="sm" /><Text size="sm">Загрузка назначенной модели…</Text></div>;
}

export function OfflineAssignmentStatus({ assignment, record, progress }: {
  assignment: AssemblyAssignment;
  record?: OfflinePackageRecord;
  progress?: OfflinePackageProgress;
}) {
  const { worker } = usePwaInstall();
  const shellReady = worker === 'ready';
  const shellStatus = worker === 'registering' ? 'Готовим запуск без сети…' : 'Запуск без сети недоступен.';
  const cached = record?.manifest.assignment.id === assignment.id ? record.manifest.assignment.revision : undefined;
  const downloading = progress?.assignmentId === assignment.id && progress.revisionId === assignment.revision.id ? progress : undefined;
  const percent = downloading?.totalBytes && downloading.totalBytes > 0
    ? Math.max(0, Math.min(100, Math.floor(100 * downloading.receivedBytes / downloading.totalBytes))) : undefined;
  return <>
    {cached && <Text size="sm" className="pero-access-context" role="status" data-offline-ready={shellReady ? cached.id : undefined}>
      {shellReady ? `Офлайн-редакция ${revisionNumber(cached.number)}` : `Редакция ${revisionNumber(cached.number)} скачана. ${shellStatus}`}
    </Text>}
    {downloading && <Text size="sm" className="pero-access-context" role="status">
      Загружаем офлайн-редакцию {revisionNumber(assignment.revision.number)} · {percent === undefined
        ? `${quantity(downloading.receivedBytes / 1024 / 1024)} МиБ` : `${percent} %`}
    </Text>}
  </>;
}

type AssignmentAssets = { scene: Scene; glb: ArrayBuffer; appearance: ArchivedAppearance };

async function offlineAssemblyModel(record: OfflinePackageRecord, assignmentId: string, revisionId: string, signal: AbortSignal): Promise<AssignmentAssets> {
  exactOfflineAssignment(record, assignmentId, revisionId);
  const [scene, bytes, appearance] = await Promise.all([
    readOfflineAssemblyJson<Scene>(record, 'scene.json', signal),
    readOfflineFile(record, 'model.glb', signal),
    readOfflineAssemblyJson<ArchivedAppearance>(record, 'appearance.json', signal),
  ]);
  if (scene.units !== 'mm' || !Array.isArray(scene.panels) || !Array.isArray(appearance.overrides) ||
    bytes.type !== 'model/gltf-binary' || !bytes.size) throw new ApiError(422, 'Модель офлайн-комплекта повреждена.');
  const glb = await bytes.arrayBuffer();
  await touchOfflinePackage(record, signal);
  return { scene, glb, appearance };
}

function AssignedAssemblyModel({ assignment, dark, onFailure, trackRequest, focusPartId, focusPartKey, scan, offline: initialOffline,
  compact, compactActions, fallbackActions, viewportScan, sidebarNotices }: {
  assignment: AssemblyAssignment;
  dark: boolean;
  onFailure: (revisionId: string, failure: unknown) => void;
  trackRequest: TrackAssignmentRequest;
  focusPartId?: string;
  focusPartKey?: number;
  offline?: OfflinePackageRecord;
  scan?: { onPick: (part: PartLabelCandidate) => void; onClose: () => void; focusAfterClose: () => HTMLButtonElement | null };
  compact: boolean;
  compactActions?: CompactWorkspaceActions;
  fallbackActions?: ReactNode;
  viewportScan?: ReactNode;
  sidebarNotices: HTMLDivElement | null;
}) {
  const { id, number } = assignment.revision;
  const path = `${assignmentPath(assignment.id)}/revisions/${encodeURIComponent(id)}`;
  // Ключ модели меняется при смене аккаунта, редакции, пакета или режима доступа.
  const [offline] = useState(initialOffline);
  const [assets, setAssets] = useState<AssignmentAssets>();
  const [failureMessage, setFailureMessage] = useState('');
  const [attempt, setAttempt] = useState(0);

  useLayoutEffect(() => {
    const abort = new AbortController();
    const current = trackRequest(abort.signal);
    async function open() {
      if (!current()) return;
      try {
        if (offline) {
          const assets = await offlineAssemblyModel(offline, assignment.id, id, abort.signal);
          if (current()) setAssets(assets);
          return;
        }
        const [scene, glb, appearance] = await Promise.all([
          request<Scene>(path + '/scene', { signal: abort.signal, redirect: 'error' }),
          readAssemblyGlb(path + '/glb', abort.signal),
          request<ArchivedAppearance>(path + '/appearance', { signal: abort.signal, redirect: 'error' }),
        ]);
        if (current()) setAssets({ scene, glb, appearance });
      } catch (failure) {
        if (current()) {
          if (!offline && accessDenied(failure)) onFailure(id, failure);
          else setFailureMessage(errorText(failure));
        }
        abort.abort();
      }
    }
    void open();
    return () => abort.abort();
  }, [path, id, assignment.id, onFailure, trackRequest, offline, attempt]);

  const readImage = useCallback(async (hash: string, signal: AbortSignal) => {
    const current = trackRequest(signal);
    if (!current()) throw new DOMException('Запрос отменён.', 'AbortError');
    try {
      if (offline) {
        const image = await readOfflineFile(offline, offlineTexturePath(hash.toLowerCase()), signal);
        if (!current()) throw new DOMException('Запрос отменён.', 'AbortError');
        if (!['image/jpeg', 'image/png', 'image/webp'].includes(image.type) || !image.size) throw new Error('Изображение офлайн-комплекта повреждено.');
        return { image };
      }
      const image = await ownerArchivedImage(`${path}/appearance/images/${encodeURIComponent(hash)}`, signal);
      if (!current()) throw new DOMException('Запрос отменён.', 'AbortError');
      return image;
    } catch (failure) {
      if (!offline && current() && accessDenied(failure)) onFailure(id, failure);
      throw failure;
    }
  }, [path, id, onFailure, trackRequest, offline]);
  const { textures, failed, retry } = useArchivedTextures(assets?.appearance, readImage);
  if (failureMessage) return <>
    <Alert color="red" role="alert" title={offline ? 'Не удалось открыть сохранённую модель' : 'Не удалось открыть назначенную модель'}>
      <Text size="sm">{failureMessage}</Text>
      <Button type="button" variant="subtle" size="sm" onClick={() => {
        setFailureMessage('');
        setAttempt(value => value + 1);
      }}>Повторить</Button>
    </Alert>
    {fallbackActions}
  </>;
  const loading = <><ModelLoading />{fallbackActions}</>;
  if (!assets) return loading;

  const machiningNotice = <ImportMachiningNotice scene={assets.scene} iconOnly={compact} />;
  const textureNotice = failed && <Alert color="yellow">
    <Text size="sm">Не удалось загрузить сохранённые декоры.</Text>
    <Button type="button" variant="subtle" size="compact-sm" onClick={retry}>Повторить</Button>
  </Alert>;
  return <>
    {!compact && sidebarNotices && createPortal(<>{machiningNotice}{textureNotice}</>, sidebarNotices)}
    {compact && textureNotice}
    {scan && <Suspense fallback={<div className="cad-status" role="status">Загружаем считывание бирок…</div>}>
      <LabelScanDialog scene={assets.scene} projectId={assignment.projectId} revisionId={id} number={number} {...scan} />
    </Suspense>}
    <Suspense fallback={loading}>
      <ModelView revision={{ id, number, scene: assets.scene, glb: { url: '/api/web' + path + '/glb' } }}
        dark={dark} allowLegacyMaterials={false} allowEmptyScene initialView="perspective" initialDimensions={false}
        preloadedGlb={assets.glb} reviewAppearance={{ textures }}
        focusPartId={focusPartId} focusPartKey={focusPartKey} compactWorkspace={compact} compactActions={compactActions}
        fallbackActions={fallbackActions} viewportActions={compact &&
          <Group gap={6} className="cad-viewport-utilities" data-viewport-obstacle>
            {machiningNotice}{viewportScan}
          </Group>} />
    </Suspense>
  </>;
}

type AssignmentAccess = { phase: 'loading' | 'offline' | 'unavailable' | 'denied' } | { phase: 'ready'; assignment: AssemblyAssignment };

export function AssignedAssembly({ assignmentId, dark, trackRequest, onExpired, onAssignments, onAccessRead, onAssetDenied, expectedRevisionId, focusPartId, offline,
  feedbackAccountKey }: {
  assignmentId: string;
  dark: boolean;
  trackRequest: TrackAssignmentRequest;
  onExpired: SessionExpired;
  onAssignments: () => void;
  onAccessRead: (id: string, allowed: boolean) => void;
  onAssetDenied: (id: string, revisionId: string) => void;
  expectedRevisionId?: string;
  focusPartId?: string;
  offline?: { active: boolean; record?: OfflinePackageRecord; progress?: OfflinePackageProgress };
  feedbackAccountKey?: string;
}) {
  const compact = useCompactWorkspace();
  const [access, setAccess] = useState<AssignmentAccess>({ phase: 'loading' });
  const [sheetOpenFor, setSheetOpenFor] = useState<string>();
  const [drawingOpen, setDrawingOpen] = useState<{ scope: string; kind: 'part' | 'assembly'; initialPartId?: string }>();
  const [scanOpenFor, setScanOpenFor] = useState<string>();
  const [feedbackOpenFor, setFeedbackOpenFor] = useState<string>();
  const [fallbackOpenFor, setFallbackOpenFor] = useState<string>();
  const [sidebarNotices, setSidebarNotices] = useState<HTMLDivElement | null>(null);
  const [scannedPart, setScannedPart] = useState<{ scope: string; partId: string; key: number }>();
  const scanKey = useRef(0);
  const sheetTrigger = useRef<HTMLButtonElement>(null);
  const drawingTrigger = useRef<HTMLButtonElement>(null);
  const assemblyTrigger = useRef<HTMLButtonElement>(null);
  const scanTrigger = useRef<HTMLButtonElement>(null);
  const viewportScanTrigger = useRef<HTMLButtonElement>(null);
  const feedbackTrigger = useRef<HTMLButtonElement>(null);
  const fallbackTrigger = useRef<HTMLButtonElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const workspace = useRef<HTMLElement>(null);
  const actionOrigin = useRef<(() => HTMLButtonElement | null) | null>(null);
  const focusAfterAction = useCallback((fallback: HTMLButtonElement | null, section: 'drawings' | 'project' = 'drawings') => {
    const root = workspace.current;
    return [
      actionOrigin.current?.(),
      fallback,
      fallbackTrigger.current,
      root?.querySelector<HTMLButtonElement>(`[data-model-tool-section="${section}"]`),
      root?.querySelector<HTMLButtonElement>('.model-workspace-tools [role="tab"][aria-selected="true"]'),
      root?.querySelector<HTMLButtonElement>('.viewer-tools-trigger'),
    ].find(button => button?.isConnected && !button.closest('[inert]') && button.getClientRects().length) ?? backButton.current;
  }, []);
  const focusAfterSheet = useCallback(() => focusAfterAction(sheetTrigger.current), [focusAfterAction]);
  const focusAfterDrawing = useCallback(() => focusAfterAction(drawingTrigger.current), [focusAfterAction]);
  const focusAfterAssembly = useCallback(() => focusAfterAction(assemblyTrigger.current), [focusAfterAction]);
  const focusAfterScan = useCallback(() => focusAfterAction(scanTrigger.current ?? viewportScanTrigger.current), [focusAfterAction]);
  const focusAfterFeedback = useCallback(() => focusAfterAction(feedbackTrigger.current, 'project'), [focusAfterAction]);
  const activeRevision = useRef<string | undefined>(undefined);
  const observedRevision = useRef<string | undefined>(undefined);
  const blockedRevision = useRef<string | undefined>(undefined);
  const denied = useRef(false);
  const refreshAccess = useRef<() => void>(() => {});
  const networkOffline = offline?.active === true;
  const offlineOnly = networkOffline || access.phase === 'offline';
  const record = offline?.record;
  const cachedPackage = record?.manifest.assignment.id === assignmentId &&
    (feedbackAccountKey === undefined || record.accountKey === feedbackAccountKey) ? record : undefined;

  const trackSheetRequest = useCallback((signal: AbortSignal) => {
    const current = trackRequest(signal);
    const revisionId = activeRevision.current;
    return () => revisionId !== undefined && activeRevision.current === revisionId && current();
  }, [trackRequest]);

  const hide = useCallback((phase: 'offline' | 'unavailable' | 'denied') => {
    activeRevision.current = undefined;
    setAccess({ phase });
  }, []);

  const onAssetFailure = useCallback((revisionId: string, failure: unknown) => {
    if (activeRevision.current !== revisionId) return;
    if (accessDenied(failure)) {
      onAssetDenied(assignmentId, revisionId);
      blockedRevision.current = revisionId;
      hide('denied');
      if (failure.status === 401) {
        denied.current = true;
        onExpired(failure);
      } else {
        refreshAccess.current();
      }
    } else hide('unavailable');
  }, [assignmentId, hide, onAssetDenied, onExpired]);

  const onSheetAccessFailure = useCallback((revisionId: string, failure: ApiError) => {
    if (failure.status === 409) refreshAccess.current();
    else onAssetFailure(revisionId, failure);
  }, [onAssetFailure]);

  const onDrawingAccessFailure = useCallback((failure: ApiError) => {
    if (failure.status === 409 || failure.status === 412) refreshAccess.current();
    else if (activeRevision.current) onAssetFailure(activeRevision.current, failure);
  }, [onAssetFailure]);

  useLayoutEffect(() => {
    if (networkOffline) {
      activeRevision.current = undefined;
      return;
    }
    if (!assignmentId) {
      denied.current = true;
      hide('denied');
      return;
    }
    if (denied.current) return;
    activeRevision.current = undefined;
    if (!blockedRevision.current) setAccess({ phase: 'loading' });
    const scope = new AbortController();
    const current = trackRequest(scope.signal);
    let checking: AbortController | undefined;

    function cancelCheck() {
      checking?.abort();
      checking = undefined;
    }

    function disconnected() {
      cancelCheck();
      if (current() && !denied.current && !blockedRevision.current) hide('offline');
    }

    async function refresh() {
      if (!current() || checking || denied.current) return;
      if (!navigator.onLine) { disconnected(); return; }
      const read = new AbortController();
      checking = read;
      try {
        const { assignment } = await withOfflineRequestTimeout(read.signal, active =>
          request<{ assignment: AssemblyAssignment }>(assignmentPath(assignmentId), {
            signal: active, redirect: 'error',
          }), accessWaitMs);
        if (!current() || read.signal.aborted || denied.current) return;
        if (!isOfflineAssignment(assignment)) throw new ApiError(200, 'Не удалось прочитать назначение.');
        if (assignment.id !== assignmentId) throw new ApiError(404, 'Назначение недоступно.');
        if (assignment.revision.id === blockedRevision.current) { hide('denied'); return; }
        blockedRevision.current = undefined;
        activeRevision.current = assignment.revision.id;
        observedRevision.current = assignment.revision.id;
        onAccessRead(assignmentId, true);
        setAccess({ phase: 'ready', assignment });
      } catch (failure) {
        if (!current() || read.signal.aborted || denied.current) return;
        if (accessDenied(failure)) {
          denied.current = true;
          onAccessRead(assignmentId, false);
          hide('denied');
          if (failure.status === 401) onExpired(failure);
        } else if (blockedRevision.current) hide('denied');
        else hide(unconfirmedResponse(failure) ? 'offline' : 'unavailable');
      } finally {
        if (checking === read) checking = undefined;
      }
    }

    const verify = () => { void refresh(); };
    const visible = () => { if (!document.hidden) verify(); };
    refreshAccess.current = verify;
    verify();
    const timer = window.setInterval(verify, 20_000);
    window.addEventListener('focus', verify);
    window.addEventListener('online', verify);
    window.addEventListener('offline', disconnected);
    document.addEventListener('visibilitychange', visible);
    return () => {
      refreshAccess.current = () => {};
      scope.abort();
      cancelCheck();
      window.clearInterval(timer);
      window.removeEventListener('focus', verify);
      window.removeEventListener('online', verify);
      window.removeEventListener('offline', disconnected);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [assignmentId, feedbackAccountKey, hide, onAccessRead, onExpired, trackRequest, networkOffline]);

  const closed = !assignmentId || access.phase === 'denied' || offlineOnly && (denied.current || !!blockedRevision.current);
  const liveAssignment = access.phase === 'ready' && access.assignment.id === assignmentId && activeRevision.current === access.assignment.revision.id
    ? access.assignment : undefined;
  const exactCachedRevision = cachedPackage?.manifest.assignment.revision.id;
  const knownRevision = offlineOnly ? observedRevision.current : liveAssignment?.revision.id;
  const revisionMismatch = !closed && expectedRevisionId !== undefined && knownRevision !== undefined && knownRevision !== expectedRevisionId;
  const cachedMismatch = !closed && offlineOnly && expectedRevisionId !== undefined && expectedRevisionId !== exactCachedRevision;
  const localModel = offlineOnly && !closed && !revisionMismatch && !cachedMismatch ? cachedPackage : undefined;
  const visibleAssignment = offlineOnly ? localModel?.manifest.assignment : revisionMismatch ? undefined : liveAssignment;
  const documentRevision = visibleAssignment?.revision.id;
  const accountKey = feedbackAccountKey ?? localModel?.accountKey ?? '';
  const reportScope = documentRevision && `${accountKey}/${assignmentId}/${documentRevision}/${localModel?.id ?? 'online'}`;
  const drawingTarget = useMemo<PartDrawingTarget | undefined>(() => documentRevision
    ? localModel ? { kind: 'offline', assignmentId, revisionId: documentRevision, record: localModel }
      : { kind: 'assembly', assignmentId, revisionId: documentRevision }
    : undefined, [assignmentId, documentRevision, localModel]);
  const trackDocumentRequest = localModel ? trackRequest : trackSheetRequest;
  if (sheetOpenFor && sheetOpenFor !== reportScope) setSheetOpenFor(undefined);
  if (drawingOpen && drawingOpen.scope !== reportScope) setDrawingOpen(undefined);
  if (scanOpenFor && scanOpenFor !== reportScope) setScanOpenFor(undefined);
  if (feedbackOpenFor && feedbackOpenFor !== reportScope) setFeedbackOpenFor(undefined);
  if (fallbackOpenFor && fallbackOpenFor !== reportScope) setFallbackOpenFor(undefined);
  if (scannedPart && scannedPart.scope !== reportScope) setScannedPart(undefined);
  const openScan = reportScope && scanOpenFor === reportScope ? {
    onPick(part: PartLabelCandidate) {
      setScannedPart({ scope: reportScope, partId: part.partId, key: ++scanKey.current });
      setScanOpenFor(undefined);
      if (part.drawingAvailable) setDrawingOpen({ scope: reportScope, kind: 'part', initialPartId: part.partId });
    },
    onClose: () => setScanOpenFor(undefined), focusAfterClose: focusAfterScan,
  } : undefined;
  const scanned = scannedPart?.scope === reportScope ? scannedPart : undefined;

  function openAction(open: () => void, close?: () => void, trigger?: () => HTMLButtonElement | null) {
    actionOrigin.current = trigger ?? null;
    close?.();
    open();
  }

  function documentActions(close?: () => void, trigger?: () => HTMLButtonElement | null, includeScanner = true) {
    if (!reportScope) return null;
    return <Group gap={6} className="cad-actions pero-assigned-assembly-actions" role="group" aria-label="Документы и бирки">
      <Button ref={trigger ? undefined : sheetTrigger} type="button" variant="default" className="production-sheet-trigger"
        aria-haspopup="dialog" leftSection={<ClipboardList size={16} aria-hidden="true" />}
        onClick={() => openAction(() => setSheetOpenFor(reportScope), close, trigger)}>Ведомость деталей</Button>
      <Button ref={trigger ? undefined : drawingTrigger} type="button" variant="default" className="production-sheet-trigger"
        aria-haspopup="dialog" leftSection={<FilePenLine size={16} aria-hidden="true" />}
        onClick={() => openAction(() => setDrawingOpen({ scope: reportScope, kind: 'part' }), close, trigger)}>Чертежи деталей</Button>
      <Button ref={trigger ? undefined : assemblyTrigger} type="button" variant="default" className="production-sheet-trigger"
        aria-haspopup="dialog" leftSection={<Layers size={16} aria-hidden="true" />}
        onClick={() => openAction(() => setDrawingOpen({ scope: reportScope, kind: 'assembly' }), close, trigger)}>Сборочные виды</Button>
      {includeScanner && <Button ref={trigger ? undefined : scanTrigger} type="button" variant="default" className="production-sheet-trigger"
        aria-haspopup="dialog" leftSection={<ScanLine size={16} aria-hidden="true" />}
        onClick={() => openAction(() => setScanOpenFor(reportScope), close, trigger)}>Считать бирку</Button>}
    </Group>;
  }

  function feedbackAction(close?: () => void, trigger?: () => HTMLButtonElement | null) {
    return reportScope && feedbackAccountKey && <Button ref={trigger ? undefined : feedbackTrigger} type="button" variant="default"
      aria-haspopup="dialog" leftSection={<MessageSquare size={18} aria-hidden="true" />}
      onClick={() => openAction(() => setFeedbackOpenFor(reportScope), close, trigger)}>Замечания и готовность</Button>;
  }

  function projectActions(close?: () => void, trigger?: () => HTMLButtonElement | null) {
    return <Stack gap="xs">
      {visibleAssignment && <Text size="sm" c="dimmed">Редакция {revisionNumber(visibleAssignment.revision.number)}</Text>}
      {feedbackAction(close, trigger)}
    </Stack>;
  }
  const compactActions: CompactWorkspaceActions | undefined = compact && reportScope ? {
    drawings: documentActions,
    project: projectActions,
  } : undefined;
  const toolsSurface = !compact && reportScope ? <ModelToolsAside
    drawings={documentActions()}
    project={projectActions()}
    viewExtras={<div ref={setSidebarNotices} className="pero-assigned-assembly-notices" />} /> : undefined;
  const closeFallback = () => setFallbackOpenFor(undefined);
  const fallbackActions = compact && reportScope ? <Group justify="center" className="pero-assigned-assembly-fallback">
    <Button ref={fallbackTrigger} type="button" variant="default" aria-haspopup="dialog" onClick={() => {
      actionOrigin.current = null;
      setFallbackOpenFor(reportScope);
    }}>Документы назначения</Button>
  </Group> : undefined;
  const viewportScan = compact && reportScope ? <ActionIcon ref={viewportScanTrigger} type="button" size={44} variant="default"
    aria-label="Считать бирку" title="Считать бирку" aria-haspopup="dialog"
    onClick={() => openAction(() => setScanOpenFor(reportScope), undefined, () => viewportScanTrigger.current)}>
    <ScanLine size={18} aria-hidden="true" />
  </ActionIcon> : undefined;

  return <main className="pero-assigned-assembly" aria-labelledby="assigned-assembly-title" data-offline-active={localModel?.manifest.assignment.revision.id}>
    <header className="pero-assigned-assembly-header">
      <ActionIcon ref={backButton} type="button" size={44} variant="default" className="pero-assigned-assembly-back"
        aria-label="К назначениям" title="К назначениям" onClick={onAssignments}><ArrowLeft size={17} aria-hidden="true" /></ActionIcon>
      <div className="pero-assigned-assembly-heading">
        <Title order={1} id="assigned-assembly-title" title={visibleAssignment?.projectName}>{visibleAssignment?.projectName ?? 'Назначение'}</Title>
        <div className="pero-assigned-assembly-meta">
          {visibleAssignment && <Text size="xs" className="pero-access-context">Редакция {revisionNumber(visibleAssignment.revision.number)}</Text>}
          {offlineOnly && <Text size="xs" className="pero-assigned-assembly-offline" role="status">Работа без сети</Text>}
          {visibleAssignment && <OfflineAssignmentStatus assignment={visibleAssignment} record={cachedPackage}
            progress={offlineOnly ? undefined : offline?.progress} />}
        </div>
      </div>
    </header>
    {compact && reportScope && <Drawer opened={fallbackOpenFor === reportScope} position="bottom" size="auto" radius="lg"
      title="Документы назначения" onClose={() => {
        closeFallback();
        focusAfterAction(fallbackTrigger.current)?.focus({ preventScroll: true });
      }} returnFocus={false} closeButtonProps={{ 'aria-label': 'Закрыть' }} classNames={{ content: 'cad-import-tools' }}>
      {documentActions(closeFallback, () => fallbackTrigger.current, false)}
      {feedbackAction(closeFallback, () => fallbackTrigger.current)}
    </Drawer>}
    {visibleAssignment && feedbackAccountKey && feedbackOpenFor && feedbackOpenFor === reportScope &&
      <AssemblyFeedbackDialog key={`${feedbackAccountKey}/${reportScope}`} accountKey={feedbackAccountKey} assignmentId={assignmentId}
        revisionId={visibleAssignment.revision.id} number={visibleAssignment.revision.number} offline={offlineOnly}
        trackRequest={trackDocumentRequest} onAccessFailure={onDrawingAccessFailure}
        onClose={() => setFeedbackOpenFor(undefined)} focusAfterClose={focusAfterFeedback} />}
    {visibleAssignment && sheetOpenFor && sheetOpenFor === reportScope &&
      <ProductionSheetDialog key={`sheet/${reportScope}`} target={{ assignmentId, revisionId: visibleAssignment.revision.id, offline: localModel }}
        number={visibleAssignment.revision.number} trackRequest={trackDocumentRequest} onExpired={onExpired}
        onAccessFailure={localModel ? undefined : onSheetAccessFailure} onClose={() => setSheetOpenFor(undefined)} focusAfterClose={focusAfterSheet} />}
    {visibleAssignment && drawingTarget && drawingOpen?.kind === 'part' && drawingOpen.scope === reportScope &&
      <PartDrawingDialog key={`drawing/${reportScope}`} target={drawingTarget} number={visibleAssignment.revision.number}
        initialPartId={drawingOpen.initialPartId} trackRequest={trackDocumentRequest} onAccessFailure={localModel ? undefined : onDrawingAccessFailure}
        onClose={() => setDrawingOpen(undefined)} focusAfterClose={drawingOpen.initialPartId ? focusAfterScan : focusAfterDrawing} />}
    {visibleAssignment && drawingTarget && drawingOpen?.kind === 'assembly' && drawingOpen.scope === reportScope &&
      <AssemblyDocumentsDialog key={`assembly/${reportScope}`} target={drawingTarget} number={visibleAssignment.revision.number}
        trackRequest={trackDocumentRequest} onAccessFailure={localModel ? undefined : onDrawingAccessFailure}
        onClose={() => setDrawingOpen(undefined)} focusAfterClose={focusAfterAssembly} />}
    {!offlineOnly && access.phase === 'loading' && <ModelLoading />}
    {closed && <Alert color="red" role="alert">Назначение недоступно.</Alert>}
    {revisionMismatch && <Alert color="yellow" role="alert">Эта редакция больше не назначена вам.</Alert>}
    {offlineOnly && !closed && !revisionMismatch && !localModel && <Alert color="yellow" role="status">
      {cachedMismatch ? 'Редакция из ссылки недоступна офлайн.' : 'Для этого назначения нет загруженной офлайн-копии.'}
    </Alert>}
    {!offlineOnly && access.phase === 'unavailable' && <Alert color="red" role="alert">
      <Text size="sm">Не удалось загрузить назначенную модель.</Text>
      <Button type="button" variant="subtle" onClick={() => refreshAccess.current()}>Повторить</Button>
    </Alert>}
    {visibleAssignment && <ModelWorkspaceLayout ref={workspace} compact={compact} className="pero-assigned-assembly-view"
      label="Просмотр назначенной модели" toolsSurface={toolsSurface}>
      <AssignedAssemblyModel key={`model/${reportScope}`} assignment={visibleAssignment} offline={localModel}
        dark={dark} onFailure={onAssetFailure} trackRequest={trackRequest} focusPartId={scanned?.partId ?? focusPartId}
        focusPartKey={scanned?.key} scan={openScan} compact={compact} compactActions={compactActions}
        fallbackActions={fallbackActions} viewportScan={viewportScan} sidebarNotices={sidebarNotices} />
    </ModelWorkspaceLayout>}
  </main>;
}
