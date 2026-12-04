import { ActionIcon, Drawer } from '@mantine/core';
import { LoaderCircle, MessageSquare, RefreshCw, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { request } from './api';
import type { ReactNode } from 'react';
import { clockTime, dateLabel } from './format';
import type { ReviewComment } from './review-api';
import type { ReviewCommentDraft } from './review-comments';
import { useCadRead } from './use-cad-read';
import type { SessionExpired } from './use-cad-read';

export function ReviewCommentsButton({ open, onClick, iconOnly = false }: { open: boolean; onClick: () => void; iconOnly?: boolean }) {
  if (iconOnly) return <ActionIcon size={44} type="button" variant="default"
    title="Комментарии" aria-label="Комментарии" aria-haspopup="dialog" aria-expanded={open} onClick={onClick}>
    <MessageSquare size={18} aria-hidden="true" />
  </ActionIcon>;
  return <div className="cad-status cad-comment-toolbar">
    <button className="button small secondary" type="button" aria-expanded={open} onClick={onClick}>
      <MessageSquare size={15} />Комментарии
    </button>
  </div>;
}

export function ReviewCommentForm({ draft, submitting, error, notice, onText, onCancel, onSubmit }: {
  draft: ReviewCommentDraft;
  submitting: boolean;
  error: string;
  notice: string;
  onText: (text: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    field.current?.focus({ preventScroll: true });
  }, [draft.partId]);

  return <form className="stack-form review-comment-form" onSubmit={event => { event.preventDefault(); onSubmit(); }}>
    <p className="muted">{draft.partName}</p>
    {notice && <p className="muted" role="status">{notice}</p>}
    <label>Комментарий к детали
      <textarea ref={field} value={draft.text} rows={3} maxLength={2000}
        readOnly={submitting || !!draft.key} onChange={event => onText(event.target.value)} />
    </label>
    {error && <p className="form-error" role="alert">{error}</p>}
    {draft.key && !submitting && !error && <p className="muted" role="status">Повторите отправку, чтобы подтвердить сохранение.</p>}
    <div className="cad-actions">
      <button className="button small secondary" type="button" disabled={submitting} onClick={onCancel}>Отменить</button>
      <button className="button small primary" type="submit" disabled={submitting || !draft.text.trim()}>
        {submitting && <LoaderCircle size={14} className="spin" />}Отправить комментарий
      </button>
    </div>
  </form>;
}

export function ReviewCommentsPanel({ items, error, onFocus, onClose, onRefresh, children, drawerOpened }: {
  items?: ReviewComment[];
  error: string;
  onFocus: (comment: ReviewComment) => void;
  onClose: () => void;
  onRefresh?: () => void;
  children?: ReactNode;
  drawerOpened?: boolean;
}) {
  const contents = <>
    {children}
    {error && <p className="form-error" role="alert">{error}</p>}
    {!items && !error && <p className="muted" role="status">Загружаем комментарии…</p>}
    {items?.length === 0 && <p className="muted">Комментариев пока нет.</p>}
    {!!items?.length && <ul className="review-comments-list scrollable">
      {items.map(comment => <li key={comment.id}>
        <button className="review-comment-item" type="button" aria-label={comment.text} onClick={() => onFocus(comment)}>
          <span className="review-comment-text">{comment.text}</span>
          <span className="review-comment-meta">{comment.partName} · {dateLabel(comment.createdAt)} {clockTime(comment.createdAt)}</span>
        </button>
      </li>)}
    </ul>}
  </>;
  if (drawerOpened !== undefined) return <Drawer opened={drawerOpened} onClose={onClose} title="Комментарии" position="bottom" size="auto"
    classNames={{ content: 'cad-import-tools' }} closeButtonProps={{ 'aria-label': 'Закрыть комментарии' }}>
    {onRefresh && <ActionIcon type="button" variant="default" aria-label="Обновить комментарии" onClick={onRefresh}>
      <RefreshCw size={16} aria-hidden="true" /></ActionIcon>}
    {contents}
  </Drawer>;
  return <aside className="decor-panel review-comments-panel" role="dialog" aria-label="Комментарии"
    onKeyDown={event => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    }}>
    <header className="decor-panel-header">
      <h3>Комментарии</h3>
      <div className="cad-actions">
        {onRefresh && <button className="icon-button" type="button" aria-label="Обновить комментарии" onClick={onRefresh}><RefreshCw size={16} /></button>}
        <button className="icon-button" type="button" aria-label="Закрыть комментарии" onClick={onClose}><X size={17} /></button>
      </div>
    </header>
    {contents}
  </aside>;
}

const noPoll = () => false;

export function OwnerReviewComments({ projectId, revisionId, onFocus, onExpired, compactTrigger = false }: {
  projectId: string;
  revisionId: string;
  onFocus: (comment: ReviewComment) => void;
  onExpired: SessionExpired;
  compactTrigger?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const read = useCallback(async (signal: AbortSignal) => {
    const path = `/cad/projects/${encodeURIComponent(projectId)}/revisions/${encodeURIComponent(revisionId)}/comments`;
    return (await request<{ comments: ReviewComment[] }>(path, { signal })).comments;
  }, [projectId, revisionId]);
  const comments = useCadRead(read, noPoll, onExpired, open);
  return <>
    <ReviewCommentsButton open={open} iconOnly={compactTrigger} onClick={() => setOpen(previous => !previous)} />
    {(open || compactTrigger) && <ReviewCommentsPanel items={comments.data} error={comments.error}
      drawerOpened={compactTrigger ? open : undefined}
      onFocus={comment => { onFocus(comment); setOpen(false); }}
      onClose={() => setOpen(false)} onRefresh={() => comments.refresh()} />}
  </>;
}
