import { Alert, Button, Card, Group, Loader, Text, Title } from '@mantine/core';
import { Download, Trash2 } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, MouseEvent } from 'react';
import type { OfflinePackageRecord } from '../../../packages/web-model/src/assembly-offline-contract';
import { ApiError, errorText, unconfirmedResponse } from './api';
import { AssignedAssembly, OfflineAssignmentStatus, readAssignments } from './AssignedAssembly';
import { AssemblyPushSettings } from './AssemblyPushSettings';
import type { AssemblyAssignment, TrackAssignmentRequest } from './AssignedAssembly';
import { AccountPasswordInput, accountPasswordLengthError, authError, minAccountPasswordLength, validAccountPasswordLength } from './AuthForm';
import { dateLabel, revisionNumber } from './format';
import { removeOfflinePackage, requestOfflinePackage } from './offline-assembly';
import type { OfflineAssemblyState as StoredOfflineAssemblyState } from './offline-assembly';
import type { OfflineAssemblyAccess } from './offline-session';
import type { SessionExpired } from './use-cad-read';

export type OfflineAssemblyState = StoredOfflineAssemblyState & { active: boolean };

export function ChangeTemporaryPassword({ busy, onChangePassword }: {
  busy: boolean;
  onChangePassword: (currentPassword: string, newPassword: string, signal: AbortSignal) => Promise<void>;
}) {
  const [error, setError] = useState('');
  const submitting = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => submitting.current?.abort(), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || submitting.current) return;
    const data = new FormData(event.currentTarget);
    const currentPassword = String(data.get('currentPassword') ?? '');
    const newPassword = String(data.get('newPassword') ?? '');
    if (!validAccountPasswordLength(newPassword)) {
      setError(accountPasswordLengthError);
      return;
    }
    if (currentPassword === newPassword) {
      setError('Новый пароль должен отличаться от временного.');
      return;
    }
    const abort = new AbortController();
    submitting.current = abort;
    setError('');
    try {
      await onChangePassword(currentPassword, newPassword, abort.signal);
    } catch (failure) {
      if (!abort.signal.aborted) setError(authError(failure, 'Не удалось изменить пароль. Проверьте текущий пароль.'));
    } finally {
      submitting.current = undefined;
    }
  }

  return <main className="pero-access-layout">
    <Card component="section" className="pero-access-card" withBorder aria-labelledby="change-temporary-password-title">
      <Title order={1} id="change-temporary-password-title">Смена временного пароля</Title>
      <Text size="sm" className="pero-access-context">Установите новый пароль, чтобы открыть рабочее место.</Text>
      <form method="post" className="pero-access-form" aria-busy={busy} onSubmit={event => { void submit(event); }}>
        <AccountPasswordInput autoFocus name="currentPassword" label="Текущий пароль" autoComplete="current-password"
          disabled={busy} visibilityToggleButtonProps={{ 'aria-label': 'Показать текущий пароль' }} />
        <AccountPasswordInput name="newPassword" label="Новый пароль" description="Не менее 12 символов"
          autoComplete="new-password" minLength={minAccountPasswordLength}
          disabled={busy} visibilityToggleButtonProps={{ 'aria-label': 'Показать новый пароль' }} />
        {error && <Text className="form-error" role="alert" size="sm">{error}</Text>}
        <Button type="submit" size="md" loading={busy} disabled={busy}>Сменить пароль</Button>
      </form>
    </Card>
  </main>;
}

type WorkspaceNavigation = {
  trackRequest: TrackAssignmentRequest;
  onExpired: SessionExpired;
  onAssignment: (id: string) => void;
};

function OfflineCopyAction({ assignment, accountKey, record, suppressed, offline }: {
  assignment: AssemblyAssignment;
  accountKey: string;
  record?: OfflinePackageRecord;
  suppressed: boolean;
  offline: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function change() {
    setBusy(true);
    setError('');
    try {
      if (record) await removeOfflinePackage(record);
      else await requestOfflinePackage(accountKey, assignment.id, assignment.revision.id);
    } catch { setError(record ? 'Не удалось удалить копию.' : 'Не удалось начать загрузку.'); }
    finally { setBusy(false); }
  }

  if (!record && (!suppressed || offline)) return null;
  return <>
    <Button type="button" variant="subtle" size="sm" className="pero-assembler-assignment-link" loading={busy}
      aria-describedby={`assignment-name-${assignment.id}`} leftSection={record ? <Trash2 size={16} aria-hidden="true" /> : <Download size={16} aria-hidden="true" />}
      onClick={() => { void change(); }}>{record ? 'Удалить офлайн-копию' : 'Скачать офлайн'}</Button>
    {error && <Text role="alert" size="sm" c="red">{error}</Text>}
  </>;
}

function AssignmentList({ trackRequest, onExpired, onAssignment, offline, accountKey, onListRead }: WorkspaceNavigation & {
  offline?: OfflineAssemblyState; accountKey?: string;
  onListRead: (assignments: readonly AssemblyAssignment[]) => void;
}) {
  const [assignments, setAssignments] = useState<AssemblyAssignment[]>();
  const [denied, setDenied] = useState(false);
  const [unreachable, setUnreachable] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const networkOffline = offline?.active === true;
  const offlineOnly = networkOffline || unreachable;

  useLayoutEffect(() => {
    if (networkOffline) return;
    const abort = new AbortController();
    const current = trackRequest(abort.signal);
    let loading = false;
    let retry: number | undefined;
    async function refresh() {
      if (!current() || loading) return;
      window.clearTimeout(retry);
      loading = true;
      try {
        const result = await readAssignments(abort.signal);
        if (current()) {
          onListRead(result.assignments);
          setAssignments(result.assignments);
          setError('');
          setDenied(false);
          setUnreachable(false);
        }
      } catch (failure) {
        if (!current()) return;
        if (failure instanceof ApiError && failure.status === 401) {
          setDenied(true);
          onExpired(failure);
        } else if (unconfirmedResponse(failure)) {
          setUnreachable(true);
          retry = window.setTimeout(focused, 45_000);
        } else {
          if (failure instanceof ApiError && [403, 404, 410].includes(failure.status)) {
            setDenied(true);
            onListRead([]);
          }
          setAssignments(undefined);
          setError(errorText(failure));
          setUnreachable(false);
        }
      } finally {
        loading = false;
      }
    }
    const focused = () => { void refresh(); };
    focused();
    window.addEventListener('focus', focused);
    window.addEventListener('online', focused);
    return () => {
      abort.abort();
      window.clearTimeout(retry);
      window.removeEventListener('focus', focused);
      window.removeEventListener('online', focused);
    };
  }, [attempt, onExpired, onListRead, trackRequest, networkOffline]);

  function open(event: MouseEvent, id: string) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onAssignment(id);
  }

  const visible = offlineOnly ? (offline?.packages ?? []).map(record => record.manifest.assignment) : assignments;
  const message = offlineOnly ? (denied ? 'Назначения недоступны.' : '') : error;

  return <main className="pero-assemblers" aria-labelledby="assembler-workplace-title">
    <div className="pero-assemblers-content">
      <Title order={1} id="assembler-workplace-title">Рабочее место сборщика</Title>
      <Card component="section" className="pero-assemblers-card" withBorder aria-labelledby="assembler-assignments-title">
        <Title order={2} id="assembler-assignments-title">Назначения</Title>
        {offlineOnly && <Text size="sm" className="pero-access-context" role="status">Работа без сети</Text>}
        {offline?.storageFull && <Alert color="yellow" role="status" title="Не хватает места для офлайн-комплекта">
          Удалите ненужную копию или освободите место на устройстве.
        </Alert>}
        {message ? <Alert color="red" role="alert">
          <Text size="sm">{message}</Text>
          {!offlineOnly && <Button type="button" variant="subtle" onClick={() => { setError(''); setAttempt(value => value + 1); }}>Повторить</Button>}
        </Alert> : !visible ? <div className="pero-access-loading" role="status"><Loader size="sm" /><Text size="sm">Загрузка назначений…</Text></div>
          : visible.length === 0 ? <Text size="sm" className="pero-access-context">{offlineOnly
            ? 'Нет сохранённых назначений. Подключитесь к сети, чтобы загрузить комплекты.' : 'Назначенных проектов пока нет.'}</Text>
            : <ul className="pero-assembler-list" role="list">
              {visible.map(assignment => {
                const record = offline?.packages.find(record => record.manifest.assignment.id === assignment.id);
                const suppression = offline?.suppressed.find(entry => entry.assignmentId === assignment.id && entry.revisionId === assignment.revision.id);
                return <li key={assignment.id} className="pero-assembler-row">
                  <div className="pero-assembler-identity">
                    <Text id={`assignment-name-${assignment.id}`} fw={600} className="pero-assembler-email">{assignment.projectName}</Text>
                    {!offlineOnly && <Text size="sm" className="pero-access-context">
                      Редакция {revisionNumber(assignment.revision.number)} · {dateLabel(assignment.assignedAt)}
                    </Text>}
                    <OfflineAssignmentStatus assignment={assignment} record={record} progress={offlineOnly ? undefined : offline?.progress} />
                    {!record && suppression && <Text size="sm" c="dimmed" data-offline-removed={suppression.reason}>
                      {suppression.reason === 'expired' ? 'Срок хранения офлайн-копии истёк.' : 'Офлайн-копия удалена.'}
                    </Text>}
                  </div>
                  <Group gap="xs">
                    <Button component="a" variant="default" size="sm" px="xs" className="pero-assembler-assignment-link"
                      href={`/?assignment=${encodeURIComponent(assignment.id)}`}
                      aria-describedby={`assignment-name-${assignment.id}`} onClick={event => open(event, assignment.id)}>Открыть модель</Button>
                    {accountKey && <OfflineCopyAction assignment={assignment} accountKey={accountKey} record={record}
                      suppressed={!!suppression} offline={offlineOnly} />}
                  </Group>
                </li>;
              })}
            </ul>}
      </Card>
      {accountKey && <AssemblyPushSettings key={accountKey} accountKey={accountKey} offline={offlineOnly} onExpired={onExpired} />}
    </div>
  </main>;
}

export function AssemblerWorkspace({ assignmentId, dark, trackRequest, onExpired, onAssignment, onAssignments,
  expectedRevisionId, focusPartId, offline, feedbackAccountKey, access }: WorkspaceNavigation & {
  assignmentId?: string;
  expectedRevisionId?: string;
  focusPartId?: string;
  dark: boolean;
  onAssignments: () => void;
  offline?: OfflineAssemblyState;
  feedbackAccountKey?: string;
  access: OfflineAssemblyAccess;
}) {
  const cached = offline && { ...offline, packages: offline.packages.filter(record => {
    const { id, revision } = record.manifest.assignment;
    return access.mayRead(id, revision.id);
  }) };
  const record = cached?.packages.find(record => record.manifest.assignment.id === assignmentId);
  return assignmentId === undefined
    ? <AssignmentList trackRequest={trackRequest} onExpired={onExpired} onAssignment={onAssignment}
      offline={cached} accountKey={feedbackAccountKey} onListRead={access.onListRead} />
    : <AssignedAssembly key={assignmentId} assignmentId={assignmentId} dark={dark} trackRequest={trackRequest}
      onExpired={onExpired} onAssignments={onAssignments} onAccessRead={access.onAccessRead} onAssetDenied={access.onAssetDenied} expectedRevisionId={expectedRevisionId}
      focusPartId={focusPartId} offline={cached && { active: cached.active, record, progress: cached.progress }} feedbackAccountKey={feedbackAccountKey} />;
}
