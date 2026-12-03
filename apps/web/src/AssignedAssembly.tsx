import { Alert, Button, Loader, Text, Title } from '@mantine/core';
import { ArrowLeft, ClipboardList, FilePenLine, Layers, ScanLine } from 'lucide-react';
import { lazy, Suspense, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ApiError, request } from './api';
import { AssemblyDocumentsDialog } from './AssemblyDocumentsDialog';
import { ownerArchivedImage } from './decor-assets';
import type { ArchivedAppearance } from './decor-assets';
import { revisionNumber } from './format';
import { ImportMachiningNotice } from './ImportMachiningNotice';
import type { PartLabelCandidate } from './label-scan-types';
import { PartDrawingDialog } from './PartDrawingDialog';
import type { PartDrawingTarget } from './part-drawing-api';
import { ProductionSheetDialog } from './ProductionSheetDialog';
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
const ModelView = lazy(loadModelView);
const LabelScanDialog = lazy(() => import('./LabelScanDialog').then(module => ({ default: module.LabelScanDialog })));

export function readAssignments(signal: AbortSignal) {
  return request<{ assignments: AssemblyAssignment[] }>(collectionPath, { signal, redirect: 'error' });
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

function AssignedAssemblyModel({ assignment, dark, onFailure, trackRequest, focusPartId, focusPartKey, scan }: {
  assignment: AssemblyAssignment;
  dark: boolean;
  onFailure: (revisionId: string, failure: unknown) => void;
  trackRequest: TrackAssignmentRequest;
  focusPartId?: string;
  focusPartKey?: number;
  scan?: { onPick: (part: PartLabelCandidate) => void; onClose: () => void; focusAfterClose: () => HTMLButtonElement | null };
}) {
  const { id, number } = assignment.revision;
  const path = `${assignmentPath(assignment.id)}/revisions/${encodeURIComponent(id)}`;
  const [assets, setAssets] = useState<{ scene: Scene; glb: ArrayBuffer; appearance: ArchivedAppearance }>();

  useLayoutEffect(() => {
    const abort = new AbortController();
    const current = trackRequest(abort.signal);
    async function open() {
      if (!current()) return;
      try {
        const [scene, glb, appearance] = await Promise.all([
          request<Scene>(path + '/scene', { signal: abort.signal, redirect: 'error' }),
          readAssemblyGlb(path + '/glb', abort.signal),
          request<ArchivedAppearance>(path + '/appearance', { signal: abort.signal, redirect: 'error' }),
        ]);
        if (current()) setAssets({ scene, glb, appearance });
      } catch (failure) {
        if (current()) onFailure(id, failure);
        abort.abort();
      }
    }
    void open();
    return () => abort.abort();
  }, [path, id, onFailure, trackRequest]);

  const readImage = useCallback(async (hash: string, signal: AbortSignal) => {
    const current = trackRequest(signal);
    if (!current()) throw new DOMException('Запрос отменён.', 'AbortError');
    try {
      const image = await ownerArchivedImage(`${path}/appearance/images/${encodeURIComponent(hash)}`, signal);
      if (!current()) throw new DOMException('Запрос отменён.', 'AbortError');
      return image;
    } catch (failure) {
      if (current() && accessDenied(failure)) onFailure(id, failure);
      throw failure;
    }
  }, [path, id, onFailure, trackRequest]);
  const { textures, failed, retry } = useArchivedTextures(assets?.appearance, readImage);
  if (!assets) return <ModelLoading />;

  return <>
    <ImportMachiningNotice scene={assets.scene} />
    {scan && <Suspense fallback={<div className="cad-status" role="status">Загружаем считывание бирок…</div>}>
      <LabelScanDialog scene={assets.scene} projectId={assignment.projectId} revisionId={id} number={number} {...scan} />
    </Suspense>}
    <section className="workspace-panel pero-assigned-assembly-view" aria-label="Просмотр назначенной модели">
      {failed && <Alert color="yellow">
        <Text size="sm">Не удалось загрузить сохранённые декоры.</Text>
        <Button type="button" variant="subtle" size="compact-sm" onClick={retry}>Повторить</Button>
      </Alert>}
      <Suspense fallback={<ModelLoading />}>
        <ModelView revision={{ id, number, scene: assets.scene, glb: { url: '/api/web' + path + '/glb' } }}
          dark={dark} allowLegacyMaterials={false} allowEmptyScene preloadedGlb={assets.glb} reviewAppearance={{ textures }}
          focusPartId={focusPartId} focusPartKey={focusPartKey} />
      </Suspense>
    </section>
  </>;
}

type AssignmentAccess = { phase: 'loading' | 'unavailable' | 'denied' } | { phase: 'ready'; assignment: AssemblyAssignment };

export function AssignedAssembly({ assignmentId, dark, trackRequest, onExpired, onAssignments, expectedRevisionId, focusPartId }: {
  assignmentId: string;
  dark: boolean;
  trackRequest: TrackAssignmentRequest;
  onExpired: SessionExpired;
  onAssignments: () => void;
  expectedRevisionId?: string;
  focusPartId?: string;
}) {
  const [access, setAccess] = useState<AssignmentAccess>({ phase: 'loading' });
  const [sheetOpenFor, setSheetOpenFor] = useState<string>();
  const [drawingOpen, setDrawingOpen] = useState<{ scope: string; kind: 'part' | 'assembly'; initialPartId?: string }>();
  const [scanOpenFor, setScanOpenFor] = useState<string>();
  const [scannedPart, setScannedPart] = useState<{ scope: string; partId: string; key: number }>();
  const scanKey = useRef(0);
  const sheetTrigger = useRef<HTMLButtonElement>(null);
  const drawingTrigger = useRef<HTMLButtonElement>(null);
  const assemblyTrigger = useRef<HTMLButtonElement>(null);
  const scanTrigger = useRef<HTMLButtonElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const focusAfterSheet = useCallback(() => sheetTrigger.current ?? backButton.current, []);
  const focusAfterDrawing = useCallback(() => drawingTrigger.current ?? backButton.current, []);
  const focusAfterAssembly = useCallback(() => assemblyTrigger.current ?? backButton.current, []);
  const focusAfterScan = useCallback(() => scanTrigger.current ?? backButton.current, []);
  const activeRevision = useRef<string | undefined>(undefined);
  const blockedRevision = useRef<string | undefined>(undefined);
  const denied = useRef(false);
  const refreshAccess = useRef<() => void>(() => {});

  const trackSheetRequest = useCallback((signal: AbortSignal) => {
    const current = trackRequest(signal);
    const revisionId = activeRevision.current;
    return () => revisionId !== undefined && activeRevision.current === revisionId && current();
  }, [trackRequest]);

  const hide = useCallback((phase: 'unavailable' | 'denied') => {
    activeRevision.current = undefined;
    setAccess({ phase });
  }, []);

  const onAssetFailure = useCallback((revisionId: string, failure: unknown) => {
    if (activeRevision.current !== revisionId) return;
    if (accessDenied(failure)) {
      blockedRevision.current = revisionId;
      hide('denied');
      if (failure.status === 401) {
        denied.current = true;
        onExpired(failure);
      } else {
        refreshAccess.current();
      }
    } else hide('unavailable');
  }, [hide, onExpired]);

  const onSheetAccessFailure = useCallback((revisionId: string, failure: ApiError) => {
    if (failure.status === 409) refreshAccess.current();
    else onAssetFailure(revisionId, failure);
  }, [onAssetFailure]);

  const onDrawingAccessFailure = useCallback((failure: ApiError) => {
    if (failure.status === 409 || failure.status === 412) refreshAccess.current();
    else if (activeRevision.current) onAssetFailure(activeRevision.current, failure);
  }, [onAssetFailure]);

  useLayoutEffect(() => {
    blockedRevision.current = undefined;
    denied.current = false;
    if (!assignmentId) {
      denied.current = true;
      hide('denied');
      return;
    }
    activeRevision.current = undefined;
    setAccess({ phase: 'loading' });
    const scope = new AbortController();
    const current = trackRequest(scope.signal);
    let checking: { read: AbortController; timeout: number } | undefined;

    function cancelCheck() {
      if (!checking) return;
      window.clearTimeout(checking.timeout);
      checking.read.abort();
      checking = undefined;
    }

    function disconnected() {
      cancelCheck();
      if (current() && !denied.current) hide('unavailable');
    }

    async function refresh() {
      if (!current() || checking || denied.current) return;
      if (!navigator.onLine) { disconnected(); return; }
      const read = new AbortController();
      const timeout = window.setTimeout(disconnected, 10_000);
      checking = { read, timeout };
      try {
        const { assignment } = await request<{ assignment: AssemblyAssignment }>(assignmentPath(assignmentId), {
          signal: read.signal, redirect: 'error',
        });
        if (!current() || read.signal.aborted || denied.current) return;
        if (assignment.id !== assignmentId) throw new ApiError(404, 'Назначение недоступно.');
        if (assignment.revision.id === blockedRevision.current) { hide('denied'); return; }
        blockedRevision.current = undefined;
        activeRevision.current = assignment.revision.id;
        setAccess({ phase: 'ready', assignment });
      } catch (failure) {
        if (!current() || read.signal.aborted || denied.current) return;
        if (accessDenied(failure)) {
          denied.current = true;
          hide('denied');
          if (failure.status === 401) onExpired(failure);
        } else hide('unavailable');
      } finally {
        window.clearTimeout(timeout);
        if (checking?.read === read) checking = undefined;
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
  }, [assignmentId, hide, onExpired, trackRequest]);

  const currentAssignment = access.phase === 'ready' && access.assignment.id === assignmentId ? access.assignment : undefined;
  const revisionMismatch = currentAssignment && expectedRevisionId !== undefined && currentAssignment.revision.id !== expectedRevisionId;
  const visibleAssignment = revisionMismatch ? undefined : currentAssignment;
  const documentRevision = visibleAssignment?.revision.id;
  const reportScope = documentRevision && `${assignmentId}/${documentRevision}`;
  const drawingTarget = useMemo<PartDrawingTarget | undefined>(() => documentRevision
    ? { kind: 'assembly', assignmentId, revisionId: documentRevision } : undefined, [assignmentId, documentRevision]);
  if (sheetOpenFor && sheetOpenFor !== reportScope) setSheetOpenFor(undefined);
  if (drawingOpen && drawingOpen.scope !== reportScope) setDrawingOpen(undefined);
  if (scanOpenFor && scanOpenFor !== reportScope) setScanOpenFor(undefined);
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

  return <main className="pero-assigned-assembly" aria-labelledby="assigned-assembly-title">
    <header className="pero-assigned-assembly-header">
      <Button ref={backButton} type="button" variant="default" leftSection={<ArrowLeft size={16} aria-hidden="true" />}
        onClick={onAssignments}>К назначениям</Button>
      <div className="pero-assigned-assembly-heading">
        <Title order={1} id="assigned-assembly-title">{visibleAssignment?.projectName ?? 'Назначение'}</Title>
        {visibleAssignment && <Text size="sm" className="pero-access-context">Редакция {revisionNumber(visibleAssignment.revision.number)}</Text>}
      </div>
      {reportScope && <Button ref={sheetTrigger} type="button" variant="default" className="production-sheet-trigger"
        aria-haspopup="dialog" leftSection={<ClipboardList size={16} aria-hidden="true" />}
        onClick={() => setSheetOpenFor(reportScope)}>Ведомость деталей</Button>}
      {reportScope && <Button ref={drawingTrigger} type="button" variant="default" className="production-sheet-trigger"
        aria-haspopup="dialog" leftSection={<FilePenLine size={16} aria-hidden="true" />}
        onClick={() => setDrawingOpen({ scope: reportScope, kind: 'part' })}>Чертежи деталей</Button>}
      {reportScope && <Button ref={assemblyTrigger} type="button" variant="default" className="production-sheet-trigger"
        aria-haspopup="dialog" leftSection={<Layers size={16} aria-hidden="true" />}
        onClick={() => setDrawingOpen({ scope: reportScope, kind: 'assembly' })}>Сборочные виды</Button>}
      {reportScope && <Button ref={scanTrigger} type="button" variant="default" className="production-sheet-trigger"
        aria-haspopup="dialog" leftSection={<ScanLine size={16} aria-hidden="true" />}
        onClick={() => setScanOpenFor(reportScope)}>Считать бирку</Button>}
    </header>
    {access.phase === 'ready' && sheetOpenFor && sheetOpenFor === reportScope &&
      <ProductionSheetDialog key={reportScope} target={{ assignmentId, revisionId: access.assignment.revision.id }}
        number={access.assignment.revision.number} trackRequest={trackSheetRequest} onExpired={onExpired}
        onAccessFailure={onSheetAccessFailure} onClose={() => setSheetOpenFor(undefined)} focusAfterClose={focusAfterSheet} />}
    {access.phase === 'ready' && drawingTarget && drawingOpen?.kind === 'part' && drawingOpen.scope === reportScope &&
      <PartDrawingDialog key={reportScope} target={drawingTarget} number={access.assignment.revision.number}
        initialPartId={drawingOpen.initialPartId} trackRequest={trackSheetRequest} onAccessFailure={onDrawingAccessFailure}
        onClose={() => setDrawingOpen(undefined)} focusAfterClose={drawingOpen.initialPartId ? focusAfterScan : focusAfterDrawing} />}
    {access.phase === 'ready' && drawingTarget && drawingOpen?.kind === 'assembly' && drawingOpen.scope === reportScope &&
      <AssemblyDocumentsDialog key={reportScope} target={drawingTarget} number={access.assignment.revision.number}
        trackRequest={trackSheetRequest} onAccessFailure={onDrawingAccessFailure}
        onClose={() => setDrawingOpen(undefined)} focusAfterClose={focusAfterAssembly} />}
    {access.phase === 'loading' && <ModelLoading />}
    {access.phase === 'denied' && <Alert color="red" role="alert">Назначение недоступно.</Alert>}
    {revisionMismatch && <Alert color="yellow" role="alert">Эта редакция больше не назначена вам.</Alert>}
    {access.phase === 'unavailable' && <Alert color="red" role="alert">
      <Text size="sm">Не удалось загрузить назначенную модель.</Text>
      <Button type="button" variant="subtle" onClick={() => refreshAccess.current()}>Повторить</Button>
    </Alert>}
    {visibleAssignment && <AssignedAssemblyModel key={visibleAssignment.revision.id} assignment={visibleAssignment}
      dark={dark} onFailure={onAssetFailure} trackRequest={trackRequest} focusPartId={scanned?.partId ?? focusPartId}
      focusPartKey={scanned?.key} scan={openScan} />}
  </main>;
}
