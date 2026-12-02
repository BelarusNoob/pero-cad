import { Button, Text } from '@mantine/core';
import { usePeroAppearance } from './appearance';
import { Download, FilePenLine, Layers, Link2Off, LoaderCircle } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiError, errorText } from './api';
import { AssemblyDocumentsDialog } from './AssemblyDocumentsDialog';
import { revisionNumber } from './format';
import { Brand } from './ProjectList';
import { ImportMachiningNotice } from './ImportMachiningNotice';
import { PartDrawingDialog } from './PartDrawingDialog';
import { createReviewDrawingGate } from './part-drawing-api';
import type { PartDrawingTarget, ReviewDrawingGrant } from './part-drawing-api';
import { readReviewAsset, readReviewMetadata, readReviewOriginal, reviewBaseAppearance, reviewBaseImage, reviewBasePath, reviewDenied } from './review-api';
import type { ReviewDocuments, ReviewMetadata, ReviewMode, ReviewPublication } from './review-api';
import { useReviewAppearance } from './review-appearance';
import { useCadRead } from './use-cad-read';
import { useArchivedTextures } from './use-decor-images';
import type { ReviewCamera } from './review-camera';
import { useCommentFocus, useReviewComments } from './review-comments';
import type { ReviewCommentDraft, SetCommentDraft } from './review-comments';
import { ReviewCommentForm, ReviewCommentsButton, ReviewCommentsPanel } from './ReviewComments';
import { ReviewDecorPanel } from './ReviewDecorPanel';
import { ReviewStageTimeline } from './ReviewStageTimeline';
import type { Part, Scene } from './types';
import { loadModelView } from './Workspace';
import './cad-embed.css';

type ReviewSnapshot = { review: ReviewMetadata; scene: Scene; glb: ArrayBuffer };
type ReviewVersions = { appearanceVersion: number; commentsVersion: number; stageVersion: number };
type ReviewPage =
  | { phase: 'loading' | 'reconnecting' | 'denied' }
  | { phase: 'ready'; publication: ReviewPublication; attemptNumber: number; snapshot: ReviewSnapshot; versions: ReviewVersions;
    documents: ReviewDocuments; canDownloadOriginal: () => boolean; drawingGrant?: ReviewDrawingGrant;
    denyDrawings: (grant: ReviewDrawingGrant) => void };
type ReviewAccessEvent = { name: 'access'; reviewId: string; versions: ReviewVersions; documents: Partial<ReviewDocuments> }
  | { name: 'revoked' };

const ModelView = lazy(loadModelView);
const noPoll = () => false;
const heartbeatTimeout = 7000;
const validToken = /^[A-Za-z0-9_-]{43}$/;

async function observeAccess(publication: ReviewPublication, onEvent: (event: ReviewAccessEvent) => void) {
  const { signal } = publication;
  const response = await readReviewAsset(publication, '/events', signal);
  if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    throw new Error('События доступа недоступны.');
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? '';
      if (buffer.length > 16_384) throw new Error('Слишком длинное событие доступа.');
      for (const frame of frames) {
        const name = /^event:[ \t]*(access|revoked)[ \t]*\r?$/m.exec(frame)?.[1];
        if (name === 'revoked') onEvent({ name });
        if (name === 'access') {
          const payload = frame.split('\n').find(line => line.startsWith('data:'))?.slice(5);
          onEvent(readAccess(payload));
        }
        if (signal.aborted) return;
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

function readAccess(payload: string | undefined): ReviewAccessEvent {
  const valid = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
  const state = JSON.parse(payload ?? 'null') as Partial<ReviewVersions & ReviewDocuments & { reviewId: string }> | null;
  if (typeof state?.reviewId !== 'string' || !state.reviewId) throw new Error('В событии доступа не указана публикация.');
  return {
    name: 'access', reviewId: state.reviewId,
    versions: {
      appearanceVersion: valid(state.appearanceVersion), commentsVersion: valid(state.commentsVersion),
      stageVersion: valid(state.stageVersion),
    },
    documents: {
      ...(typeof state.allowOriginal === 'boolean' && { allowOriginal: state.allowOriginal }),
      ...(typeof state.allowDrawings === 'boolean' && { allowDrawings: state.allowDrawings }),
    },
  };
}

function useCadReview(token: string, mode: ReviewMode): ReviewPage {
  const [page, setPage] = useState<ReviewPage>(() => ({ phase: validToken.test(token) ? 'loading' : 'denied' }));

  useLayoutEffect(() => {
    if (!validToken.test(token)) return;
    let stopped = false;
    let attempt: AbortController | undefined;
    let retryTimer: number | undefined;
    let heartbeatTimer: number | undefined;
    let lastHeartbeat = 0;
    let attempts = 0;

    function clearAttempt() {
      const previous = attempt;
      attempt = undefined;
      previous?.abort();
      window.clearTimeout(heartbeatTimer);
      window.clearTimeout(retryTimer);
    }

    function deny() {
      stopped = true;
      clearAttempt();
      setPage({ phase: 'denied' });
    }

    function reconnect(delay = 1200) {
      if (stopped) return;
      clearAttempt();
      setPage({ phase: 'reconnecting' });
      if (navigator.onLine) retryTimer = window.setTimeout(connect, delay);
    }

    async function connect() {
      if (stopped) return;
      const controller = new AbortController();
      const { signal } = controller;
      attempt = controller;
      const attemptNumber = ++attempts;
      let versions: ReviewVersions | undefined;
      let snapshot: ReviewSnapshot | undefined;
      const current = () => attempt === controller && !signal.aborted;
      function armHeartbeatTimeout() {
        lastHeartbeat = performance.now();
        window.clearTimeout(heartbeatTimer);
        heartbeatTimer = window.setTimeout(() => { if (current()) reconnect(); }, heartbeatTimeout);
      }

      function fail(failure: unknown) {
        if (!current()) return;
        if (reviewDenied(failure)) deny();
        else reconnect(failure instanceof ApiError && failure.status === 412 ? 0 : undefined);
      }

      armHeartbeatTimeout();
      try {
        const { review } = await readReviewMetadata(token, signal, mode);
        if (!current()) return;
        if (typeof review?.id !== 'string' || !review.id) throw new Error('Не удалось определить публикацию.');
        const publication: ReviewPublication = { token, reviewId: review.id, signal, mode, onAccessFailure: fail };
        let documents: ReviewDocuments = {
          allowOriginal: mode === 'review' && review.allowOriginal === true,
          allowDrawings: mode === 'review' && review.allowDrawings === true,
        };
        const canDownloadOriginal = () => current() && documents.allowOriginal;
        const drawingGate = mode === 'review' ? createReviewDrawingGate(signal) : undefined;
        let drawingGrant = drawingGate?.setAllowed(documents.allowDrawings);
        function denyDrawings(grant: ReviewDrawingGrant) {
          if (!current() || drawingGrant !== grant) return;
          const nextDocuments = { ...documents, allowDrawings: false };
          documents = nextDocuments;
          drawingGrant = drawingGate?.setAllowed(false);
          setPage(previous => current() && previous.phase === 'ready' && previous.publication === publication
            ? { ...previous, documents: nextDocuments, drawingGrant: undefined } : previous);
        }
        function reveal() {
          if (!versions || !snapshot || !current()) return;
          const ready: ReviewPage = {
            phase: 'ready', publication, attemptNumber, snapshot, versions, documents, canDownloadOriginal, drawingGrant, denyDrawings,
          };
          snapshot = undefined;
          setPage(previous => current() ? ready : previous);
        }
        await Promise.all([
          observeAccess(publication, event => {
            if (!current()) return;
            if (event.name === 'revoked') return deny();
            if (event.reviewId !== publication.reviewId) return reconnect(0);
            const appearanceVersion = Math.max(versions?.appearanceVersion ?? 0, event.versions.appearanceVersion);
            const commentsVersion = Math.max(versions?.commentsVersion ?? 0, event.versions.commentsVersion);
            const stageVersion = mode === 'review' ? Math.max(versions?.stageVersion ?? 0, event.versions.stageVersion) : 0;
            const nextDocuments = mode === 'review' ? { ...documents, ...event.documents } : documents;
            if (!versions || appearanceVersion !== versions.appearanceVersion || commentsVersion !== versions.commentsVersion ||
              stageVersion !== versions.stageVersion ||
              nextDocuments.allowOriginal !== documents.allowOriginal || nextDocuments.allowDrawings !== documents.allowDrawings) {
              const next = { appearanceVersion, commentsVersion, stageVersion };
              versions = next;
              documents = nextDocuments;
              const nextDrawingGrant = drawingGate?.setAllowed(nextDocuments.allowDrawings);
              drawingGrant = nextDrawingGrant;
              setPage(previous => current() && previous.phase === 'ready' && previous.publication === publication
                ? { ...previous, versions: next, documents: nextDocuments, drawingGrant: nextDrawingGrant } : previous);
            }
            armHeartbeatTimeout();
            reveal();
          }).then(() => { if (current()) reconnect(); }),
          Promise.all([
            readReviewAsset(publication, '/scene', signal).then(response => response.json() as Promise<Scene>),
            readReviewAsset(publication, '/glb', signal).then(response => response.arrayBuffer()),
          ]).then(([scene, glb]) => {
            snapshot = { review, scene, glb };
            reveal();
          }),
        ]);
      } catch (failure) {
        fail(failure);
      }
    }

    const offline = () => reconnect();
    const online = () => reconnect(0);
    const visible = () => {
      if (document.visibilityState === 'visible' && attempt && performance.now() - lastHeartbeat > heartbeatTimeout) reconnect(0);
    };
    const hidden = () => {
      if (stopped) return;
      clearAttempt();
      setPage({ phase: 'reconnecting' });
    };
    const restored = (event: PageTransitionEvent) => { if (event.persisted) reconnect(0); };
    window.addEventListener('offline', offline);
    window.addEventListener('online', online);
    window.addEventListener('pagehide', hidden);
    window.addEventListener('pageshow', restored);
    document.addEventListener('visibilitychange', visible);
    if (navigator.onLine) void connect();
    else reconnect();

    return () => {
      stopped = true;
      clearAttempt();
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', online);
      window.removeEventListener('pagehide', hidden);
      window.removeEventListener('pageshow', restored);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [token, mode]);

  return page.phase === 'ready' && page.publication.signal.aborted ? { phase: 'reconnecting' } : page;
}

export function CadReview({ token, mode = 'review' }: { token: string; mode?: ReviewMode }) {
  const embedded = mode === 'embed';
  const page = useCadReview(token, mode);
  const [draft, setDraft] = useState<ReviewCommentDraft>();
  const reviewId = page.phase === 'ready' ? page.publication.reviewId : undefined;
  useEffect(() => {
    if (page.phase === 'denied') setDraft(undefined);
    else if (reviewId !== undefined) setDraft(previous => previous?.reviewId === reviewId ? previous : undefined);
  }, [page.phase, reviewId]);
  const { dark } = usePeroAppearance();
  const opening = <div className="empty-state" role="status"><LoaderCircle size={25} className="spin" />Открываем 3D…</div>;

  return <div className={embedded ? 'app-shell cad-shell cad-embed-shell' : 'app-shell cad-shell'}>
    {!embedded && <header className="cad-header"><Brand /></header>}
    <main className="cad-workspace workspace">
      {page.phase === 'denied' && <div className="empty-state" role="status"><Link2Off size={28} />
        <h1>{embedded ? 'Встроенный обзор недоступен' : 'Ссылка на обзор недоступна'}</h1>
      </div>}
      {page.phase === 'loading' && opening}
      {page.phase === 'reconnecting' && <div className="empty-state" role="status"><LoaderCircle size={25} className="spin" />Проверяем доступ к обзору…</div>}
      {page.phase === 'ready' && <>
        <div className="cad-project-heading">
          <div><h1>{page.snapshot.review.name}</h1><p className="muted">Редакция {revisionNumber(page.snapshot.review.number)}</p></div>
          {!embedded && (page.documents.allowOriginal || page.documents.allowDrawings) && <div className="part-drawing-guest-actions">
            {page.documents.allowOriginal && <ReviewOriginal key={`${page.publication.reviewId}/${page.attemptNumber}`}
              publication={page.publication} canDownload={page.canDownloadOriginal} />}
            {page.documents.allowDrawings && page.drawingGrant && <ReviewDrawings
              key={`${page.publication.reviewId}/${page.attemptNumber}/${page.drawingGrant.generation}`}
              publication={page.publication} revision={page.snapshot.review} grant={page.drawingGrant} denyDrawings={page.denyDrawings} />}
          </div>}
        </div>
        {!embedded && page.versions.stageVersion > 0 && <ReviewStageTimeline
          key={`${page.publication.reviewId}/${page.attemptNumber}`} publication={page.publication} version={page.versions.stageVersion} />}
        <ReviewViewer key={`${page.publication.reviewId}/${page.attemptNumber}`} publication={page.publication} snapshot={page.snapshot} versions={page.versions}
          draft={draft?.reviewId === reviewId ? draft : undefined} setDraft={setDraft} dark={dark} opening={opening} />
      </>}
    </main>
  </div>;
}

function ReviewDrawings({ publication, revision, grant, denyDrawings }: {
  publication: ReviewPublication;
  revision: ReviewMetadata;
  grant: ReviewDrawingGrant;
  denyDrawings: (grant: ReviewDrawingGrant) => void;
}) {
  const [open, setOpen] = useState<'part' | 'assembly'>();
  const drawingTrigger = useRef<HTMLButtonElement>(null);
  const assemblyTrigger = useRef<HTMLButtonElement>(null);
  const focusAfterDrawing = useCallback(() => drawingTrigger.current, []);
  const focusAfterAssembly = useCallback(() => assemblyTrigger.current, []);
  const target = useMemo<PartDrawingTarget>(() => ({ kind: 'review', revisionId: revision.revisionId, publication }),
    [publication, revision.revisionId]);
  const onAccessFailure = useCallback((failure: ApiError) => {
    if (failure.status === 403) denyDrawings(grant);
    else if (failure.status === 409) publication.onAccessFailure(new ApiError(412, failure.message));
    else if (reviewDenied(failure)) publication.onAccessFailure(failure);
  }, [denyDrawings, grant, publication]);

  return <>
    <Button ref={drawingTrigger} type="button" variant="default" className="production-sheet-trigger" aria-haspopup="dialog"
      leftSection={<FilePenLine size={16} aria-hidden="true" />} onClick={() => { if (!grant.signal.aborted) setOpen('part'); }}>
      Чертежи деталей
    </Button>
    <Button ref={assemblyTrigger} type="button" variant="default" className="production-sheet-trigger" aria-haspopup="dialog"
      leftSection={<Layers size={16} aria-hidden="true" />} onClick={() => { if (!grant.signal.aborted) setOpen('assembly'); }}>
      Сборочные виды
    </Button>
    {open === 'part' && <PartDrawingDialog target={target} number={revision.number} scopeSignal={grant.signal}
      onAccessFailure={onAccessFailure} onClose={() => setOpen(undefined)} focusAfterClose={focusAfterDrawing} />}
    {open === 'assembly' && <AssemblyDocumentsDialog target={target} number={revision.number} scopeSignal={grant.signal}
      onAccessFailure={onAccessFailure} onClose={() => setOpen(undefined)} focusAfterClose={focusAfterAssembly} />}
  </>;
}

function ReviewOriginal({ publication, canDownload }: { publication: ReviewPublication; canDownload: () => boolean }) {
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);

  async function download() {
    if (!canDownload() || pending.current) return;
    const abort = new AbortController();
    const current = () => !abort.signal.aborted && canDownload();
    pending.current = abort;
    setDownloading(true);
    setError('');
    try {
      const { blob, filename } = await readReviewOriginal(publication, abort.signal);
      if (!current()) return;
      const address = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = address;
      link.download = filename;
      try {
        document.body.append(link);
        link.click();
      } finally {
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(address), 1000);
      }
    } catch (failure) {
      if (!current()) return;
      if (failure instanceof ApiError && failure.status === 403) setError('Скачивание исходника недоступно.');
      else if (reviewDenied(failure)) publication.onAccessFailure(failure);
      else setError(errorText(failure));
    } finally {
      pending.current = null;
      if (current()) setDownloading(false);
    }
  }

  return <div className="cad-review-original">
    <Button type="button" variant="default" loading={downloading} disabled={downloading}
      leftSection={<Download size={16} aria-hidden="true" />} onClick={() => { void download(); }}>Скачать исходник</Button>
    {error && <Text role="alert" size="sm" className="form-error">{error}</Text>}
  </div>;
}

function ReviewViewer({ publication, snapshot, versions, draft, setDraft, dark, opening }: {
  publication: ReviewPublication;
  snapshot: ReviewSnapshot;
  versions: ReviewVersions;
  draft?: ReviewCommentDraft;
  setDraft: SetCommentDraft;
  dark: boolean;
  opening: ReactNode;
}) {
  const { review, scene, glb } = snapshot;
  const allowAppearance = publication.mode !== 'embed' && review.allowAppearance === true;
  const allowComments = publication.mode !== 'embed' && review.allowComments === true;
  const [part, setPart] = useState<Part>();
  const [commentsOpen, setCommentsOpen] = useState(!!draft);
  const appearance = useReviewAppearance(publication, allowAppearance, versions.appearanceVersion);
  const readArchive = useCallback(async (signal: AbortSignal) => {
    try {
      const archive = await reviewBaseAppearance(publication, signal);
      publication.signal.throwIfAborted();
      return archive;
    } catch (failure) {
      if (!signal.aborted && !publication.signal.aborted && reviewDenied(failure)) publication.onAccessFailure(failure);
      throw failure;
    }
  }, [publication]);
  const archive = useCadRead(readArchive, noPoll, publication.onAccessFailure);
  const readImage = useCallback(async (sha256: string, signal: AbortSignal) => {
    const image = await reviewBaseImage(publication, sha256, signal);
    publication.signal.throwIfAborted();
    return image;
  }, [publication]);
  const base = useArchivedTextures(archive.data, readImage);
  const textures = useMemo(() => new Map([...base.textures, ...appearance.textures]), [base.textures, appearance.textures]);
  const comments = useReviewComments(publication, allowComments, versions.commentsVersion, draft, setDraft);
  const commentView = useCommentFocus();

  function openDecor(next: Part) {
    setCommentsOpen(false);
    setPart(next);
  }
  function createComment(next: Part, view: ReviewCamera) {
    setPart(undefined);
    setCommentsOpen(true);
    comments.start(next, view);
  }
  return <section className="workspace-panel cad-review-view" aria-label="Просмотр модели">
    {allowComments && <ReviewCommentsButton open={commentsOpen} onClick={() => {
      setPart(undefined);
      setCommentsOpen(open => !open);
    }} />}
    <ImportMachiningNotice scene={scene} />
    {(archive.error || base.failed) && <div className="cad-status">
      <p role="status">Не удалось показать сохранённые декоры.</p>
      <button className="button small secondary" type="button" onClick={archive.error ? () => archive.refresh() : base.retry}>Повторить</button>
    </div>}
    {appearance.readError && <p className="cad-status" role="status">{appearance.readError}</p>}
    {appearance.imageError && <div className="cad-status">
      <p role="status">Не удалось показать часть декоров.</p>
      <button className="button small secondary" type="button" onClick={appearance.retryImages}>Повторить</button>
    </div>}
    <Suspense fallback={opening}>
      <ModelView key={review.revisionId} dark={dark} allowLegacyMaterials={false}
        revision={{ id: review.revisionId, number: review.number, scene, glb: { url: reviewBasePath(publication.mode) + '/glb' } }}
        preloadedGlb={glb}
        reviewAppearance={allowAppearance || textures.size ? {
          textures, onEdit: allowAppearance && appearance.ready ? openDecor : undefined,
        } : undefined}
        reviewComment={allowComments ? { onCreate: createComment, active: commentView.active } : undefined} />
    </Suspense>
    {allowAppearance && part && <ReviewDecorPanel publication={publication} part={part} selected={appearance.overrides.get(part.id)}
      editing={appearance.ready && (!appearance.savingPart || appearance.savingPart === part.id)}
      applying={appearance.savingPart === part.id} saved={appearance.savedPart === part.id}
      saveError={appearance.saveError?.partId === part.id ? appearance.saveError.message : undefined}
      onPick={decorId => void appearance.apply(part.id, decorId)}
      onClose={() => setPart(undefined)} onDenied={publication.onAccessFailure} />}
    {allowComments && commentsOpen && <ReviewCommentsPanel items={comments.comments} error={comments.error}
      onFocus={comment => { commentView.focus(comment); setCommentsOpen(false); }} onClose={() => setCommentsOpen(false)}>
      {draft && <ReviewCommentForm draft={draft} submitting={comments.submitting} error={comments.submitError} notice={comments.targetNotice}
        onText={text => setDraft(previous => !publication.signal.aborted && previous?.reviewId === publication.reviewId && !previous.key
          ? { ...previous, text } : previous)}
        onCancel={comments.cancel} onSubmit={() => void comments.submit()} />}
    </ReviewCommentsPanel>}
  </section>;
}
