import { Alert, Button, Card, Loader, Text, Title } from '@mantine/core';
import { useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, MouseEvent } from 'react';
import { ApiError, errorText } from './api';
import { AssignedAssembly, readAssignments } from './AssignedAssembly';
import type { AssemblyAssignment, TrackAssignmentRequest } from './AssignedAssembly';
import { AccountPasswordInput, accountPasswordLengthError, authError, minAccountPasswordLength, validAccountPasswordLength } from './AuthForm';
import { dateLabel, revisionNumber } from './format';
import type { SessionExpired } from './use-cad-read';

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

function AssignmentList({ trackRequest, onExpired, onAssignment }: WorkspaceNavigation) {
  const [assignments, setAssignments] = useState<AssemblyAssignment[]>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useLayoutEffect(() => {
    const abort = new AbortController();
    const current = trackRequest(abort.signal);
    let loading = false;
    async function refresh() {
      if (!current() || loading) return;
      loading = true;
      try {
        const result = await readAssignments(abort.signal);
        if (current()) {
          setAssignments(result.assignments);
          setError('');
        }
      } catch (failure) {
        if (!current()) return;
        if (failure instanceof ApiError && failure.status === 401) onExpired(failure);
        else {
          setAssignments(undefined);
          setError(errorText(failure));
        }
      } finally {
        loading = false;
      }
    }
    const focused = () => { void refresh(); };
    focused();
    window.addEventListener('focus', focused);
    return () => { abort.abort(); window.removeEventListener('focus', focused); };
  }, [attempt, onExpired, trackRequest]);

  function open(event: MouseEvent, id: string) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onAssignment(id);
  }

  return <main className="pero-assemblers" aria-labelledby="assembler-workplace-title">
    <div className="pero-assemblers-content">
      <Title order={1} id="assembler-workplace-title">Рабочее место сборщика</Title>
      <Card component="section" className="pero-assemblers-card" withBorder aria-labelledby="assembler-assignments-title">
        <Title order={2} id="assembler-assignments-title">Назначения</Title>
        {error ? <Alert color="red" role="alert">
          <Text size="sm">{error}</Text>
          <Button type="button" variant="subtle" onClick={() => { setError(''); setAttempt(value => value + 1); }}>Повторить</Button>
        </Alert> : !assignments ? <div className="pero-access-loading" role="status"><Loader size="sm" /><Text size="sm">Загрузка назначений…</Text></div>
          : assignments.length === 0 ? <Text size="sm" className="pero-access-context">Назначенных проектов пока нет.</Text>
            : <ul className="pero-assembler-list" role="list">
              {assignments.map(assignment => <li key={assignment.id} className="pero-assembler-row">
                <div className="pero-assembler-identity">
                  <Text id={`assignment-name-${assignment.id}`} fw={600} className="pero-assembler-email">{assignment.projectName}</Text>
                  <Text size="sm" className="pero-access-context">
                    Редакция {revisionNumber(assignment.revision.number)} · {dateLabel(assignment.assignedAt)}
                  </Text>
                </div>
                <Button component="a" variant="default" size="sm" px="xs" className="pero-assembler-assignment-link"
                  href={`/?assignment=${encodeURIComponent(assignment.id)}`}
                  aria-describedby={`assignment-name-${assignment.id}`} onClick={event => open(event, assignment.id)}>Открыть модель</Button>
              </li>)}
            </ul>}
      </Card>
    </div>
  </main>;
}

export function AssemblerWorkspace({ assignmentId, dark, trackRequest, onExpired, onAssignment, onAssignments,
  expectedRevisionId, focusPartId }: WorkspaceNavigation & {
  assignmentId?: string;
  expectedRevisionId?: string;
  focusPartId?: string;
  dark: boolean;
  onAssignments: () => void;
}) {
  return assignmentId === undefined
    ? <AssignmentList trackRequest={trackRequest} onExpired={onExpired} onAssignment={onAssignment} />
    : <AssignedAssembly key={assignmentId} assignmentId={assignmentId} dark={dark} trackRequest={trackRequest}
      onExpired={onExpired} onAssignments={onAssignments} expectedRevisionId={expectedRevisionId} focusPartId={focusPartId} />;
}
