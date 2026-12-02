import { Link2, LoaderCircle, Unlink } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiError, errorText } from './api';
import { revisionNumber } from './format';

type OwnerReview = { id: string; revisionId: string; number: number; publishedAt: string; allowAppearance: boolean; allowComments: boolean };
type OwnerReviewResponse = { review: OwnerReview | null };
type PublishedReview = { review: OwnerReview; token: string };

async function request(path: string, init?: RequestInit) {
  const response = await fetch(path, { mode: 'same-origin', cache: 'no-store', ...init });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new ApiError(response.status, typeof body?.error === 'string' ? body.error : 'Сервис временно недоступен.');
  }
  return response;
}

async function readReview(endpoint: string, signal: AbortSignal) {
  const response = await request(endpoint, { signal });
  const result: OwnerReviewResponse = await response.json();
  return result.review;
}

export function CadShare({ projectId, revisionId, canPublish = true, onExpired, onPublished, renderContainer }: {
  projectId: string;
  revisionId: string;
  canPublish?: boolean;
  onPublished?: () => void;
  renderContainer?: (content: ReactNode) => ReactNode;
  onExpired: (error: ApiError) => void;
}) {
  const endpoint = `/api/web/cad/projects/${encodeURIComponent(projectId)}/review`;
  const [active, setActive] = useState<OwnerReview | null>();
  const [issued, setIssued] = useState<{ reviewId: string; url: string }>();
  const [actionStatus, setActionStatus] = useState('');
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [allowAppearance, setAllowAppearance] = useState(false);
  const [allowComments, setAllowComments] = useState(false);
  const mutation = useRef<AbortController | null>(null);
  const linkField = useRef<HTMLInputElement>(null);
  const link = issued && issued.reviewId === active?.id ? issued.url : '';

  useEffect(() => {
    const abort = new AbortController();
    readReview(endpoint, abort.signal)
      .then(review => {
        if (abort.signal.aborted) return;
        setActive(review);
      })
      .catch(failure => {
        if (abort.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
        else setError(errorText(failure));
      });
    return () => abort.abort();
  }, [endpoint, onExpired, refresh]);

  useEffect(() => () => mutation.current?.abort(), []);

  async function changeReview() {
    if (mutation.current || active === undefined || !active && !canPublish) return;
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(true);
    setError('');
    setActionStatus('');
    try {
      if (active) {
        try {
          await request(`${endpoint}/${encodeURIComponent(active.id)}`, { method: 'DELETE', signal: controller.signal });
        } catch (failure) {
          if (!(failure instanceof ApiError && failure.status === 404)) throw failure;
        }
        if (controller.signal.aborted) return;
        setActive(undefined);
        setIssued(undefined);
        const review = await readReview(endpoint, controller.signal);
        if (controller.signal.aborted) return;
        setActive(review);
        if (review && review.id !== active.id) setActionStatus('Появилась другая публикация. Проверьте её редакцию.');
        return;
      }

      const response = await request(endpoint, {
        method: 'POST', signal: controller.signal, body: JSON.stringify({ revisionId, allowAppearance, allowComments }),
        headers: { 'Content-Type': 'application/json' },
      });
      const published: PublishedReview = await response.json();
      if (controller.signal.aborted) return;
      const address = new URL('/', window.location.origin);
      address.hash = new URLSearchParams({ review: published.token }).toString();
      setActive(published.review);
      setIssued({ reviewId: published.review.id, url: address.href });
      onPublished?.();
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
      else {
        setActive(undefined);
        setError(errorText(failure));
        setRefresh(value => value + 1);
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      mutation.current = null;
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setActionStatus('Ссылка скопирована.');
    } catch {
      linkField.current?.focus();
      linkField.current?.select();
      setActionStatus('Скопируйте выделенную ссылку.');
    }
  }

  if (!canPublish && (active === null || active === undefined && !error)) return renderContainer?.(null) ?? null;
  const content = <section className="cad-share" aria-label="Обзор по ссылке">
    <div className="cad-actions">
      {active === undefined && (error ?
        <button className="button secondary" type="button" onClick={() => { setError(''); setRefresh(value => value + 1); }}>Повторить проверку обзора</button> :
        <span className="muted" role="status">Проверяем обзор…</span>)}
      {(active || active === null && canPublish) && <>
        <button className="button secondary" type="button" disabled={busy} onClick={() => void changeReview()}>
          {busy ? <LoaderCircle size={16} className="spin" /> : active ? <Unlink size={16} /> : <Link2 size={16} />}
          {active ? 'Отключить обзор' : 'Опубликовать обзор'}
        </button>
        {active && <p className="muted">Обзор открыт · Редакция {revisionNumber(active.number)}
          {active.allowAppearance && ' · Смена декоров разрешена'}
          {active.allowComments && ' · Комментарии разрешены'}</p>}
        {active === null && <>
          <label className="cad-share-option">
            <input type="checkbox" checked={allowAppearance} disabled={busy}
              onChange={event => setAllowAppearance(event.target.checked)} />Разрешить менять декоры
          </label>
          <label className="cad-share-option">
            <input type="checkbox" checked={allowComments} disabled={busy}
              onChange={event => setAllowComments(event.target.checked)} />Разрешить комментарии
          </label>
        </>}
      </>}
    </div>
    {active && (link ? <div className="cad-share-link">
      <input ref={linkField} type="url" aria-label="Ссылка на обзор" value={link} readOnly onFocus={event => event.currentTarget.select()} />
      <button className="button secondary" type="button" disabled={busy} onClick={() => void copy()}>Скопировать ссылку</button>
    </div> : <p className="muted">Чтобы получить новую ссылку, отключите этот обзор и опубликуйте редакцию снова.</p>)}
    {actionStatus && <p role="status">{actionStatus}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>;
  return renderContainer ? renderContainer(content) : content;
}
