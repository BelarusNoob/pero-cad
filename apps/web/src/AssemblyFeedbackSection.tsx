import { Alert, Button, Group, Paper, Stack, Text } from '@mantine/core';
import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { AssemblyFeedbackHistory, AssemblyFeedbackReady, AssemblyProjectFeedback } from '../../../packages/web-model/src/assembly-feedback-contract.js';
import { ApiError, errorText } from './api';
import { assemblyFeedbackApi } from './assembly-feedback-api';
import { DrawingLoading } from './DrawingDialog';
import { clockTime, count, fullDate } from './format';
import type { SessionExpired } from './use-cad-read';
import './assembly-feedback-section.css';

type FeedbackRow = AssemblyProjectFeedback['assignments'][number];
type RequestScope = { trackRequest: (signal: AbortSignal) => () => boolean; onExpired: SessionExpired };
type SectionProps = RequestScope & {
  projectId: string;
  revisionId: string;
  activeAssignments?: readonly { id: string; revision: { id: string } }[];
};

function useFeedbackPages<T extends { nextBefore: string | null }>(read: (signal: AbortSignal, before?: string) => Promise<T>,
  merge: (current: T, page: T) => T, { trackRequest, onExpired }: RequestScope) {
  const [page, setPage] = useState<T>();
  const [loading, setLoading] = useState<'first' | 'more' | undefined>('first');
  const [error, setError] = useState('');
  const running = useRef<AbortController | null>(null);

  const load = useCallback(async (before?: string) => {
    if (running.current) return;
    const abort = new AbortController();
    const current = trackRequest(abort.signal);
    if (!current()) return;
    running.current = abort;
    setLoading(before ? 'more' : 'first');
    setError('');
    try {
      const fetched = await read(abort.signal, before);
      if (abort.signal.aborted || !current()) return;
      const next = before && fetched.nextBefore === before ? { ...fetched, nextBefore: null } : fetched;
      setPage(previous => before && previous ? merge(previous, next) : next);
    } catch (failure) {
      if (abort.signal.aborted || !current()) return;
      if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
      else setError(errorText(failure));
    } finally {
      if (running.current === abort) {
        running.current = null;
        if (!abort.signal.aborted && current()) setLoading(undefined);
      }
    }
  }, [read, merge, trackRequest, onExpired]);

  useLayoutEffect(() => {
    void load();
    return () => { running.current?.abort(); running.current = null; };
  }, [load]);

  return { page, loading, error, load };
}

function mergeProject(current: AssemblyProjectFeedback, page: AssemblyProjectFeedback) {
  const previous = new Set(current.assignments.map(item => item.assignmentId));
  return { ...page, assignments: [...current.assignments, ...page.assignments.filter(item => !previous.has(item.assignmentId))] };
}

function mergeHistory(current: AssemblyFeedbackHistory, page: AssemblyFeedbackHistory) {
  const previous = new Set(current.comments.map(comment => comment.operationId));
  return { ...page, comments: [...page.comments.filter(comment => !previous.has(comment.operationId)), ...current.comments] };
}

function FeedbackStamp({ entry }: { entry: AssemblyFeedbackReady }) {
  return <Text size="sm" c="dimmed" className="assembly-feedback-author">
    {entry.author.email}
    {Number.isFinite(Date.parse(entry.createdAt)) && <> · <time dateTime={entry.createdAt}>
      {fullDate(entry.createdAt)} {clockTime(entry.createdAt)}
    </time></>}
  </Text>;
}

export function AssemblyFeedbackTimeline({ history }: { history: AssemblyFeedbackHistory }) {
  return <Stack gap="xs">
    {history.ready && <div>
      <Text fw={600} size="sm">Готовность отмечена</Text>
      <FeedbackStamp entry={history.ready} />
    </div>}
    {!!history.comments.length && <Stack component="ul" role="list" gap="xs" className="assembly-feedback-list" aria-label="Замечания">
      {history.comments.map(comment => <Paper component="li" key={comment.operationId} withBorder p="xs">
        <FeedbackStamp entry={comment} />
        <Text size="sm" className="assembly-feedback-text">{comment.text}</Text>
      </Paper>)}
    </Stack>}
    {!history.comments.length && <Text size="sm" c="dimmed">Замечаний пока нет.</Text>}
  </Stack>;
}

export function AssemblyFeedbackRow({ entry, ended, opened, onToggle, children }: {
  entry: FeedbackRow;
  ended?: 'Отозвано' | 'Переназначено';
  opened: boolean;
  onToggle: () => void;
  children?: ReactNode;
}) {
  const historyId = useId();
  return <Paper component="li" withBorder p="sm" className="assembly-feedback-row">
    <Stack gap="xs">
      <Group gap="xs" align="start" justify="space-between">
        <div className="assembly-feedback-author">
          <Text size="sm" fw={600}>{entry.author.email}</Text>
          <Text size="sm" c="dimmed">
            {entry.ready ? 'Готовность отмечена' : 'Готовность не отмечена'} · {count(entry.commentCount, 'замечание', 'замечания', 'замечаний')}
            {ended && ` · ${ended}`}
          </Text>
        </div>
        <Button type="button" size="xs" variant="default" aria-label={`История замечаний для ${entry.author.email}`}
          aria-expanded={opened} aria-controls={opened ? historyId : undefined} onClick={onToggle}>
          {opened ? 'Свернуть' : 'История'}
        </Button>
      </Group>
      {opened && <section id={historyId} aria-label="История замечаний">{children}</section>}
    </Stack>
  </Paper>;
}

function AssignmentHistory({ projectId, revisionId, assignmentId, trackRequest, onExpired }: RequestScope & {
  projectId: string;
  revisionId: string;
  assignmentId: string;
}) {
  const read = useCallback(async (signal: AbortSignal, before?: string) => {
    const history = await assemblyFeedbackApi.assignment({ assignmentId, revisionId }, signal, projectId, before);
    if (!Array.isArray(history.comments)) throw new ApiError(502, 'Сервис не вернул список замечаний.');
    return history;
  }, [assignmentId, revisionId, projectId]);
  const { page, loading, error, load } = useFeedbackPages(read, mergeHistory, { trackRequest, onExpired });
  return <Stack gap="xs">
    {error && <Alert color="red" role="alert">{error}</Alert>}
    {!page && (loading ? <DrawingLoading>Загружаем историю…</DrawingLoading>
      : error && <Group><Button type="button" variant="default" size="xs" onClick={() => { void load(); }}>Повторить загрузку истории</Button></Group>)}
    {page?.nextBefore && <Group>
      <Button type="button" variant="default" size="xs" loading={loading === 'more'} onClick={() => { void load(page.nextBefore ?? undefined); }}>
        Более ранние замечания
      </Button>
    </Group>}
    {page && <AssemblyFeedbackTimeline history={page} />}
  </Stack>;
}

function FeedbackIndex({ projectId, revisionId, activeAssignments, trackRequest, onExpired }: SectionProps) {
  const [opened, setOpened] = useState<string>();
  const read = useCallback(async (signal: AbortSignal, before?: string) => {
    const page = await assemblyFeedbackApi.project(projectId, revisionId, signal, before);
    if (page.revisionId !== revisionId) throw new ApiError(409, 'Сервис вернул замечания другой редакции.');
    if (!Array.isArray(page.assignments)) throw new ApiError(502, 'Сервис не вернул список реакций сборщиков.');
    return page;
  }, [projectId, revisionId]);
  const { page, loading, error, load } = useFeedbackPages(read, mergeProject, { trackRequest, onExpired });
  const activeById = activeAssignments && new Map(activeAssignments.map(item => [item.id, item.revision.id]));

  return <Stack gap="xs" className="assembly-feedback-index">
    {error && <Alert color="red" role="alert">{error}</Alert>}
    {!page && loading && <DrawingLoading>Загружаем замечания и готовность…</DrawingLoading>}
    {!page && error && <Group><Button type="button" variant="default" size="xs" onClick={() => { void load(); }}>
      Повторить загрузку замечаний
    </Button></Group>}
    {page && <>
      <Group><Button type="button" variant="subtle" size="xs" loading={loading === 'first'}
        disabled={loading === 'more'} onClick={() => { setOpened(undefined); void load(); }}>Обновить замечания</Button></Group>
      {page.assignments.length ? <Stack component="ul" role="list" gap="xs" aria-label="Реакции сборщиков" className="assembly-feedback-list">
        {page.assignments.map(entry => {
          const currentRevision = activeById?.get(entry.assignmentId);
          const ended = !activeById || currentRevision === revisionId ? undefined : currentRevision ? 'Переназначено' : 'Отозвано';
          return <AssemblyFeedbackRow key={entry.assignmentId} entry={entry} ended={ended} opened={opened === entry.assignmentId}
            onToggle={() => setOpened(value => value === entry.assignmentId ? undefined : entry.assignmentId)}>
            {opened === entry.assignmentId && <AssignmentHistory projectId={projectId} revisionId={revisionId}
              assignmentId={entry.assignmentId} trackRequest={trackRequest} onExpired={onExpired} />}
          </AssemblyFeedbackRow>;
        })}
      </Stack> : <Text size="sm" c="dimmed">У этой редакции пока нет замечаний и отметок готовности.</Text>}
      {page.nextBefore && <Group><Button type="button" variant="default" size="xs" loading={loading === 'more'} disabled={loading === 'first'}
        onClick={() => { void load(page.nextBefore ?? undefined); }}>Ещё назначения</Button></Group>}
    </>}
  </Stack>;
}

function FeedbackDisclosure(props: SectionProps) {
  const [opened, setOpened] = useState(false);
  return <details className="assembly-feedback-section" onToggle={event => setOpened(event.currentTarget.open)}>
    <summary>Замечания и готовность</summary>
    {opened && <FeedbackIndex {...props} />}
  </details>;
}

export function AssemblyFeedbackSection(props: SectionProps) {
  return <FeedbackDisclosure key={JSON.stringify([props.projectId, props.revisionId])} {...props} />;
}
