import { Link2, LoaderCircle, RefreshCw, Unlink } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiError, errorText } from './api';
import { revisionNumber } from './format';

type OwnerReview = { id: string; revisionId: string; number: number; publishedAt: string; allowAppearance: boolean; allowComments: boolean };
type OwnerReviewResponse = { review: OwnerReview | null };
type PublishedReview = { review: OwnerReview; token: string };
type IssuedReviewLink = { reviewId: string; url: string };
type ReviewAction = 'create' | 'republish' | 'revoke';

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

export async function republishReview(endpoint: string, reviewId: string, revisionId: string, signal: AbortSignal) {
  const response = await request(`${endpoint}/${encodeURIComponent(reviewId)}/publish`, {
    method: 'POST', signal, body: JSON.stringify({ revisionId }), headers: { 'Content-Type': 'application/json' },
  });
  const result: Pick<PublishedReview, 'review'> = await response.json();
  return result.review;
}

export function rebindReviewLink(issued: IssuedReviewLink | undefined, previousReviewId: string, reviewId: string) {
  return issued?.reviewId === previousReviewId ? { ...issued, reviewId } : undefined;
}

type CadShareProps = {
  projectId: string;
  revisionId: string;
  selectedRevisionNumber: number;
  canPublish?: boolean;
  onPublished?: () => void;
  renderContainer?: (content: ReactNode) => ReactNode;
  onExpired: (error: ApiError) => void;
};

export function CadShare(props: CadShareProps) {
  return <ProjectShare key={props.projectId} {...props} />;
}

function ProjectShare({ projectId, revisionId, selectedRevisionNumber, canPublish = true, onExpired, onPublished, renderContainer }: CadShareProps) {
  const endpoint = `/api/web/cad/projects/${encodeURIComponent(projectId)}/review`;
  const [active, setActive] = useState<OwnerReview | null>();
  const [issued, setIssued] = useState<IssuedReviewLink>();
  const [actionStatus, setActionStatus] = useState('');
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [pendingAction, setPendingAction] = useState<ReviewAction>();
  const [allowAppearance, setAllowAppearance] = useState(false);
  const [allowComments, setAllowComments] = useState(false);
  const reading = useRef<AbortController | null>(null);
  const mutation = useRef<AbortController | null>(null);
  const copyVersion = useRef(0);
  const linkField = useRef<HTMLInputElement>(null);
  const link = issued && issued.reviewId === active?.id ? issued.url : '';
  const busy = pendingAction !== undefined;
  const canRepublish = canPublish && active != null && active.revisionId !== revisionId;

  useLayoutEffect(() => {
    if (mutation.current) return;
    const abort = new AbortController();
    reading.current = abort;
    readReview(endpoint, abort.signal)
      .then(review => {
        if (abort.signal.aborted) return;
        setActive(review);
        setIssued(current => current?.reviewId === review?.id ? current : undefined);
      })
      .catch(failure => {
        if (abort.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
        else setError(errorText(failure));
      });
    return () => {
      abort.abort();
      if (reading.current === abort) reading.current = null;
    };
  }, [endpoint, onExpired, refresh]);

  useLayoutEffect(() => () => mutation.current?.abort(), []);
  useLayoutEffect(() => () => { copyVersion.current++; }, [link]);

  async function changeReview(mode: 'toggle' | 'republish') {
    if (mutation.current || active === undefined || !active && !canPublish) return;
    if (mode === 'republish' && !canRepublish) return;
    const controller = new AbortController();
    mutation.current = controller;
    reading.current?.abort();
    copyVersion.current++;
    setPendingAction(mode === 'republish' ? mode : active ? 'revoke' : 'create');
    setError('');
    setActionStatus('');
    try {
      if (active && mode === 'republish') {
        const review = await republishReview(endpoint, active.id, revisionId, controller.signal);
        if (controller.signal.aborted) return;
        setActive(review);
        setIssued(current => rebindReviewLink(current, active.id, review.id));
        setActionStatus(`Редакция ${revisionNumber(review.number)} опубликована. Ссылка на обзор осталась прежней.`);
        onPublished?.();
        return;
      }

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
      if (mutation.current === controller) mutation.current = null;
      if (!controller.signal.aborted) setPendingAction(undefined);
    }
  }

  async function copy() {
    if (!link || mutation.current) return;
    const version = ++copyVersion.current;
    try {
      await navigator.clipboard.writeText(link);
      if (copyVersion.current === version) setActionStatus('Ссылка скопирована.');
    } catch {
      if (copyVersion.current !== version) return;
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
        {canRepublish && <button className="button primary" type="button" disabled={busy} onClick={() => void changeReview('republish')}>
          {pendingAction === 'republish' ? <LoaderCircle size={16} className="spin" /> : <RefreshCw size={16} />}
          Опубликовать редакцию {revisionNumber(selectedRevisionNumber)}
        </button>}
        <button className="button secondary" type="button" disabled={busy} onClick={() => void changeReview('toggle')}>
          {pendingAction && pendingAction !== 'republish' ? <LoaderCircle size={16} className="spin" /> : active ? <Unlink size={16} /> : <Link2 size={16} />}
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
    </div> : <p className="muted">Используйте сохранённую ссылку на этот обзор. Чтобы выдать новую, отключите обзор и опубликуйте его снова.</p>)}
    {actionStatus && <p role="status">{actionStatus}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>;
  return renderContainer ? renderContainer(content) : content;
}
