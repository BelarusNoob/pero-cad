import { ActionIcon, Alert, Button, Drawer, Group, Loader, Paper, Stack, Text, Textarea, UnstyledButton } from '@mantine/core';
import { MessageSquare, RefreshCw, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { request } from './api';
import type { ReactNode, Ref } from 'react';
import { clockTime, dateLabel } from './format';
import type { ReviewComment } from './review-api';
import type { ReviewCommentDraft } from './review-comments';
import { useCadRead } from './use-cad-read';
import type { SessionExpired } from './use-cad-read';

export function ReviewCommentsButton({ open, onClick, iconOnly = false, ref }: {
  open: boolean; onClick: () => void; iconOnly?: boolean; ref?: Ref<HTMLButtonElement>;
}) {
  if (iconOnly) return <ActionIcon ref={ref} size={44} type="button" variant="default"
    title="Комментарии" aria-label="Комментарии" aria-haspopup="dialog" aria-expanded={open} onClick={onClick}>
    <MessageSquare size={18} aria-hidden="true" />
  </ActionIcon>;
  return <Group className="cad-status cad-comment-toolbar" gap="xs">
    <Button ref={ref} variant="default" size="sm" type="button" aria-haspopup="dialog" aria-expanded={open}
      leftSection={<MessageSquare size={16} aria-hidden="true" />} onClick={onClick}>Комментарии</Button>
  </Group>;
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

  return <Stack className="review-comment-form" gap="xs" aria-busy={submitting}
    renderRoot={props => <form {...props} method="post" onSubmit={event => { event.preventDefault(); onSubmit(); }} />}>
    <Text size="sm" c="dimmed">{draft.partName}</Text>
    {notice && <Text size="sm" c="dimmed" role="status">{notice}</Text>}
    <Textarea ref={field} data-autofocus label="Комментарий к детали" value={draft.text} rows={3} maxLength={2000}
      readOnly={submitting || !!draft.key} onChange={event => onText(event.currentTarget.value)} />
    {error && <Alert color="red" role="alert">{error}</Alert>}
    {draft.key && !submitting && !error && <Text size="sm" c="dimmed" role="status">Повторите отправку, чтобы подтвердить сохранение.</Text>}
    <Group gap="xs" justify="flex-end">
      <Button variant="default" type="button" disabled={submitting} onClick={onCancel}>Отменить</Button>
      <Button type="submit" loading={submitting} disabled={submitting || !draft.text.trim()}>Отправить комментарий</Button>
    </Group>
  </Stack>;
}

export function ReviewCommentsPanel({ items, error, onFocus, onClose, onRefresh, children, drawerOpened, closeButtonRef }: {
  items?: ReviewComment[];
  error: string;
  onFocus: (comment: ReviewComment) => void;
  onClose: () => void;
  onRefresh?: () => void;
  children?: ReactNode;
  drawerOpened?: boolean;
  closeButtonRef?: Ref<HTMLButtonElement>;
}) {
  const contents = <Stack className="review-comments-content" gap="xs">
    {children}
    {error && <Alert color="red" role="alert">{error}</Alert>}
    {!items && !error && <Group gap="xs" role="status">
      <Loader size="xs" aria-hidden="true" /><Text size="sm" c="dimmed">Загружаем комментарии…</Text>
    </Group>}
    {items?.length === 0 && <Text size="sm" c="dimmed">Комментариев пока нет.</Text>}
    {!!items?.length && <Stack component="ul" role="list" aria-label="Комментарии к деталям" className="review-comments-list scrollable" gap={6}>
      {items.map(comment => <Paper component="li" key={comment.id} withBorder radius="md">
        <UnstyledButton w="100%" p="xs" className="review-comment-item" type="button" aria-label={comment.text}
          onClick={() => onFocus(comment)}>
          <Stack component="span" gap={4}>
            <Text component="span" size="sm" className="review-comment-text">{comment.text}</Text>
            <Text component="span" size="xs" c="dimmed">{comment.partName} · {dateLabel(comment.createdAt)} {clockTime(comment.createdAt)}</Text>
          </Stack>
        </UnstyledButton>
      </Paper>)}
    </Stack>}
  </Stack>;
  const refresh = onRefresh && <ActionIcon type="button" variant="default" size={drawerOpened !== undefined ? 44 : 36}
    aria-label="Обновить комментарии" title="Обновить комментарии" onClick={onRefresh}>
    <RefreshCw size={16} aria-hidden="true" />
  </ActionIcon>;
  if (drawerOpened !== undefined) return <Drawer opened={drawerOpened} onClose={onClose} title="Комментарии" position="bottom" size="auto"
    classNames={{ content: 'cad-import-tools review-comments-drawer' }} closeButtonProps={{ 'aria-label': 'Закрыть комментарии' }}>
    {refresh}
    {contents}
  </Drawer>;
  return <Paper component="aside" className="review-comments-panel" withBorder radius="lg" shadow="md" p="sm" role="dialog" aria-label="Комментарии"
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }}>
    <Group component="header" justify="space-between" wrap="nowrap" gap="xs">
      <Text component="h3" size="sm" fw={650}>Комментарии</Text>
      <Group gap={6} wrap="nowrap">
        {refresh}
        <ActionIcon ref={closeButtonRef} type="button" variant="subtle" size={36}
          aria-label="Закрыть комментарии" title="Закрыть комментарии" onClick={onClose}><X size={17} aria-hidden="true" /></ActionIcon>
      </Group>
    </Group>
    {contents}
  </Paper>;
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
  const trigger = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const read = useCallback(async (signal: AbortSignal) => {
    const path = `/cad/projects/${encodeURIComponent(projectId)}/revisions/${encodeURIComponent(revisionId)}/comments`;
    return (await request<{ comments: ReviewComment[] }>(path, { signal })).comments;
  }, [projectId, revisionId]);
  const comments = useCadRead(read, noPoll, onExpired, open);
  useLayoutEffect(() => {
    if (open && !compactTrigger) closeButton.current?.focus({ preventScroll: true });
  }, [open, compactTrigger]);

  function close() {
    setOpen(false);
    if (!compactTrigger) trigger.current?.focus({ preventScroll: true });
  }

  return <>
    <ReviewCommentsButton ref={trigger} open={open} iconOnly={compactTrigger} onClick={() => { if (open) close(); else setOpen(true); }} />
    {(open || compactTrigger) && <ReviewCommentsPanel items={comments.data} error={comments.error}
      drawerOpened={compactTrigger ? open : undefined} closeButtonRef={closeButton}
      onFocus={comment => { onFocus(comment); close(); }}
      onClose={close} onRefresh={() => comments.refresh()} />}
  </>;
}
