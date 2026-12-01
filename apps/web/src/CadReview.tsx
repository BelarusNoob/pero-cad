import { Link2Off, LoaderCircle } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { revisionNumber } from './format';
import { Brand } from './ProjectList';
import { readReviewAsset, reviewDenied, reviewPath } from './review-api';
import { useReviewAppearance } from './review-appearance';
import { ReviewDecorPanel } from './ReviewDecorPanel';
import type { Part, Scene } from './types';
import { loadModelView } from './Workspace';

type ReviewMetadata = { id: string; revisionId: string; number: number; publishedAt: string; name: string; allowAppearance: boolean };
type ReviewSnapshot = { review: ReviewMetadata; scene: Scene; glb: ArrayBuffer };
type ReviewPage =
  | { phase: 'loading' | 'reconnecting' | 'denied' }
  | { phase: 'ready'; snapshot: ReviewSnapshot; appearanceVersion: number };
type ReviewAccessEvent = { name: 'access'; appearanceVersion: number } | { name: 'revoked' };

const ModelView = lazy(loadModelView);
const heartbeatTimeout = 7000;
const validToken = /^[A-Za-z0-9_-]{43}$/;

async function observeAccess(token: string, signal: AbortSignal, onEvent: (event: ReviewAccessEvent) => void) {
  const response = await readReviewAsset(token, '/events', signal);
  if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    throw new Error('События доступа недоступны.');
  }
  const reader = response.body.getReader();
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
          onEvent({ name, appearanceVersion: readAppearanceVersion(payload) });
        }
        if (signal.aborted) return;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function readAppearanceVersion(payload: string | undefined) {
  try {
    const version: unknown = JSON.parse(payload ?? '{}')?.appearanceVersion;
    if (typeof version === 'number' && Number.isSafeInteger(version) && version >= 0) return version;
  } catch { /* Пустое служебное событие поддерживает соединение. */ }
  return 0;
}

function useCadReview(token: string, accessDenied: boolean): ReviewPage {
  const [page, setPage] = useState<ReviewPage>(() => ({ phase: validToken.test(token) ? 'loading' : 'denied' }));

  useEffect(() => {
    if (accessDenied || !validToken.test(token)) return;
    let stopped = false;
    let attempt: AbortController | undefined;
    let retryTimer: number | undefined;
    let heartbeatTimer: number | undefined;
    let lastHeartbeat = 0;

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
      let appearanceVersion = -1;
      let snapshot: ReviewSnapshot | undefined;
      const current = () => attempt === controller && !signal.aborted;
      function armHeartbeatTimeout() {
        lastHeartbeat = performance.now();
        window.clearTimeout(heartbeatTimer);
        heartbeatTimer = window.setTimeout(() => { if (current()) reconnect(); }, heartbeatTimeout);
      }
      function reveal() {
        if (appearanceVersion < 0 || !snapshot || !current()) return;
        setPage({ phase: 'ready', snapshot, appearanceVersion });
        snapshot = undefined;
      }

      armHeartbeatTimeout();
      try {
        await Promise.all([
          observeAccess(token, signal, event => {
            if (!current()) return;
            if (event.name === 'revoked') return deny();
            if (event.appearanceVersion > appearanceVersion) {
              appearanceVersion = event.appearanceVersion;
              const version = appearanceVersion;
              setPage(previous => previous.phase === 'ready' && previous.appearanceVersion < version ?
                { ...previous, appearanceVersion: version } : previous);
            }
            armHeartbeatTimeout();
            reveal();
          }).then(() => { if (current()) reconnect(); }),
          Promise.all([
            readReviewAsset(token, '', signal).then(response => response.json() as Promise<{ review: ReviewMetadata }>),
            readReviewAsset(token, '/scene', signal).then(response => response.json() as Promise<Scene>),
            readReviewAsset(token, '/glb', signal).then(response => response.arrayBuffer()),
          ]).then(([{ review }, scene, glb]) => {
            snapshot = { review, scene, glb };
            reveal();
          }),
        ]);
      } catch (failure) {
        if (!current()) return;
        if (reviewDenied(failure)) deny();
        else reconnect();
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
  }, [token, accessDenied]);

  return accessDenied ? { phase: 'denied' } : page;
}

export function CadReview({ token }: { token: string }) {
  const [accessDenied, setAccessDenied] = useState(false);
  const denyAccess = useCallback(() => setAccessDenied(true), []);
  const page = useCadReview(token, accessDenied);
  const dark = document.documentElement.dataset.theme !== 'light';
  const opening = <div className="empty-state" role="status"><LoaderCircle size={25} className="spin" />Открываем 3D…</div>;

  return <div className="app-shell cad-shell">
    <header className="cad-header"><Brand /></header>
    <main className="cad-workspace workspace">
      {page.phase === 'denied' && <div className="empty-state" role="status"><Link2Off size={28} /><h1>Ссылка на обзор недоступна</h1></div>}
      {page.phase === 'loading' && opening}
      {page.phase === 'reconnecting' && <div className="empty-state" role="status"><LoaderCircle size={25} className="spin" />Проверяем доступ к обзору…</div>}
      {page.phase === 'ready' && <>
        <div className="cad-project-heading">
          <div><h1>{page.snapshot.review.name}</h1><p className="muted">Редакция {revisionNumber(page.snapshot.review.number)}</p></div>
        </div>
        <ReviewViewer token={token} snapshot={page.snapshot} appearanceVersion={page.appearanceVersion}
          dark={dark} opening={opening} onDenied={denyAccess} />
      </>}
    </main>
  </div>;
}

function ReviewViewer({ token, snapshot, appearanceVersion, dark, opening, onDenied }: {
  token: string;
  snapshot: ReviewSnapshot;
  appearanceVersion: number;
  dark: boolean;
  opening: ReactNode;
  onDenied: () => void;
}) {
  const { review, scene, glb } = snapshot;
  const [part, setPart] = useState<Part>();
  const appearance = useReviewAppearance(token, review.allowAppearance, appearanceVersion, onDenied);
  return <section className="workspace-panel cad-review-view" aria-label="Просмотр модели">
    {scene.materials.some(material => material.appearanceEstimate) &&
      <p className="cad-status" role="status">Материалы без исходных данных о цвете или текстуре показаны в приблизительных цветах.</p>}
    {appearance.readError && <p className="cad-status" role="status">{appearance.readError}</p>}
    {appearance.imageError && <div className="cad-status">
      <p role="status">Не удалось показать часть декоров.</p>
      <button className="button small secondary" type="button" onClick={appearance.retryImages}>Повторить</button>
    </div>}
    <Suspense fallback={opening}>
      <ModelView key={review.revisionId} dark={dark} allowLegacyMaterials={false}
        revision={{ id: review.revisionId, number: review.number, scene, glb: { url: reviewPath + '/glb' } }}
        preloadedGlb={glb}
        reviewAppearance={review.allowAppearance ? { textures: appearance.textures, onEdit: appearance.ready ? setPart : undefined } : undefined} />
    </Suspense>
    {part && <ReviewDecorPanel token={token} part={part} selected={appearance.overrides.get(part.id)}
      editing={appearance.ready && (!appearance.savingPart || appearance.savingPart === part.id)}
      applying={appearance.savingPart === part.id} saved={appearance.savedPart === part.id}
      saveError={appearance.saveError?.partId === part.id ? appearance.saveError.message : undefined}
      onPick={decorId => void appearance.apply(part.id, decorId)}
      onClose={() => setPart(undefined)} onDenied={onDenied} />}
  </section>;
}
