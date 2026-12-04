import { Alert, Button, Group, Paper, Stack, Text, Textarea } from '@mantine/core';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { feedbackTextLimit, type AssemblyFeedbackHistory } from '../../../packages/web-model/src/assembly-feedback-contract';
import { ApiError, errorText } from './api';
import { assemblyFeedbackApi } from './assembly-feedback-api';
import type { AssemblyFeedbackTarget, AssemblyFeedbackValue, QueuedAssemblyFeedback } from './assembly-feedback-sync';
import { Dialog } from './Dialog';
import { dateLabel, revisionNumber } from './format';
import { queueOfflineAssemblyFeedback, readOfflineAssemblyFeedback, watchOfflineStorage } from './offline-assembly-storage';

const entryStatus = { pending: 'Ожидает отправки', sent: 'Передано мастеру', rejected: 'Сервис отклонил отправку' };

export function AssemblyFeedbackDialog({ assignmentId, revisionId, number, accountKey, offline, onClose, focusAfterClose, trackRequest, onAccessFailure }:
  AssemblyFeedbackTarget & { number: number; accountKey: string; offline: boolean; onClose: () => void;
    focusAfterClose?: () => HTMLButtonElement | null;
    trackRequest: (signal: AbortSignal) => () => boolean; onAccessFailure: (failure: ApiError) => void }) {
  const [entries, setEntries] = useState<QueuedAssemblyFeedback[]>([]);
  const [history, setHistory] = useState<AssemblyFeedbackHistory>();
  const [readError, setReadError] = useState('');
  const [writeError, setWriteError] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState<AssemblyFeedbackValue['kind']>();
  const [reload, setReload] = useState(0);
  const write = useRef<AbortController | undefined>(undefined);
  const page = useRef<AbortController | undefined>(undefined);
  const delivered = entries.filter(entry => entry.state === 'sent').map(entry => entry.operationId).join('/');

  useLayoutEffect(() => () => {
    if (!focusAfterClose) return;
    window.requestAnimationFrame(() => {
      if (document.activeElement === document.body) focusAfterClose()?.focus({ preventScroll: true });
    });
  }, [focusAfterClose]);

  useEffect(() => {
    const abort = new AbortController();
    const current = trackRequest(abort.signal);
    let requestId = 0;
    function refresh() {
      const request = ++requestId;
      void readOfflineAssemblyFeedback(accountKey, { assignmentId, revisionId }, abort.signal).then(result => {
        if (current() && request === requestId) setEntries(result);
      }, () => {
        if (current() && request === requestId) setWriteError('Локальные записи недоступны.');
      });
    }
    const stop = watchOfflineStorage(refresh);
    refresh();
    return () => { abort.abort(); stop(); };
  }, [accountKey, assignmentId, revisionId, trackRequest]);

  useEffect(() => {
    if (offline) return;
    const abort = new AbortController();
    const current = trackRequest(abort.signal);
    setReadError('');
    void assemblyFeedbackApi.assignment({ assignmentId, revisionId }, abort.signal).then(result => {
      if (current()) setHistory(result);
    }, error => {
      if (!current()) return;
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) onAccessFailure(error);
      else setReadError(errorText(error));
    });
    return () => { abort.abort(); page.current?.abort(); page.current = undefined; };
  }, [assignmentId, revisionId, offline, delivered, reload, trackRequest, onAccessFailure]);

  useEffect(() => () => write.current?.abort(), []);

  async function save(value: AssemblyFeedbackValue) {
    if (write.current) return;
    const abort = new AbortController();
    const current = trackRequest(abort.signal);
    if (!current()) return;
    write.current = abort;
    setBusy(value.kind);
    setWriteError('');
    try {
      await queueOfflineAssemblyFeedback(accountKey, { assignmentId, revisionId }, value, abort.signal);
      if (current() && value.kind === 'comment') setText('');
    } catch (error) {
      if (current()) setWriteError(error instanceof Error ? error.message : 'Не удалось сохранить действие.');
    } finally {
      write.current = undefined;
      if (current()) setBusy(undefined);
    }
  }

  async function older(before: string) {
    if (page.current || offline) return;
    const abort = new AbortController();
    const current = trackRequest(abort.signal);
    if (!current()) return;
    page.current = abort;
    setReadError('');
    try {
      const result = await assemblyFeedbackApi.assignment({ assignmentId, revisionId }, abort.signal, undefined, before);
      if (current()) setHistory(previous => previous?.nextBefore === before
        ? { ...result, comments: [...result.comments, ...previous.comments] } : previous);
    } catch (error) {
      if (!current()) return;
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) onAccessFailure(error);
      else setReadError(errorText(error));
    } finally { if (page.current === abort) page.current = undefined; }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (text.trim()) void save({ kind: 'comment', text });
  }

  const acknowledged = new Set(history?.comments.map(comment => comment.operationId));
  const localComments = entries.filter((entry): entry is Extract<QueuedAssemblyFeedback, { kind: 'comment' }> =>
    entry.kind === 'comment' && !acknowledged.has(entry.operationId));
  const readyEntries = entries.filter(entry => entry.kind === 'ready');
  const readyEntry = readyEntries.filter(entry => entry.state !== 'rejected').at(-1) ?? readyEntries.at(-1);
  const readyState = history?.ready ? 'sent' : readyEntry?.state;
  const before = history?.nextBefore;
  return <Dialog title="Замечания и готовность" onClose={onClose}>
    <Stack gap="md">
      <Text size="sm" c="dimmed">Редакция {revisionNumber(number)}</Text>
      {offline && <Text size="sm">Сохраним действия на устройстве и передадим их при подключении.</Text>}
      <Stack gap="xs">
        {readyState === 'sent' ? <Text size="sm" fw={600} data-feedback-state="sent">Готовность отмечена</Text> : <>
          {readyState && <Text size="sm" role="status" data-feedback-state={readyState}>Готовность · {entryStatus[readyState]}</Text>}
          {readyState !== 'pending' && <Group><Button type="button" variant="light" loading={busy === 'ready'} disabled={!!busy}
            onClick={() => { void save({ kind: 'ready' }); }}>Отметить готовность</Button></Group>}
        </>}
      </Stack>
      <form method="post" onSubmit={submit}>
        <Stack gap="xs">
          <Textarea label="Замечание" value={text} onChange={event => setText(event.currentTarget.value)}
            rows={3} maxLength={feedbackTextLimit} disabled={busy === 'comment'} />
          <Group><Button type="submit" loading={busy === 'comment'} disabled={!!busy || !text.trim()}>Сохранить замечание</Button></Group>
        </Stack>
      </form>
      {writeError && <Alert color="red" role="alert">{writeError}</Alert>}
      {readError && <Alert color="red" role="alert">{readError}
        <Button type="button" size="compact-sm" variant="subtle" onClick={() => setReload(value => value + 1)}>Обновить</Button>
      </Alert>}
      {!offline && before && <Group><Button type="button" variant="subtle"
        onClick={() => { void older(before); }}>Более ранние замечания</Button></Group>}
      {(!!history?.comments.length || !!localComments.length) && <Stack gap="xs" aria-label="Замечания этой редакции" component="section">
        {history?.comments.map(comment => <Paper key={comment.operationId} withBorder p="xs">
          <Text size="xs" c="dimmed">{dateLabel(comment.createdAt)}</Text>
          <Text size="sm" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{comment.text}</Text>
        </Paper>)}
        {localComments.map(entry => <Paper key={entry.operationId} withBorder p="xs" data-feedback-state={entry.state}>
          <Text size="xs" c={entry.state === 'rejected' ? 'red' : 'dimmed'}>{entryStatus[entry.state]}</Text>
          <Text size="sm" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{entry.text}</Text>
        </Paper>)}
      </Stack>}
    </Stack>
  </Dialog>;
}
