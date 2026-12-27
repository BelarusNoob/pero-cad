import { useEffect, useRef } from 'react';
import { RefreshCw } from 'lucide-react';
import type { PhotoComments } from './approval3d-share-api';
import { useCadRead } from './use-cad-read';
import type { SessionExpired } from './use-cad-read';
import './approval3d-share.css';

const noPoll = () => false;

export function useDiscussion<T extends PhotoComments>(
  read: (signal: AbortSignal) => Promise<T>, onExpired: SessionExpired, enabled: boolean,
) {
  const result = useCadRead(read, noPoll, onExpired, enabled);
  const { refresh } = result;
  useEffect(() => {
    if (!enabled) return;
    function update() {
      if (!document.hidden) refresh();
    }
    const timer = window.setInterval(update, 15_000);
    window.addEventListener('online', update);
    window.addEventListener('focus', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', update);
      window.removeEventListener('focus', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, [enabled, refresh]);
  return result;
}

export function Approval3dComments({ comments, onRefresh, disabled }: PhotoComments & {
  onRefresh: () => void; disabled: boolean;
}) {
  const list = useRef<HTMLDivElement>(null);
  const last = comments.at(-1)?.id;
  useEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [last]);
  return <section className="photo-comments" aria-label="Комментарии к редакции">
    <div className="photo-comments-heading">
      <h2>Комментарии</h2>
      <button type="button" className="icon-button" disabled={disabled} onClick={onRefresh}
        aria-label="Обновить комментарии" title="Обновить комментарии"><RefreshCw size={17} /></button>
    </div>
    <div ref={list} role="log" className="photo-comments-list scrollable">
      {!comments.length && <p className="muted">Комментариев пока нет.</p>}
      {comments.map(comment => <article key={comment.id}>
        <header><strong>{comment.author}</strong><time dateTime={comment.createdAt}>
          {new Date(comment.createdAt).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
        </time></header>
        <p>{comment.text}</p>
      </article>)}
    </div>
  </section>;
}
