import { Link2Off, LoaderCircle } from 'lucide-react';
import { lazy, Suspense, useEffect, useState } from 'react';
import { ApiError } from './api';
import { revisionNumber } from './format';
import { Brand } from './ProjectList';
import type { Scene } from './types';
import { loadModelView } from './Workspace';

type ReviewMetadata = { id: string; revisionId: string; number: number; publishedAt: string; name: string };
type ReviewSnapshot = { review: ReviewMetadata; scene: Scene; glb: ArrayBuffer };
type ReviewPage =
  | { phase: 'loading' | 'reconnecting' | 'denied' }
  | { phase: 'ready'; snapshot: ReviewSnapshot };

const reviewPath = '/api/web/cad/review';
const ModelView = lazy(loadModelView);
const heartbeatTimeout = 7000;
const validToken = /^[A-Za-z0-9_-]{43}$/;

async function readAsset(token: string, asset: '' | '/scene' | '/glb' | '/events', signal: AbortSignal) {
  const response = await fetch(reviewPath + asset, {
    signal, credentials: 'omit', mode: 'same-origin', referrerPolicy: 'no-referrer',
    redirect: 'error', cache: 'no-store',
    headers: { Authorization: `Bearer ${token}`, ...(asset === '/events' && { Accept: 'text/event-stream' }) },
  });
  if (!response.ok) throw new ApiError(response.status, 'Не удалось проверить доступ к обзору.');
  return response;
}

async function observeAccess(token: string, signal: AbortSignal, onEvent: (event: 'access' | 'revoked') => void) {
  const response = await readAsset(token, '/events', signal);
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
        if (name === 'access' || name === 'revoked') onEvent(name);
        if (signal.aborted) return;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function reviewDenied(failure: unknown) {
  return failure instanceof ApiError && [401, 403, 404, 410].includes(failure.status);
}

function useCadReview(token: string): ReviewPage {
  const [page, setPage] = useState<ReviewPage>(() => ({ phase: validToken.test(token) ? 'loading' : 'denied' }));

  useEffect(() => {
    if (!validToken.test(token)) return;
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
      let accessConfirmed = false;
      let snapshot: ReviewSnapshot | undefined;
      const current = () => attempt === controller && !signal.aborted;
      function armHeartbeatTimeout() {
        lastHeartbeat = performance.now();
        window.clearTimeout(heartbeatTimer);
        heartbeatTimer = window.setTimeout(() => { if (current()) reconnect(); }, heartbeatTimeout);
      }
      function reveal() {
        if (!accessConfirmed || !snapshot || !current()) return;
        setPage({ phase: 'ready', snapshot });
        snapshot = undefined;
      }

      armHeartbeatTimeout();
      try {
        await Promise.all([
          observeAccess(token, signal, event => {
            if (!current()) return;
            if (event === 'revoked') return deny();
            accessConfirmed = true;
            armHeartbeatTimeout();
            reveal();
          }).then(() => { if (current()) reconnect(); }),
          Promise.all([
            readAsset(token, '', signal).then(response => response.json() as Promise<{ review: ReviewMetadata }>),
            readAsset(token, '/scene', signal).then(response => response.json() as Promise<Scene>),
            readAsset(token, '/glb', signal).then(response => response.arrayBuffer()),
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
  }, [token]);

  return page;
}

export function CadReview({ token }: { token: string }) {
  const page = useCadReview(token);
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
        <section className="workspace-panel" aria-label="Просмотр модели">
          {page.snapshot.scene.materials.some(material => material.appearanceEstimate) &&
            <p className="cad-status" role="status">Материалы без исходных данных о цвете или текстуре показаны в приблизительных цветах.</p>}
          <Suspense fallback={opening}>
            <ModelView key={page.snapshot.review.revisionId} dark={dark} allowLegacyMaterials={false}
              revision={{ id: page.snapshot.review.revisionId, number: page.snapshot.review.number,
                scene: page.snapshot.scene, glb: { url: reviewPath + '/glb' } }}
              preloadedGlb={page.snapshot.glb} />
          </Suspense>
        </section>
      </>}
    </main>
  </div>;
}
